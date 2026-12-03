import { resolve as resolvePath } from "node:path";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Store } from "./db.ts";
import { Runtime, type LLM } from "./runtime.ts";
import { makeLLM } from "./llm.ts";
import { setPriceResolver, setCliPriceResolver } from "./pricing.ts";
import { createApp } from "./server.ts";
import { Settings } from "./settings.ts";
import { Notifier } from "./notify.ts";
import { GitHub } from "./github.ts";
import { Linear } from "./linear.ts";
import { Workspace } from "./workspace.ts";
import { Work } from "./work.ts";
import { QA, detectDevEye } from "./qa.ts";
import { CliRunner } from "./cli.ts";
import { Assistant } from "./assistant.ts";
import { Automation } from "./automation.ts";
import { machineMemory, memoryState } from "./host-health.ts";
import { simulatedLLM } from "./simulate.ts";
import { buildApi } from "./api.ts";
import { detectRuntimeModels, detectRuntimes, resetRuntimeCaches } from "./runtimes.ts";
import { restartSpec, spawnReplacement } from "./restart.ts";
import { Uploads } from "./uploads.ts";
import { taskToken, type Security } from "./auth.ts";
import { Credentials } from "./credentials.ts";
import { importSeed, seedDemo } from "./seed.ts";
import { registerToolbox } from "./toolbox.ts";
import { Sessions } from "./session.ts";
import { registerSessionTools } from "./session-tools.ts";
import { CliChat } from "./assistant-cli.ts";
import { Previews } from "./preview.ts";
import { BuiltinBrowser, DevEyeBrowser } from "./browser.ts";

const env = (k: string, d: string) => process.env[k] ?? d;
/** 端口能不能绑定（旧进程放掉了没有）；timeoutMs 内每 250ms 试一次 */
async function portFree(port: number, host: string, timeoutMs: number): Promise<boolean> {
  const { createServer } = await import("node:net");
  const t0 = Date.now();
  for (;;) {
    const ok = await new Promise<boolean>((res) => { const s = createServer(); s.once("error", () => res(false)); s.listen(port, host, () => s.close(() => res(true))); });
    if (ok) return true;
    if (Date.now() - t0 > timeoutMs) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}
const simulate = process.env.HUB_SIMULATE === "1";
const dataDir = env("HUB_DATA", "./data");
// 输出管道断了（启动 Hub 的终端已关闭）时不要因 EPIPE 整个退出
for (const s of [process.stdout, process.stderr]) s.on("error", (e: NodeJS.ErrnoException) => { if (e.code !== "EPIPE") throw e; });
mkdirSync(dataDir, { recursive: true });
const port = Number(env("PORT", "18790"));
const hostname = env("HOST", "127.0.0.1");

// 作为重启拉起的新进程：先等旧进程放掉端口再做任何恢复动作（标记中断任务、清理遗留 CLI 进程）。
// 否则旧进程还在跑时，新进程就会把它手上的任务标成失败、杀掉它的 CLI，而自己又因端口被占而退出
if (process.env.HUB_RESTART === "1" && !(await portFree(port, hostname, 60_000))) {
  console.error(`[系统] 旧进程 60 秒内没有释放 ${hostname}:${port}，放弃这次重启（旧进程继续服务）`);
  process.exit(1);
}

const store = new Store(env("HUB_DB", join(dataDir, "agent-hub.db")));
// 上一个进程重启前交接的 CLI 运行：不标失败，稍后接回来接着跟（智能体并没有停）
const handoffs = CliRunner.readHandoff(join(dataDir, "tmp")).filter((h) => ["pending", "running"].includes(store.getTask(h.taskId)?.status ?? ""));
const interrupted = store.failInterrupted(handoffs.map((h) => h.taskId));
if (interrupted) console.warn(`标记了 ${interrupted} 个因重启中断的任务为 failed`);

// 从种子文件导入智能体、工具和 MCP 服务器：首次启动全部导入；之后只补种子里新增的角色（删掉的不会回来）
const seed = env("HUB_SEED", "./agents.seed.json");
if (existsSync(seed)) {
  const raw = JSON.parse(readFileSync(seed, "utf8"));
  const data = Array.isArray(raw) ? { agents: raw } : raw;
  const added = importSeed(store, data);
  if (added.length) console.log(`从 ${seed} 导入了 ${added.length} 个智能体：${added.join("、")}`);
}

const settings = new Settings(store);
const notifier = new Notifier(store, () => settings.get().notify);
const github = new GitHub(settings.githubToken);
const linear = new Linear(settings.linearToken);
const workspace = new Workspace(join(dataDir, "workspaces"), settings.githubToken);

// 模型调用：演示模式用脚本化模型；否则按模型条目找到所属连接（Anthropic 或 OpenAI 兼容）并路由
const sim = simulatedLLM();
const router = makeLLM(settings);
// 自定义模型按设置里填的价格估算花费；没填的沿用内置价格表
setCliPriceResolver((id) => settings.get().cliPrices?.[id] ?? null);
setPriceResolver((id) => { const m = settings.modelEntry(id); return m?.inputPrice != null && m?.outputPrice != null ? [m.inputPrice, m.outputPrice] : null; });
const llm: LLM = {
  create: (params, opts) => (simulate ? sim.create(params, opts) : router.create(params, opts)),
};
// 进程级密钥：给 CLI 任务桥签发任务级令牌。保存在数据目录里，重启后不变——
// 交接过来的 CLI 运行手里的令牌要继续有效，否则它调 Hub 工具（report_phase 等）会被拒
const internalSecret = (() => {
  const f = join(dataDir, ".internal-secret");
  try { const v = readFileSync(f, "utf8").trim(); if (v.length >= 32) return v; } catch { /* 首次启动 */ }
  const v = randomBytes(32).toString("hex");
  try { writeFileSync(f, v, { mode: 0o600 }); } catch { /* 写不了就每次换 */ }
  return v;
})();
const runtime = new Runtime(store, llm, {
  maxConcurrency: settings.get().concurrency.model,
  maxDepth: Number(env("HUB_MAX_DEPTH", "4")),
  maxHops: Number(env("HUB_MAX_HOPS", "3")),
});
const limits = settings.get().concurrency;
runtime.setConcurrency(limits.model, limits.total, limits.builtinModels, limits.reservePerStage);
runtime.forceBuiltin = simulate;
const memoryGate = () => {
  const { totalMb, availableMb } = machineMemory();
  return memoryState(totalMb, availableMb, settings.get().memoryPolicy).reason;
};
runtime.memoryGate = memoryGate;

const work = new Work(store, runtime, { notify: notifier, settings, github, linear, workspace, simulate });
const qa = new QA(store, runtime, settings, (id) => work.proj(id), simulate);
// 本分支预览 + 无头浏览器：测试阶段在工作项的 worktree 里起预览，交给 tester 用浏览器验收。
// 浏览器默认用 Hub 内置驱动（本机 Chrome）；设置里选了 DevEye 且可用时改走 DevEye。
const builtinBrowser = new BuiltinBrowser({
  headless: () => settings.get().qa.headless !== false,
  chromePath: () => settings.get().qa.chromePath || process.env.HUB_CHROME_PATH || null,
  shotDir: join(dataDir, "tmp", "screenshots"),
});
const devEyeBrowser = new DevEyeBrowser({
  extensionPath: () => settings.get().qa.deveyeExtension || process.env.HUB_DEVEYE_EXTENSION || null,
  installed: () => qa.cliDevEye,
});
const previews = new Previews({
  tmpDir: join(dataDir, "tmp", "preview"),
  backend: () => settings.get().qa.engine === "deveye" && devEyeBrowser.available() ? devEyeBrowser : builtinBrowser,
  backends: () => [builtinBrowser, devEyeBrowser],
});
qa.previews = simulate ? null : previews;
// 验收记录、工作目录都按 Hub 内部编号（hubKey），不按显示的编号——后者以来源系统为准，会变
qa.worktreeFor = (key) => {
  const v = work.list().find((i) => i.hubKey === key);
  const p = v && work.proj(v.projectId);
  if (!v || !p?.repo) return null;
  const dir = workspace.dir(p, v.hubKey);
  return existsSync(dir) ? dir : null;
};
// tester 报「依赖别的工作项」时校验编号
qa.resolveIssue = (ref) => { try { const i = work.find(ref); return { key: work.key(i), hubKey: work.hubKey(i), status: i.status }; } catch { return null; } };
work.qa = qa;
{ const n = work.resumeAfterRestart(); if (n) console.log(`[系统] ${n} 张被重启打断的工作项接着推`); }
void detectDevEye().then((ok) => { qa.cliDevEye = ok; });
const cliRunner = new CliRunner(settings, {
  totalSlots: runtime.totalSlots,
  store,
  tmpDir: join(dataDir, "tmp"),
  hubUrl: () => `http://127.0.0.1:${port}`,
  taskToken: (id) => taskToken(id, internalSecret),
  // 委派出去的子任务沿任务树找根任务；测试任务按测试记录反查被测工作项
  issueKeyFor: (task) => {
    const root = task.parentId ? store.getTask(task.rootId) ?? task : task;
    if (root.issueId != null) return work.list().find((i) => i.id === root.issueId)?.hubKey ?? null;
    return root.source === ("qa" as typeof root.source) ? qa.issueKeyOfTask(root.id) : null;
  },
  cwdFor: (task) => {
    // 测试任务不挂工作项（否则会被当成工作项的主运行），按测试记录反查，在被测工作项的 worktree 里跑
    const qaKey = task.issueId == null && task.source === ("qa" as typeof task.source) ? qa.issueKeyOfTask(task.id) : null;
    if (qaKey) {
      const v = work.list().find((i) => i.hubKey === qaKey);
      const p = v && work.proj(v.projectId);
      return v && p && workspace.enabledFor(p, store.getAgent(task.agent)) ? workspace.dir(p, v.hubKey) : null;
    }
    if (task.issueId == null) return null;
    const v = work.list().find((i) => i.id === task.issueId);
    const p = v && work.proj(v.projectId);
    return v && p && workspace.enabledFor(p, store.getAgent(task.agent)) ? workspace.dir(p, v.hubKey) : null;
  },
});
runtime.cli = cliRunner;
cliRunner.adopt(handoffs);
// 上一个 Hub 进程被强杀 / 崩溃时留下的 CLI：先清掉，免得它和即将重试的新运行同时改一个 worktree
const reaped = cliRunner.reapOrphans();
if (reaped) console.warn(`结束了上次遗留的 ${reaped} 个 CLI 进程`);
for (const h of handoffs) runtime.resume(h.taskId);
if (handoffs.length) console.log(`[系统] 接回了上一个进程交接的 ${handoffs.length} 个 CLI 运行，智能体继续干活`);
work.shotDir = resolvePath(dataDir, "tmp", "screenshots");
// 预先检测 pi 能用的模型：兜底换模型时据此跳过本机没配的供应商
void detectRuntimeModels("pi").catch(() => {});
// 中断后续跑：CLI 底座按会话恢复，内置底座装回之前的对话
// 带上这次实际用的底座：兜底 / 小单换了底座时，要用这张单在那个底座上的会话，不能拿另一个 CLI 的会话 ID 去续（OPS-567）
cliRunner.sessionFor = (task, agent) => work.sessionFor(task, agent);
cliRunner.onSessionStarted = (task, id) => work.sessionStarted(task, id);
cliRunner.onSandboxDenied = (task, paths) => work.sandboxDenied(task, paths);
runtime.resumeMessagesFor = (task) => work.resumeMessagesFor(task);
// 可选的文件 / 命令 / 知识检索工具：按智能体的 builtinTools 逐个开启
registerToolbox(runtime, { work, workspace, store, settings });
// 智能体会话：两个智能体围绕一个议题多轮往返，收敛出一条结论。
// driver 用 callAgent 起独立任务，不挂在发起方任务树下，避免嵌套过深。
const sessions = new Sessions(store);
registerSessionTools(runtime, sessions, async (agent, input, o) => {
  const r = await runtime.callAgent(agent, input, { timeoutMs: o?.timeoutMs, priority: 2 });
  if (r.error) throw new Error(`智能体 ${agent} 调用失败：${r.error}`);
  const task = store.getTask(r.taskId);
  const tokens = task ? task.inputTokens + task.outputTokens : 0;
  return { text: r.result ?? "", tokens };
});
const assistant = new Assistant(store, runtime, work, settings, () => llm, simulate);
// 没有模型 API 连接时，管家借本机已登录的 Claude Code 回答（检测结果缓存 60 秒，与「执行节点」一致）
assistant.cli = new CliChat({
  checkLaunch: () => { const reason = memoryGate(); if (reason) throw new Error(`机器内存保护：${reason}，暂不启动新的管家 CLI`); },
  bin: async () => {
    const cc = (await detectRuntimes()).runtimes.find((r) => r.id === "claude-code");
    return cc?.installed && cc.login?.ok !== false ? cc.path : null;
  },
  hubUrl: () => `http://127.0.0.1:${port}`,
  taskToken: (id) => taskToken(id, internalSecret),
  tmpDir: join(dataDir, "tmp"),
});
const automation = new Automation(store, runtime, work, qa, assistant, { sentinelMs: simulate ? 8000 : 60_000, leadMs: simulate ? 12_000 : 300_000 });

// 演示模式铺一套示例数据；正式模式下不自动建项目，由用户在界面上创建第一个项目
if (simulate && work.projectsRaw().length === 0) await seedDemo(work, settings, store);

runtime.events.on("event", (e) => {
  if (e.type === "task" && ["completed", "failed", "cancelled"].includes(e.task.status))
    console.log(`[task] ${e.task.agent} ${e.task.id.slice(0, 8)} ${e.task.status}${e.task.error ? " - " + e.task.error : ""}`);
});

/** 热重载：清空运行底座缓存、重新检测 CLI、补种新增角色。设置在每次使用时读取，无需额外动作 */
const reload = async () => {
  resetRuntimeCaches();
  const data = await detectRuntimes(true);
  if (existsSync(seed)) {
    try { importSeed(store, JSON.parse(readFileSync(seed, "utf8"))); } catch { /* 种子文件损坏不影响服务 */ }
  }
  return { runtimes: data.runtimes.filter((r) => r.installed).map((r) => `${r.name} ${r.version ?? ""}`.trim()), agents: store.listAgents().length };
};

/** 进程级重启：先回复请求，再拉起新进程并退出（新进程会重试绑定端口） */
/**
 * 重启。mode = "idle"：先暂停开始新的工作项运行，等运行中的都结束再重启（不打断智能体）；
 * 被挂起的工作项在新进程启动后自动开始。mode = "now"：立即重启，运行中的会被中断，由哨兵重试。
 */
let idleRestart: { since: string; timer: NodeJS.Timeout } | null = null;
const IDLE_RESTART_MAX = Number(process.env.HUB_IDLE_RESTART_MAX_MS ?? 15 * 60_000);
const restart = (mode: "now" | "idle" = "now") => {
  if (mode === "idle") {
    if (idleRestart) return `已在等待：还有 ${work.activeIssueRuns()} 个运行中的任务`;
    work.pauseStarts = true;
    const tick = () => {
      if (!idleRestart) return;
      if (work.activeIssueRuns() === 0) { idleRestart = null; restartNow(); return; }
      // 排空期间不开始新任务，整条流水线都在等：最多等 IDLE_RESTART_MAX，超时直接重启，被打断的由新进程按「被重启中断」续跑
      if (Date.now() - Date.parse(idleRestart.since) > IDLE_RESTART_MAX) {
        console.log(`[系统] 等待空闲已超过 ${Math.round(IDLE_RESTART_MAX / 60_000)} 分钟，还有 ${work.activeIssueRuns()} 个在跑，直接重启（由新进程续跑）`);
        idleRestart = null; restartNow(); return;
      }
      idleRestart.timer = setTimeout(tick, 3000);
    };
    idleRestart = { since: new Date().toISOString(), timer: setTimeout(tick, 0) };
    console.log(`[系统] 将在空闲时重启：等待 ${work.activeIssueRuns()} 个运行中的任务结束`);
    runtime.events.emit("event", { type: "work", kind: "restart" } as never);
    return `等 ${work.activeIssueRuns()} 个运行中的任务结束后重启（最多等 ${Math.round(IDLE_RESTART_MAX / 60_000)} 分钟）`;
  }
  return restartNow();
};
/** 取消空闲重启：放行被挂起的工作项 */
const cancelRestart = () => {
  if (!idleRestart) return 0;
  clearTimeout(idleRestart.timer);
  idleRestart = null;
  work.pauseStarts = false;
  return work.resumeParked();
};
const restartState = () => (idleRestart ? { since: idleRestart.since, waiting: work.activeIssueRuns() } : null);
const restartNow = () => {
  const spec = restartSpec(undefined, { logFile: join(dataDir, "logs", "hub.log") });
  console.log(`[系统] 正在重启：${spec.command} ${spec.args.join(" ")}`);
  setTimeout(() => {
    try { spawnReplacement(spec); } catch (e) { console.error("[系统] 拉起新进程失败", e); return; }
    assistant.closeLive();
    // 运行中的 CLI 不杀：交给新进程接着跟（它们的输出写在文件里，不受这边退出影响）
    runtime.shuttingDown = true;
    const handed = cliRunner.handoff();
    if (handed) console.log(`[系统] ${handed} 个 CLI 运行交给新进程接着跟`);
    // 收尾最多等 5 秒：某个预览 / MCP 连接卡住时也要退出，否则新进程一直拿不到端口
    setTimeout(() => process.exit(0), 5000).unref();
    void Promise.all([previews.stopAll(), runtime.mcp.closeAll()]).finally(() => process.exit(0));
  }, 150);
  return "正在重启";
};

const uploads = new Uploads(store, join(dataDir, "uploads"));
assistant.uploads = uploads;
const api = buildApi({ dataDir, store, runtime, settings, notifier, work, qa, automation, assistant, simulate, reload, restart, cancelRestart, restartState, uploads });
// 上次「空闲时重启」挂起的工作项：等服务就绪后自动开始
setTimeout(() => { const n = work.resumeParked(); if (n) console.log(`[系统] 恢复了 ${n} 个因重启挂起的工作项`); }, 2000).unref();
// 访问控制：账号登录（HUB_USER / HUB_PASSWORD，未设置密码时用 HUB_TOKEN 作密码）；HUB_TOKEN 同时留给 API / MCP 用。
// 用户首次登录后自己设置账号密码，写到 data/auth.json 并优先于环境变量（删掉该文件即退回初始密码）。
const credentials = new Credentials(join(dataDir, "auth.json"));
const security: Security = {
  user: process.env.HUB_USER || "admin",
  password: process.env.HUB_PASSWORD || process.env.HUB_TOKEN || "",
  token: process.env.HUB_TOKEN,
  credentials,
  internalSecret,
};
if (!["127.0.0.1", "localhost", "::1"].includes(hostname) && !security.password && !security.token && !credentials.initialized)
  console.warn("警告：服务监听在非本机地址且未设置登录密码或 HUB_TOKEN，任何人都能访问并让智能体执行命令。请设置 HUB_PASSWORD（或 HUB_TOKEN）。");
const fetch = createApp(store, runtime, security, { ...api, uploads, shotDir: join(dataDir, "tmp", "screenshots") }).fetch;
/** 监听端口；作为重启拉起的新进程时旧进程可能还没释放端口，重试若干次 */
function listen(attempt = 1) {
  const server = serve({ fetch, port, hostname }, () =>
    console.log(`agent-hub listening on http://${hostname}:${port}${simulate ? "（演示模式：模型回复为脚本生成）" : ""}`),
  );
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE" && process.env.HUB_RESTART === "1" && attempt < 40) {
      try { server.close(); } catch { /* 已关闭 */ }
      setTimeout(() => listen(attempt + 1), 250);
      return;
    }
    console.error(`无法监听 ${hostname}:${port}：${err.message}`);
    process.exit(1);
  });
}
listen();

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => { assistant.closeLive(); runtime.shuttingDown = true; cliRunner.killAll(); setTimeout(() => process.exit(0), 5000).unref(); void Promise.all([previews.stopAll(), runtime.mcp.closeAll()]).finally(() => process.exit(0)); });
