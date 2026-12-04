/**
 * CLI 运行底座：在工作目录中以非交互模式启动 Claude Code / Codex / Gemini CLI / pi。
 * - 命令模板来自设置（占位符：{prompt} {system} {model} {mcp_config}）
 * - Hub 的工具通过任务级 MCP 桥（src/mcp-task.ts）提供给 CLI
 * - 解析流式 JSON 输出：生成对话记录，每行输出视为一次心跳
 */
import { deniedWrites, sandboxAvailable, wrapInSandbox, writablePaths } from "./sandbox.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { execFileSync, execFile } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {randomUUID} from 'node:crypto';
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { CliExecutor } from "./runtime.ts";
import type { Settings } from "./settings.ts";
import type { Agent, Task } from "./types.ts";
import { splitArgs } from "./qa.ts";
import { cliReceipt, recordReceipt } from "./receipt.ts";
import type { Store } from "./db.ts";
import { type ModelStage, PrioritySlots } from "./slots.ts";
import { knownRuntimeModels, piCompactReserve } from "./runtimes.ts";
import { costOf, cliCostOf } from "./pricing.ts";

const BRIDGE = resolve(fileURLToPath(new URL("./mcp-task.ts", import.meta.url)));
/** Hub 工具（report_phase 等测试、需求确认等人）可能阻塞很久：CLI 侧的 MCP 工具超时放到 24 小时 */
export const HUB_TOOL_TIMEOUT_MS = 24 * 3600_000;

/**
 * 有些 CLI 没有「追加系统提示词」的参数（例如 codex）。这类底座把角色设定与技能目录
 * 直接并进 prompt，保证智能体拿得到 Hub 的提示词，而不是只收到一句任务。
 */
export function promptWithSystem(template: string, system: string, input: string): string {
  if (/\{system\}/.test(template) || !system.trim()) return input;
  return `${system.trim()}\n\n---\n\n${input}`;
}

/**
 * 终止整棵进程树。CLI 会再拉起 npm / git / 测试进程，只杀直接子进程会留下孤儿进程
 * 继续写工作目录（尤其在回收 worktree 前后，会把目录删到一半）。非 Windows 用独立进程组。
 */
export function killProcessTree(child: { pid?: number; kill(sig?: NodeJS.Signals | number): boolean }, signal: NodeJS.Signals = "SIGTERM") {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform !== "win32") {
    try { process.kill(-pid, signal); return; } catch { /* 不是进程组长时退回单进程 */ }
  }
  try { child.kill(signal); } catch { /* 已退出 */ }
}

/** Claude Code 的原生技能格式：.claude/skills/<id>/SKILL.md（frontmatter + 正文） */
export function skillMarkdown(skill: { id: string; name: string; description: string; instructions: string }): string {
  const name = skill.id.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 64);
  const desc = (skill.description || skill.name).replace(/\s+/g, " ").slice(0, 200);
  return `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${skill.name}\n\n${skill.instructions}\n`;
}

/**
 * 把含 Hub 任务令牌的配置写进工作目录（CLI 只从项目目录读它）。原来有同名文件就先备份，返回的函数负责还原。
 * 这些文件在提交时会被排除（workspace.ts 的 HUB_FILES），不会进 PR。
 */
export function placeHubFile(cwd: string, rel: string, content: unknown): Restore {
  const file = join(cwd, rel);
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(content, null, 2), { mode: 0o600 });
  return restorer(file, before);
}
type Restore = (() => void) & { file: string; before: string | null };
function restorer(file: string, before: string | null): Restore {
  return Object.assign(() => {
    try {
      if (before === null) rmSync(file, { force: true });
      else writeFileSync(file, before);
    } catch { /* 工作目录已被回收 */ }
  }, { file, before });
}

/**
 * 一个正在跑的 CLI 运行。Hub 重启时不杀它：把这些信息写给新进程，新进程接着读它的输出文件、等它结束，
 * 智能体自己完全不知道 Hub 重启过（它的输出写在文件里，不经过 Hub 的管道）。
 */
export interface Handoff { taskId: string; pid: number; bin: string; runtime: string; model: string; cwd: string; out: string; err: string; restore: { file: string; before: string | null }[]; skills: boolean; started: string; /** 输出文件已经读到哪个字节：新进程从这里接着读，不重读前面的几十万行 */ offset?: number }

/**
 * Claude Code 的自动压缩窗口。模型有 1M 上下文时它要到快满才压缩，长任务的上下文会涨到 300~500k，
 * 而之后每一步都要把整段上下文重读一遍（读缓存）——实测这部分占了近一半花销。
 * 按 200k 窗口压缩：每步重读的量封顶，老的过程被总结掉，对任务影响很小。可用 HUB_CLAUDE_COMPACT_WINDOW 覆盖，设 0 关闭。
 */
export function compactEnv(runtime: string): Record<string, string> {
  if (runtime !== "claude-code") return {};
  const w = process.env.HUB_CLAUDE_COMPACT_WINDOW ?? "200000";
  return w === "0" ? {} : { CLAUDE_CODE_AUTO_COMPACT_WINDOW: w };
}

/** 进程还在、而且确实是那个 CLI（防止进程号被复用后误认） */
function cliAlive(pid: number, bin: string): boolean {
  // 直接读 /proc：以前用 execFileSync("ps") 判断，接管 20 多个运行后每 300ms 每单 fork 一次 ps，
  // 事件循环被同步子进程堵死（实测 spawn + 阻塞占掉一个多核，接口响应十几秒）。
  let cmd = "";
  try { cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" "); } catch { cmd = ""; }
  if (!cmd) {
    // macOS 没有 /proc：退回 ps，但只在真的要判断时调用
    try { cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim(); } catch { return false; }
  }
  const name = bin.split("/").pop() ?? bin;
  return !!cmd && cmd.split(/\s+/)[0].endsWith(name);
}

export class CliRunner implements CliExecutor {
  private settings: Settings;
  private tmp: string;
  private hubUrl: () => string;
  private cwdFor: (task: Task) => string | null;
  /** 任务级令牌签发：任务桥用它回调 /internal，不再需要把 HUB_TOKEN 交给 CLI */
  private taskToken: ((taskId: string) => string) | null;
  private slots = new Map<string, PrioritySlots>();
  private store: Store | null = null;
  /** 任务所属工作项的编号（测试任务取被测工作项）：注入 HUB_ISSUE_KEY，方便项目按工作项隔离测试库、端口等 */
  private issueKeyFor: (task: Task) => string | null;
  /**
   * 这次运行用哪个会话：同一张单同一轮固定一个会话 ID。resume = 之前用这个会话跑过（被中断了），
   * 这次带着原来的对话接着跑，而不是从头再来。返回 null 表示不管理会话。
   */
  sessionFor: ((task: Task, agent: Agent) => { id: string; resume: boolean; preamble?: string } | null) | null = null;
  /** 会话里已经有内容了（之后中断可以恢复） */
  onSessionStarted: ((task: Task, id: string) => void) | null = null;
  /** 写入隔离拦下了越界写入（路径），用于在工作项里留记录 */
  onSandboxDenied: ((task: Task, paths: string[]) => void) | null = null;
  private totalSlots?: PrioritySlots;
  constructor(settings: Settings, opts: { totalSlots?: PrioritySlots; tmpDir: string; hubUrl: () => string; cwdFor: (task: Task) => string | null; store?: Store; taskToken?: (taskId: string) => string; issueKeyFor?: (task: Task) => string | null }) {
    this.totalSlots = opts.totalSlots;
    this.issueKeyFor = opts.issueKeyFor ?? (() => null);
    this.taskToken = opts.taskToken ?? null;
    this.settings = settings;
    this.store = opts.store ?? null;
    this.tmp = resolve(opts.tmpDir);
    this.hubUrl = opts.hubUrl;
    this.cwdFor = opts.cwdFor;
  }

  private slotsFor(rt: string, provider?: string, model?: string) {
    const key = model ? `${rt}:model:${model}` : provider ? `${rt}:${provider}` : rt;
    let s = this.slots.get(key);
    if (!s) {
      s = new PrioritySlots(() => {
        const cfg = this.settings.get().runtimes[rt];
        return model ? cfg?.modelLimits?.[model] || Infinity : provider ? cfg?.providers?.[provider] || Infinity : cfg?.max || 1;
      });
      this.slots.set(key, s);
    }
    return s;
  }
  /**
   * 超过并发上限时按优先级排队，而不是让任务失败。
   * 同一个底座下不同厂商的并发上限可以单独设（如 pi 下 Kimi 订阅只允许少量并发请求）：
   * 先排厂商的队，拿到后再占底座的槽位，避免等 Kimi 的任务占着 pi 的槽位、把 GLM 的任务也堵住。
   */
  async acquire(rt: string, priority: number, signal: AbortSignal, model?: string, onWait?: (reason: string | null) => void, stage: ModelStage = 'execute') {
    const provider = model?.includes("/") ? model.split("/")[0] : "";
    // 即使暂未设置限额也记占用，运行中新增限额时能计入已持有的槽位。
    const releases: (() => void)[] = [];
    const release = () => { while (releases.length) releases.pop()!(); };
    const take = async (slots: PrioritySlots, label: string) => {
      const next = slots.acquire(priority, signal, stage);
      if (slots.waiting) onWait?.(label);
      releases.push(await next);
    };
    try {
      // 平台先准入：排队等环节预留名额时不能占住底座/模型，挡住有预留名额的任务。
      if (this.totalSlots) await take(this.totalSlots, "平台总并发 / 环节预留");
      if (model) await take(this.slotsFor(rt, undefined, model), `模型 ${model}`);
      if (provider) await take(this.slotsFor(rt, provider), `供应商 ${provider}`);
      await take(this.slotsFor(rt), `底座 ${rt}`);
      return release;
    } catch (e) { release(); throw e; } finally { onWait?.(null); }
  }
  /** 并发上限在设置里调大后，唤醒排队的任务 */
  pump() { for (const s of this.slots.values()) s.pump(); }
  stats() { return Object.fromEntries([...this.slots].map(([rt, s]) => [rt, { running: s.running, waiting: s.waiting }])); }

  // ---------- 子进程登记：Hub 退出 / 重启时一并结束，避免旧 CLI 继续改 worktree ----------
  /** 运行中的 CLI 子进程（独立进程组，Hub 退出时不会被系统自动带走） */
  private children = new Map<number, { child: ChildProcess; bin: string }>();
  /** 正在跑的 CLI 运行（任务 → 交接信息 + 停止读取输出的函数） */
  private runs = new Map<string, Handoff & { stop: () => void; at: () => number }>();
  /** Capture the original process group before an operator requests a writer handoff. */
  writerFence(id:string): (()=>boolean)|null {
    const pid=this.runs.get(id)?.pid;
    if(!pid || process.platform!=='linux') return null;
    return ()=>{
      try { process.kill(-pid,0); } catch(e) { return (e as NodeJS.ErrnoException).code==='ESRCH'; }
      // A reparented zombie cannot write. Fail closed on inaccessible /proc entries.
      return !readdirSync('/proc').filter(n=>/^\d+$/.test(n)).some(n=>{
        try { const s=readFileSync(`/proc/${n}/stat`,'utf8'),[state,,group]=s.slice(s.lastIndexOf(')')+2).split(' '); return Number(group)===pid && state!=='Z' && state!=='X'; }
        catch(e){return (e as NodeJS.ErrnoException).code!=='ENOENT' && (e as NodeJS.ErrnoException).code!=='ESRCH';}
      });
    };
  }
  /** 上一个 Hub 进程交接过来、等着接回的运行 */
  private adoptable = new Map<string, Handoff>();
  /** 已交接给新进程的任务：这边不再收尾（不删临时目录、不还原文件） */
  private handedOff = new Set<string>();
  private get pidFile() { return join(this.tmp, "cli-pids.json"); }
  private savePids() {
    try {
      mkdirSync(this.tmp, { recursive: true });
      writeFileSync(this.pidFile, JSON.stringify([...this.children].map(([pid, c]) => ({ pid, bin: c.bin }))));
    } catch { /* 记录失败不影响运行 */ }
  }
  private track(child: ChildProcess, bin: string) {
    if (!child.pid) return;
    const pid = child.pid;
    this.children.set(pid, { child, bin });
    this.savePids();
    child.once("close", () => { this.children.delete(pid); this.savePids(); });
  }
  /** 结束所有运行中的 CLI（含它们拉起的 npm / git / 测试进程）。Hub 退出、重启前调用 */
  killAll() {
    for (const { child } of this.children.values()) killProcessTree(child, "SIGTERM");
    const left = [...this.children.values()];
    // 给 5 秒体面退出；调用方通常紧接着 process.exit，所以同步再补一刀 SIGKILL 的定时器也保留
    if (left.length) setTimeout(() => left.forEach(({ child }) => killProcessTree(child, "SIGKILL")), 5000).unref?.();
    return left.length;
  }
  private get handoffFile() { return join(this.tmp, "cli-handoff.json"); }
  /**
   * Hub 重启前调用：运行中的 CLI 不杀，交给新进程接着跟。返回交接的个数。
   * 这边立刻停止读取它们的输出，免得新旧两个进程同时给同一个任务写结果。
   */
  handoff(): number {
    const list = [...this.runs.values()];
    for (const r of list) { r.stop(); this.handedOff.add(r.taskId); }
    try {
      mkdirSync(this.tmp, { recursive: true });
      writeFileSync(this.handoffFile, JSON.stringify(list.map(({ stop: _s, at, ...h }) => ({ ...h, offset: at() }))), { mode: 0o600 });
    } catch { /* 写不了就退回原来的做法：被当成中断，按会话续跑 */ }
    const handed = new Set(list.map((r) => r.pid));
    // 交接出去的不再算这个进程的子进程；其余（不该有）照旧结束
    for (const [pid, { child }] of this.children) if (!handed.has(pid)) killProcessTree(child, "SIGTERM");
    this.children.clear();
    this.savePids();
    return list.length;
  }
  /**
   * 新进程启动时读上一个进程交接的运行（读完即删）。进程已经结束的也接：它的完整输出都在文件里，读完就能收尾。
   * 返回要接回的任务 ID。
   */
  static readHandoff(tmpDir: string): Handoff[] {
    const file = join(resolve(tmpDir), "cli-handoff.json");
    let list: Handoff[] = [];
    try { list = JSON.parse(readFileSync(file, "utf8")); } catch { return []; }
    try { rmSync(file, { force: true }); } catch { /* 无所谓 */ }
    return list.filter((h) => h && h.taskId && existsSync(h.out));
  }
  adopt(list: Handoff[]) { for (const h of list) this.adoptable.set(h.taskId, h); }
  /** 这个任务是接回来的：必须用原来的底座和模型（进程已经在跑了） */
  adoptInfo(taskId: string): { runtime: string; model: string } | null {
    const h = this.adoptable.get(taskId);
    return h ? { runtime: h.runtime, model: h.model } : null;
  }
  /**
   * 启动时清理上一个 Hub 进程留下的 CLI（Hub 被强杀、崩溃时 killAll 来不及执行）。
   * 只处理登记过、仍在运行、且命令确实是那个 CLI 的进程，避免误杀复用了同一进程号的无关进程。
   */
  reapOrphans(): number {
    let list: { pid: number; bin: string }[] = [];
    try { list = JSON.parse(readFileSync(this.pidFile, "utf8")); } catch { return 0; }
    let n = 0;
    const adopted = new Set([...this.adoptable.values()].map((h) => h.pid));
    for (const { pid, bin } of list) {
      if (adopted.has(pid) || !cliAlive(pid, bin)) continue;
      try { process.kill(-pid, "SIGTERM"); n++; } catch { try { process.kill(pid, "SIGTERM"); n++; } catch { /* 无权限或已退出 */ } }
    }
    try { rmSync(this.pidFile, { force: true }); } catch { /* 无所谓 */ }
    return n;
  }

  queued(rt: string, model: string) {
    const provider = model.includes("/") ? model.split("/")[0] : "";
    return Math.max(this.slots.get(`${rt}:model:${model}`)?.waiting ?? 0, this.slots.get(rt)?.waiting ?? 0, provider ? this.slots.get(`${rt}:${provider}`)?.waiting ?? 0 : 0);
  }
  overflow() { const s = this.settings.get().fallback; return s?.on ? s.overflow ?? 2 : 0; }
  busy(rt: string, model: string) {
    const s = this.settings.get().runtimes[rt];
    const provider = model.includes("/") ? model.split("/")[0] : "";
    const full = (key: string, limit: number) => { const x = this.slots.get(key); return !!x && (x.running >= Math.max(1, limit) || x.waiting > 0); };
    return full(rt, s?.max || 1) || (!!s?.modelLimits?.[model] && full(`${rt}:model:${model}`, s.modelLimits[model])) || (!!provider && !!s?.providers?.[provider] && full(`${rt}:${provider}`, s.providers[provider]));
  }
  /**
   * 这个底座在本机能不能用这个模型：底座检测过模型清单、而这个模型不在里面 = 不能用（比如别的机器上配的供应商）。
   * 没检测过、或没指定模型（用底座默认）时视为能用。
   */
  /**
   * 极小的请求试一下模型能不能用（探余额是否恢复）：不带上下文、不加载项目，输出一个词。
   * 目前只支持 pi（余额不足都出在它连的网关上）；其他底座返回 false，由人在设置里手动恢复。
   */
  probe(runtime: string, model: string): Promise<boolean> {
    if (runtime !== "pi" || !model) return Promise.resolve(false);
    return new Promise((res) => {
      execFile("pi", ["-p", "--mode", "json", "--no-session", "--model", model, "只回复 OK"], { cwd: this.tmp, timeout: 90_000, maxBuffer: 4 * 2 ** 20 }, (err, stdout) => {
        if (err && !stdout) return res(false);
        let ok = false;
        for (const line of String(stdout).split("\n")) {
          let ev: any;
          try { ev = JSON.parse(line); } catch { continue; }
          if (ev.type === "message_end" && ev.message?.role === "assistant") ok = !(ev.message.stopReason === "error" || ev.message.errorMessage);
        }
        res(ok);
      });
    });
  }
  available(runtime: string, model: string): boolean {
    if (!model) return true;
    const known = knownRuntimeModels(runtime);
    return !known || known.includes(model);
  }
  /** 兜底顺序：智能体自己的模型之后，依次可换的底座和模型（底座要已配置启动命令） */
  fallbacks(agent: Agent): { runtime: string; model: string }[] {
    const s = this.settings.get();
    if (!s.fallback?.on) return [];
    return [{ runtime: agent.runtime, model: agent.cliModel }, ...(agent.allowedModels ?? [])].filter(c => !!s.runtimes[c.runtime]?.template && this.available(c.runtime, c.model));
  }
  async run(task: Task, agent: Agent, ctx: { system: string; signal: AbortSignal; heartbeat: () => void; progress?: (transcript: BetaMessageParam[]) => void; fresh?: boolean; usage?: (u: { cost: number; inputTokens: number; outputTokens: number }) => void }) {
    const cfg = this.settings.get().runtimes[agent.runtime];
    if (!cfg?.template) throw new Error(`运行底座 ${agent.runtime} 没有配置启动命令`);
    try { return await this.exec(task, agent, cfg.template, ctx); }
    finally { if (!this.handedOff.has(task.id)) rmSync(join(this.tmp, task.id), { recursive: true, force: true }); } // 临时目录（MCP 配置、输出文件）用完即删；交接给新进程的留着
  }

  private async exec(task: Task, agent: Agent, template: string, ctx: { system: string; signal: AbortSignal; heartbeat: () => void; progress?: (transcript: BetaMessageParam[]) => void; fresh?: boolean; usage?: (u: { cost: number; inputTokens: number; outputTokens: number }) => void }) {
    const work = join(this.tmp, task.id);
    mkdirSync(work, { recursive: true });
    // 上一个 Hub 进程交接过来的运行：进程已经在跑，不再准备配置、不再启动，只接着读它的输出
    const adopted = this.adoptable.get(task.id) ?? null;
    if (adopted) this.adoptable.delete(task.id);
    const cwd = adopted?.cwd ?? this.cwdFor(task) ?? work;
    // 优先用任务级令牌（只能访问本任务的 /internal 接口）；没有签发器时才退回全局 HUB_TOKEN
    const auth = this.taskToken ? { HUB_TASK_TOKEN: this.taskToken(task.id) } : process.env.HUB_TOKEN ? { HUB_TOKEN: process.env.HUB_TOKEN } : {};
    const bridgeEnv = { HUB_URL: this.hubUrl(), HUB_TASK_ID: task.id, ...auth };
    // timeout：Gemini CLI 的 MCP 工具调用默认 10 分钟超时（单位毫秒），而 report_phase 要等测试跑完、需求确认要等人回复
    const mcp = { mcpServers: { hub: { command: process.execPath, args: [BRIDGE], env: bridgeEnv, timeout: HUB_TOOL_TIMEOUT_MS } } };
    const mcpFile = join(work, "mcp.json");
    const restoreFiles: Restore[] = adopted ? adopted.restore.map((r) => restorer(r.file, r.before)) : [];
    if (!adopted) {
    writeFileSync(mcpFile, JSON.stringify(mcp, null, 2));
    // 没有 --mcp-config 参数的 CLI：把 Hub 的 MCP 桥写进工作目录里它会读的配置文件（运行结束还原，提交时排除，见 HUB_FILES）
    if (agent.runtime === "gemini") restoreFiles.push(placeHubFile(cwd, ".gemini/settings.json", mcp));
    // Antigravity CLI：读工作区的 .agents/mcp_config.json（全局那份在 ~/.gemini/config/mcp_config.json，不动它）
    if (agent.runtime === "antigravity") {
      // .agents/ 里的文件含任务令牌、只为这次运行存在：从 git 排除，免得智能体 git add -A 时提交进去
      this.excludeFromGit(cwd, ".agents/");
      restoreFiles.push(placeHubFile(cwd, ".agents/mcp_config.json", mcp));
    }
    // pi：读项目里的 .pi/mcp.json，需要 -a（信任本次运行的项目文件）才会加载。
    // 注意 pi 的 timeout 单位是秒（默认 60 秒，report_phase 等测试会超时）；按毫秒填会让定时器溢出、连接立刻失败
    if (agent.runtime === "pi") {
      // .pi/ 里的文件含任务令牌、只为这次运行存在：从 git 排除，免得智能体自己 git add -A 时提交进去
      this.excludeFromGit(cwd, ".pi/");
      restoreFiles.push(placeHubFile(cwd, ".pi/mcp.json", { mcpServers: { hub: { ...mcp.mcpServers.hub, timeout: Math.floor(HUB_TOOL_TIMEOUT_MS / 1000) } } }));
      // 模型网关会一阵一阵地连不上（几十秒），pi 默认重试 3 次、约 14 秒内就用完了。
      // 这次运行把重试放宽到 8 次、退避 3 秒起（最长等约 4 分钟），与工作目录原有的 pi 项目设置合并
      const own = (() => { try { return JSON.parse(readFileSync(join(cwd, ".pi/settings.json"), "utf8")); } catch { return {}; } })();
      // 压缩点压到 10 万左右（见 piCompactReserve）：只对这次用的模型生效，项目原有的压缩设置照留
      const reserve = agent.cliModel ? piCompactReserve(agent.cliModel) : null;
      const compaction = reserve ? { ...(own.compaction ?? {}), modelOverrides: { ...(own.compaction?.modelOverrides ?? {}), [agent.cliModel]: { reserveTokens: reserve } } } : own.compaction;
      restoreFiles.push(placeHubFile(cwd, ".pi/settings.json", { ...own, ...(compaction ? { compaction } : {}), retry: { ...(own.retry ?? {}), enabled: true, maxRetries: 8, baseDelayMs: 3000, provider: { ...(own.retry?.provider ?? {}), maxRetryDelayMs: 60_000 } } }));
    }
    }
    // Claude Code 原生技能：写进工作目录的 .claude/skills，并从 git 排除，运行结束再清理
    const skillsDir = adopted ? (adopted.skills ? "adopted" : null) : agent.runtime === "claude-code" ? this.writeSkills(agent, cwd) : null;

    // pi 的 MCP 工具藏在 codemode 后面，告诉它去哪找 Hub 的工具
    const system = agent.runtime === "pi" ? `${ctx.system}\n\n## Hub 工具\nreport_phase、comment_issue、load_skill 等 Hub 工具由 MCP 服务器「hub」提供，工具名形如 mcp__hub__report_phase。只按本次任务的阶段和职责使用工具：仅执行交付的开发主任务调用 report_phase；只读规划、扫描、评审只返回所要求的结论。` : ctx.system;
    // 会话：同一底座用主会话；兜底换了底座时，由 sessionFor 给出这张单在这个底座上的会话（没有就新开，并补上任务背景）
    const sess = this.sessionFor?.(task, agent) ?? null;
    const input = sess?.preamble ? `${sess.preamble}\n\n${task.input}` : task.input;
    let finalPrompt = promptWithSystem(template, system, input);
    const vars: Record<string, string> = { prompt: finalPrompt, system, model: agent.cliModel, mcp_config: mcpFile };
    let systemDelivery: "system-param" | "prompt-inline" = /\{system\}/.test(template) ? "system-param" : "prompt-inline";
    // 记录这次运行把哪些上下文交给了 CLI、以什么方式（只存元数据）
    if (this.store && !adopted) {
      recordReceipt(this.store, cliReceipt({
        taskId: task.id, agent: agent.name, model: agent.cliModel || "（CLI 默认）", runtime: agent.runtime,
        system: ctx.system, input,
        systemDelivery,
        skills: (agent.skills ?? []).map((id) => ({ id, delivery: (skillsDir ? "native-file" : "catalog-tool") as "native-file" | "catalog-tool" })),
        tools: ["hub（MCP 桥：report_phase、comment_issue、load_skill 等）"],
        workdir: this.cwdFor(task), promptSent: finalPrompt,
      }));
    }
    let args = splitArgs(template);
    // 模型留空时去掉 --model / -m 参数
    if (!agent.cliModel) args = args.filter((a, i) => !(a === "{model}" || (["--model", "-m"].includes(a) && args[i + 1] === "{model}")));
    // Linux limits the bytes in each argv entry, independently of ARG_MAX. Pi print mode accepts
    // the same prompt on stdin. Do not reinterpret positional arguments of custom wrappers.
    const promptIndex=args.indexOf('{prompt}');
    const officialCli=basename(args[0]??'');
    const canReadStdin=(agent.runtime==='pi' && officialCli==='pi') || (agent.runtime==='claude-code' && officialCli==='claude');
    const printMode=(args.includes('-p') || args.includes('--print')) && promptIndex>0 && args.filter(a=>a.includes('{prompt}')).length===1;
    const largeSystem=Buffer.byteLength(system)>96*1024;
    if (agent.runtime==='claude-code' && officialCli==='claude' && printMode && largeSystem && args.includes('--append-system-prompt')) {
      // claude -p 没有位置参数时从 stdin 读正文；超大 system 也不能继续留在 argv，并入同一份输入。
      finalPrompt=`${system}\n\n---\n\n${input}`;
      vars.prompt=finalPrompt;
      const at=args.indexOf('--append-system-prompt');
      if(args[at+1]==='{system}') args.splice(at,2);
      systemDelivery='prompt-inline';
    }
    const viaStdin=canReadStdin && printMode && (Buffer.byteLength(finalPrompt)>96*1024 || largeSystem);
    if (viaStdin) args.splice(args.indexOf('{prompt}'),1);
    args = args.map((a) => a.replace(/\{(prompt|system|model|mcp_config)\}/g, (_, k) => vars[k] ?? ""));
    // 会话：pi 用 --session-id（有就续、没有就建）；Claude Code 首次 --session-id、续跑 --resume
    // fresh：兜底换了底座，原会话属于另一个 CLI，不能续，开新会话
    let sessMarked = false;
    if (sess && !args.some((a) => ["--session-id", "--resume", "-r", "--session", "--continue", "-c", "--no-session-persistence", "--no-session"].includes(a))) {
      if (agent.runtime === "pi") args.push("--session-id", sess.id);
      else if (agent.runtime === "claude-code") args.push(...(sess.resume ? ["--resume", sess.id] : ["--session-id", sess.id]));
    }
    // pi 不信任项目文件时不会读 .pi/mcp.json，Hub 工具就接不上：老模板里没有 -a 的补上
    if (agent.runtime === "pi" && !args.some((a) => a === "-a" || a === "--approve")) args.splice(1, 0, "-a");
    let [cmd, ...rest] = args;
    // 写入隔离：智能体只能修改这个工作项的目录（只在有 worktree 时；macOS 用 sandbox-exec，Linux 用 bubblewrap）
    const G = this.settings.guard();
    const wt = this.cwdFor(task);
    const sandboxed = (G.isolation === "sandbox" || G.isolation === "container") && !!wt && sandboxAvailable();
    if (sandboxed) [cmd, rest] = wrapInSandbox(cmd, rest, writablePaths({ cwd: wt!, extra: [join(this.tmp, task.id), ...(G.writeAllow ?? [])] }));

    // 接回来的运行：之前的对话已经存过了，直接拿回来接着往后记，不从输出文件重放
    const saved = adopted ? this.store?.getMessages(task.id) : null;
    const transcript: BetaMessageParam[] = saved?.length ? [...saved] : [{ role: "user", content: input }];
    let result = "", cost: number | undefined, inTok = 0, outTok = 0, lastText = "", raw = "", stderr = "";
    /** 边跑边读 stderr：stderr 变量要等进程退出才有值，而事件流里就要用它判断失败原因 */
    let readErr: () => string = () => stderr;
    /** pi 最近一次模型请求的错误；后续有成功的回复就清掉 */
    let piError: string | null = null;
    // 花销边跑边算、边跑边报：运行被打断（重启、网络、取消）时已经花掉的也要记账。
    // Claude Code 同一条消息会分几次输出（每个内容块一次），用量取这条消息最后一次给的
    const msgUsage = new Map<string, { cost: number; inTok: number; outTok: number }>();
    let usageCost = 0, lastReport = 0;
    const report = (force = false) => {
      if (!ctx.usage || (!force && Date.now() - lastReport < 5000)) return;
      lastReport = Date.now();
      ctx.usage({ cost: cost ?? usageCost, inputTokens: inTok, outputTokens: outTok });
    };
    const onLine = (line: string) => {
      ctx.heartbeat();
      raw = (raw + line + "\n").slice(-20000);
      let ev: any;
      try { ev = JSON.parse(line); } catch { return; }
      const before = transcript.length;
      try { handle(ev); } finally {
        if (transcript.length !== before) ctx.progress?.(transcript);
        // 智能体说过话了，会话里就有内容可恢复
        if (sess && !sessMarked && transcript.some((m) => m.role === "assistant")) { sessMarked = true; this.onSessionStarted?.(task, sess.id); }
      }
    };
    const handle = (ev: any) => {
      // Claude Code stream-json
      if (ev.type === "assistant" && ev.message?.id && ev.message.usage) {
        const u = ev.message.usage;
        const prev = msgUsage.get(ev.message.id);
        const next = {
          cost: costOf(String(ev.message.model ?? agent.cliModel), { input_tokens: u.input_tokens ?? 0, output_tokens: u.output_tokens ?? 0, cache_read_input_tokens: u.cache_read_input_tokens ?? 0, cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0 }),
          inTok: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
          outTok: u.output_tokens ?? 0,
        };
        msgUsage.set(ev.message.id, next);
        usageCost += next.cost - (prev?.cost ?? 0);
        inTok += next.inTok - (prev?.inTok ?? 0);
        outTok += next.outTok - (prev?.outTok ?? 0);
        report();
      }
      if (ev.type === "assistant" && ev.message?.content) {
        const blocks = (ev.message.content as any[]).filter((b) => ["text", "tool_use"].includes(b.type)).map((b) => (b.type === "text" ? { type: "text", text: String(b.text) } : { type: "tool_use", id: b.id, name: b.name, input: b.input }));
        if (blocks.length) transcript.push({ role: "assistant", content: blocks as never });
        const t = blocks.filter((b) => b.type === "text").map((b: any) => b.text).join("\n");
        if (t) lastText = t;
      } else if (ev.type === "user" && Array.isArray(ev.message?.content)) {
        const blocks = (ev.message.content as any[]).filter((b) => b.type === "tool_result").map((b) => ({ type: "tool_result", tool_use_id: b.tool_use_id, content: typeof b.content === "string" ? b.content.slice(0, 4000) : JSON.stringify(b.content).slice(0, 4000) }));
        if (blocks.length) transcript.push({ role: "user", content: blocks as never });
      } else if (ev.type === "result") {
        // 启动阶段的错误（如 --resume 的会话不存在）result 是空的，原因在 errors 里：要报出来，
        // 否则上层认不出「会话恢复失败」、没法换新会话自愈，只看到一句「CLI 返回错误」
        if (ev.is_error) throw new Error(String(ev.result || (Array.isArray(ev.errors) && ev.errors.filter(Boolean).join("；")) || ev.subtype || "CLI 返回错误"));
        result = String(ev.result ?? "");
        // 有逐条消息的用量就以它为准：续跑（--resume）时 Claude Code 的 total_cost_usd 会带上之前几次的累计，重复记账
        if (!msgUsage.size) {
          if (typeof ev.total_cost_usd === "number") cost = ev.total_cost_usd;
          inTok = (ev.usage?.input_tokens ?? 0) + (ev.usage?.cache_read_input_tokens ?? 0) + (ev.usage?.cache_creation_input_tokens ?? 0) || inTok;
          outTok = ev.usage?.output_tokens ?? outTok;
        }
      } else if (ev.type === "message_end" && ev.message && (ev.message.role === "assistant" || ev.message.role === "toolResult")) {
        // pi --mode json：每条消息结束时给出完整内容与用量
        const m = ev.message;
        if (m.role === "assistant") {
          const blocks = (Array.isArray(m.content) ? m.content : []).filter((b: any) => b.type === "text" || b.type === "toolCall")
            .map((b: any) => (b.type === "text" ? { type: "text", text: String(b.text) } : { type: "tool_use", id: String(b.id), name: String(b.name), input: b.arguments ?? {} }));
          if (blocks.length) transcript.push({ role: "assistant", content: blocks as never });
          const t = blocks.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
          if (t) lastText = t;
          const u = m.usage ?? {};
          inTok += (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
          outTok += u.output ?? 0;
          // pi 只在 models.json 配了价格时给 cost；网关模型通常没配（一直是 0），按 Hub 设置的价格算
          const own = typeof u.cost?.total === "number" && u.cost.total > 0 ? u.cost.total : null;
          const spent = own ?? (u.input || u.output || u.cacheRead || u.cacheWrite ? cliCostOf(String(agent.cliModel || m.model || ""), u) : 0);
          if (spent) cost = (cost ?? 0) + spent;
          report();
          // pi 在一次模型请求失败后会自动重试（auto_retry_start / auto_retry_end，默认 3 次）。
          // 这里不能一看到失败就中止，否则会抢在 pi 自己的重试之前把进程杀掉：只记下来，等最终结果再判
          if (m.stopReason === "error" || m.errorMessage) piError = String(m.errorMessage ?? "pi 返回错误");
          else piError = null;
        } else {
          const text = (Array.isArray(m.content) ? m.content : []).map((b: any) => b.text ?? "").join("\n");
          transcript.push({ role: "user", content: [{ type: "tool_result", tool_use_id: String(m.toolCallId), content: text.slice(0, 4000) }] as never });
        }
      } else if (ev.type === "auto_retry_end") {
        // 重试用尽仍失败才算失败
        if (ev.success === false) throw new Error(String(ev.finalError ?? piError ?? "pi 重试后仍失败"));
      } else if (ev.type === "agent_end") {
        if (piError) throw new Error(piError);
        result = lastText;
      } else if (ev.event === "step_update" && ev.step_update) {
        // Antigravity CLI（agy --output-format stream-json）：每个步骤一条事件，ACTIVE 是中间态、DONE 才算数
        const st = ev.step_update;
        if (st.state !== "DONE") return;
        const u = st.usage;
        if (u) {
          // 逐步骤累加。cache_read_tokens 已包含在 input_tokens 里（total = input + output），不重复计
          inTok += u.input_tokens ?? 0;
          outTok += u.output_tokens ?? 0;
          // agy 的 cache_read_tokens 是 input_tokens 的子集（total = input + output），两个都原样传会把缓存部分算两遍
          const spent = cliCostOf(String(agent.cliModel || ""), { input: Math.max(0, (u.input_tokens ?? 0) - (u.cache_read_tokens ?? 0)), output: u.output_tokens ?? 0, cacheRead: u.cache_read_tokens ?? 0 });
          if (spent) cost = (cost ?? 0) + spent;
          report();
        }
        if (st.step_type === "agent_response" && typeof st.text_delta === "string" && st.text_delta.trim()) {
          transcript.push({ role: "assistant", content: [{ type: "text", text: String(st.text_delta) }] as never });
          lastText = String(st.text_delta);
        } else if (st.step_type === "tool" && st.tool_info) {
          const id = `agy_${st.conversation_id ?? ""}_${st.step_index ?? transcript.length}`;
          const name = String(st.tool_name ?? st.tool_info.name ?? "tool");
          transcript.push({ role: "assistant", content: [{ type: "tool_use", id, name, input: st.tool_info.parameters ?? {} }] as never });
          const out = st.tool_info.output;
          transcript.push({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: (typeof out === "string" ? out : JSON.stringify(out ?? "")).slice(0, 4000) }] as never });
        }
      } else if (ev.event === "result" && ev.result) {
        // agy 的收尾事件：status 不是 SUCCESS 就当失败，把原因抛出去交给上层兜底
        const r = ev.result;
        const status = String(r.status ?? "");
        if (status && status.toUpperCase() !== "SUCCESS") {
          // agy 把账号不可用、未登录这类原因只写在 stderr 和自己的日志里，result 事件只给一句
          // "context canceled"：拼上 stderr 才看得出到底是什么挡住了，不然排查只能靠猜
          const why = String(r.error ?? r.message ?? r.response ?? `agy 返回 ${status}`);
          const err = readErr();
          const hint = /eligibility check failed|not eligible/i.test(err) ? "：账号不可用（Antigravity 在该账号所在地区未开放）"
            : /sign in|not signed in|authentication/i.test(err) ? "：未登录（在服务器上跑一次 agy 登录）" : "";
          throw new Error(`${why}${hint}`);
        }
        result = String(r.response ?? lastText ?? "");
        // 逐步骤没统计到用量时（没有 usage 字段）用汇总的兜底
        if (!inTok && !outTok && r.usage) {
          inTok = r.usage.input_tokens ?? 0;
          outTok = r.usage.output_tokens ?? 0;
          const spent = cliCostOf(String(agent.cliModel || ""), { input: Math.max(0, inTok - (r.usage.cache_read_tokens ?? 0)), output: outTok, cacheRead: r.usage.cache_read_tokens ?? 0 });
          if (spent) cost = (cost ?? 0) + spent;
          report();
        }
      } else if (ev.event === "init") {
        // 运行配置（cwd / tools / permission_mode），没有要记的内容
      } else {
        // 其他 CLI：尽量提取文本
        const t = ev.response ?? ev.text ?? ev.content ?? ev.message?.content ?? ev.delta?.text;
        if (typeof t === "string" && t.trim()) lastText = t;
        if (typeof ev.result === "string") result = ev.result;
      }
    };
    try {
      await new Promise<void>((res, rej) => {
      // MCP_TOOL_TIMEOUT：Claude Code 等待 MCP 工具返回的上限，同样要容得下「等测试」「等人确认」
      // 并行的工作项共用本机服务（数据库、端口……）：给出工作项编号，项目可据此隔离（如测试库 s2t_test_s2t_6）
      const issueKey = this.issueKeyFor(task);
      // VITEST_MAX_WORKERS：vitest 默认按 CPU 核数开工作进程，几张单同时跑测试就是几十个进程（12-02 整机卡死）
      // GIT_CEILING_DIRECTORIES：智能体在工作目录（及子目录）里跑 git，最多找到工作目录这一层，不会往上找到 Hub 自己的仓库
      const hubEnv = { ...(cwd !== work ? { GIT_CEILING_DIRECTORIES: dirname(cwd) } : {}), VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS ?? "2", HUB_TASK_ID: task.id, ...(issueKey ? { HUB_ISSUE_KEY: issueKey, HUB_ISSUE_SLUG: issueKey.toLowerCase().replace(/[^a-z0-9]+/g, "_") } : {}) };
      // 输出写进文件而不是管道：Hub 重启时 CLI 不会因为管道断了而退出，新进程接着读这个文件
      const outFile = adopted?.out ?? join(work, "out.jsonl");
      const errFile = adopted?.err ?? join(work, "err.log");
      let child: ChildProcess | null = null;
      let pid = adopted?.pid ?? 0;
      if (!adopted) {
        const o = openSync(outFile, "w"), e = openSync(errFile, "w");
        let inputFd:number|undefined;
        try {
          if (viaStdin) {
            const file=join(work,`stdin-${randomUUID()}`);
            const fd=openSync(file,'wx',0o600);
            try { writeFileSync(fd,finalPrompt);inputFd=openSync(file,'r'); }
            finally { closeSync(fd);rmSync(file,{force:true}); }
          }
          child = spawn(cmd, rest, { cwd, env: { MCP_TOOL_TIMEOUT: String(HUB_TOOL_TIMEOUT_MS), ...compactEnv(agent.runtime), ...process.env, ...this.settings.secretEnv(), ...hubEnv }, stdio: [inputFd ?? 'ignore', o, e], detached: process.platform !== "win32" }); }
        finally { if(inputFd!==undefined)closeSync(inputFd); closeSync(o); closeSync(e); }
        this.track(child, cmd);
        pid = child.pid ?? 0;
      }
      const target = child ?? { pid, kill: (sig?: NodeJS.Signals | number) => { try { process.kill(pid, sig); return true; } catch { return false; } } };
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        this.runs.delete(task.id);
        try { report(true); } catch { /* 记账失败不影响结果 */ }
        err ? rej(err) : res();
      };
      // 跟读输出文件：每 300ms 读新增的部分，按行交给解析
      // 接回来的运行从上次读到的位置接着读：重读几十万行会把事件循环堵死（整个 Hub 失去响应）。
      // 老格式的交接记录没带位置，就从文件当前末尾开始——之前的对话本来就已经存在任务里了
      let offset = adopted ? adopted.offset ?? (existsSync(outFile) ? statSync(outFile).size : 0) : 0, buf = "", errSize = 0;
      const outFd = openSync(outFile, "r");
      const drain = () => {
        const size = fstatSync(outFd).size;
        while (offset < size) {
          const chunk = Buffer.alloc(Math.min(size - offset, 1 << 20));
          const n = readSync(outFd, chunk, 0, chunk.length, offset);
          if (n <= 0) break;
          offset += n;
          buf += chunk.subarray(0, n).toString("utf8");
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (l) onLine(l);
          }
        }
        try {
          const es = statSync(errFile).size;
          if (es !== errSize) { errSize = es; ctx.heartbeat(); }
        } catch { /* 没有 stderr 文件 */ }
      };
      const errTail = () => { try { return readFileSync(errFile, "utf8").slice(-4000); } catch { return ""; } };
      readErr = errTail;
      const finish = (code: number | null) => {
        if (settled) return;
        try { drain(); if (buf.trim()) onLine(buf.trim()); } catch (e) { return done(e as Error); }
        finally { try { closeSync(outFd); } catch { /* 已关闭 */ } }
        stderr = errTail();
        // 接回来的进程拿不到退出码：输出里有最终结果就算正常结束
        const ok = code === null ? !!result || !!lastText : code === 0;
        done(ok ? undefined : new Error(code === null ? `${cmd} 已结束但没有给出结果（Hub 重启期间接管）：${stderr.trim().split("\n").slice(-3).join(" ") || "（无输出）"}` : `${cmd} 退出码 ${code}：${stderr.trim().split("\n").slice(-3).join(" ") || "（无输出）"}`));
      };
      // 接回来的运行靠轮询判断存活：300ms 一次 × 20 多个运行太费，1.5s 足够发现已经结束的
      const pollMs = child ? 300 : 1500;
      const poll = setInterval(() => {
        try { drain(); } catch (e) { killProcessTree(target, "SIGKILL"); done(e as Error); return; }
        // 接回来的进程不是这个 Hub 的子进程，收不到 close 事件：看进程还在不在
        if (!child && !cliAlive(pid, adopted!.bin)) finish(null);
      }, pollMs);
      // 接回来的运行没有子进程句柄撑着事件循环：轮询本身就是在等它，不能 unref（否则没有 HTTP 服务时进程会提前退出）
      if (!adopted) poll.unref?.();
      this.runs.set(task.id, {
        taskId: task.id, pid, bin: adopted?.bin ?? cmd, runtime: agent.runtime, model: agent.cliModel, cwd, out: outFile, err: errFile,
        restore: restoreFiles.map((r) => ({ file: r.file, before: r.before })), skills: !!skillsDir, started: adopted?.started ?? new Date().toISOString(),
        at: () => offset,
        // 交接给新进程：这边不再读、不再收尾，Promise 永远不结束（进程马上退出）
        stop: () => { settled = true; clearInterval(poll); },
      });
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      const terminate = () => {
        killProcessTree(target, "SIGTERM");
        killTimer = setTimeout(() => killProcessTree(target, "SIGKILL"), 5000);
        killTimer.unref?.();
        if (!child) setTimeout(() => finish(null), 5500).unref?.();
      };
      if (child) {
        child.on("error", (e) => done(new Error(`无法启动 ${cmd}：${e.message}`)));
        child.on("close", (code) => { if (killTimer) clearTimeout(killTimer); finish(code); });
      }
      ctx.signal.addEventListener("abort", terminate, { once: true });
      });
    } finally {
      // 成功失败都检查：越界写入常常就是失败的原因（被拦下后工具崩了）
      if (sandboxed) { const denied = deniedWrites(`${stderr}\n${raw}\n${JSON.stringify(transcript)}`); if (denied.length) this.onSandboxDenied?.(task, denied); }
      if (skillsDir) this.cleanSkills(agent, cwd); // 技能目录只在那次运行期间存在
      for (const r of restoreFiles) r();
    }
    // pi 正常退出但最后一次请求仍是失败（没走到 agent_end）：按失败处理，交给 Hub 的网络重试
    if (piError && !result) throw new Error(piError);
    const final = result || lastText || raw.trim().split("\n").slice(-20).join("\n");
    if (transcript.length === 1) transcript.push({ role: "assistant", content: [{ type: "text", text: final }] });
    report(true);
    return { result: final, cost: cost ?? (msgUsage.size ? usageCost : undefined), inputTokens: inTok, outputTokens: outTok, transcript };
  }

    /** 把挂载的技能写成 Claude Code 原生技能目录；返回创建的目录（失败时返回 null，不影响运行） */
  private writeSkills(agent: Agent, cwd: string): string | null {
    const ids = agent.skills ?? [];
    if (!ids.length) return null;
    const root = join(cwd, ".claude", "skills");
    try {
      for (const id of ids) {
        const skill = this.settings.skill(id);
        if (!skill) continue;
        const dir = join(root, skill.id.toLowerCase().replace(/[^a-z0-9-]/g, "-"));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), skillMarkdown(skill));
      }
      this.excludeFromGit(cwd, ".claude/skills/");
      return root;
    } catch {
      return null;
    }
  }

  /** 加进仓库本地的 .git/info/exclude（不产生任何提交） */
  private excludeFromGit(cwd: string, entry: string) {
    try {
      const rel = execFileSync("git", ["-C", cwd, "rev-parse", "--git-path", "info/exclude"], { encoding: "utf8" }).trim();
      if (!rel) return;
      const file = rel.startsWith("/") ? rel : join(cwd, rel);
      const prev = existsSync(file) ? readFileSync(file, "utf8") : "";
      if (!prev.split("\n").includes(entry)) {
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, `${prev}${prev && !prev.endsWith("\n") ? "\n" : ""}${entry}\n`);
      }
    } catch {
      /* 不是 git 目录：不需要排除 */
    }
  }

  /** 运行结束后删掉本次写入的技能目录（保留用户自己的技能文件） */
  private cleanSkills(agent: Agent, cwd: string) {
    if (agent.runtime !== "claude-code" || !(agent.skills ?? []).length) return;
    const root = join(cwd, ".claude", "skills");
    try {
      for (const id of agent.skills) {
        const dir = join(root, id.toLowerCase().replace(/[^a-z0-9-]/g, "-"));
        rmSync(dir, { recursive: true, force: true });
      }
      if (existsSync(root) && !readdirSync(root).length) rmSync(root, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响结果 */
    }
  }
}
