import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaMessage,
  BetaMessageParam,
  BetaToolResultBlockParam,
  BetaToolUnion,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { z } from "zod";
import type { Store } from "./db.ts";
import { McpManager } from "./mcp-client.ts";
import { buildExternalTools, type ExternalTools, type ToolHandler, type ToolOutput } from "./tools.ts";
import type { Agent, BusMessage, HubEvent, RunRoute, Task, TaskSource } from "./types.ts";
import { costOf } from "./pricing.ts";
import { priorityRank } from "./priority.ts";
import { modelStage, type ModelStage, PrioritySlots } from "./slots.ts";
import { builtinReceipt, recordReceipt } from "./receipt.ts";
import { backoffMs, CLI_RETRY_MS, downKind, downUntil, isTransientError, providerDown, retryInPlace, sleep } from "./transient.ts";

/** 非内置运行底座（Claude Code 等 CLI）的执行器 */
export interface CliExecutor {
  /** 取得该运行底座的一个进程槽位（超过并发上限时按优先级排队） */
  acquire?(runtime: string, priority: number, signal: AbortSignal, model?: string, onWait?: (reason: string | null) => void, stage?: ModelStage): Promise<() => void>;
  /** 这个底座 + 模型现在是否已经满载（再来的任务要排队） */
  busy?(runtime: string, model: string): boolean;
  /** 本机这个底座能不能用这个模型（检测过的模型清单里没有 = 不能用） */
  available?(runtime: string, model: string): boolean;
  /** 这个底座 + 模型前面还有几个在排队；超过 overflow 时溢出到有空位的兜底模型 */
  queued?(runtime: string, model: string): number;
  overflow?(): number;
  /** 兜底：智能体配置的模型用不了时，依次可换的底座和模型 */
  fallbacks?(agent: Agent): { runtime: string; model: string }[];
  /** 上一个 Hub 进程交接过来、还在跑的运行：只能用它原来的底座和模型 */
  writerFence?(taskId:string): (()=>boolean)|null;
  adoptInfo?(taskId: string): { runtime: string; model: string } | null;
  /** 用一个极小的请求试这个底座 + 模型现在能不能用（探额度是否恢复） */
  probe?(runtime: string, model: string): Promise<boolean>;
  run(task: Task, agent: Agent, ctx: { system: string; signal: AbortSignal; heartbeat: () => void; /** 运行中的对话记录（增量，给界面实时看） */ progress?: (transcript: BetaMessageParam[]) => void; /** 不续原来的会话（兜底换了底座） */ fresh?: boolean; /** 到目前为止的用量（边跑边报，被打断也能记账） */ usage?: (u: { cost: number; inputTokens: number; outputTokens: number }) => void }): Promise<{ result: string; cost?: number; inputTokens?: number; outputTokens?: number; transcript?: BetaMessageParam[] }>;
}

export interface RuntimeHooks {
  /** Explicit project/role grants for this exact stage, resolved from persisted work, not model output. */
  readOnlyStage?(task:Task): boolean;
  stageRoute?(task:Task): {models:{runtime:string;model:string}[]; reason:string; preferFree?:boolean}|null;
  /** 智能体结束回合时调用；返回字符串则作为用户消息续跑 */
  continuation?(task: Task, finalText: string): string | null | Promise<string | null>;
  /** 追加到系统提示词的内容（技能目录等） */
  systemExtra?(task: Task, agent: Agent): string;
  /** 某个底座 + 模型被判为暂时用不了（until 之前避开）；鉴权类问题要人处理 */
  modelDown?(key: string, reason: string, until: number): void;
  /** 探到被避开的模型（余额不足）已经恢复 */
  modelRestored?(key: string): void;
  /** 这次运行换一套底座 / 模型来跑（例如返工多次后升级到更强的模型）；返回 null 表示照智能体自己的配置 */
  agentFor?(task: Task, agent: Agent, explain?: (reason: string) => void): Agent | null;
  /** CLI 底座兜底换了模型（from → to），reason 是原来那个的报错 */
  fallback?(task: Task, from: string, to: string, reason: string): void;
  /** 网络抖动，等一会儿用同一个模型重试（第 n 次，等 waitMs 毫秒） */
  retrying?(task: Task, model: string, n: number, reason: string, waitMs: number): void;
}

/** 可替换的模型调用接口，方便测试时注入假模型 */
export interface LLM {
  create(params: MessageCreateParamsNonStreaming, opts: { signal: AbortSignal }): Promise<BetaMessage>;
}

export function anthropicLLM(client = new Anthropic()): LLM {
  return {
    create: (params, opts) => client.beta.messages.create(params, { signal: opts.signal }),
  };
}

export interface RuntimeOptions {
  maxConcurrency: number; // 同时在途的模型请求数
  maxDepth: number; // call_agent 委派链最大深度
  maxHops: number; // 总线触发链最大跳数
}

const READ_STAGE_TOOLS = new Set(['list_issues','get_issue','load_skill','read_file','list_files','search_repo','search_knowledge']);
const TERMINAL = new Set(["completed", "failed", "cancelled"]);

const CallAgentInput = z.object({ agent: z.string(), task: z.string().min(1) });
const PublishInput = z.object({ topic: z.string().min(1), content: z.string().min(1) });
const ReadTopicInput = z.object({ topic: z.string().min(1), limit: z.number().int().min(1).max(200).optional() });

class ToolError extends Error {}

export class Runtime {
  readonly events = new EventEmitter();
  private sem: PrioritySlots;
  private modelLimit: number;
  private totalLimit = Infinity;
  private reservePerStage = 0;
  readonly totalSlots = new PrioritySlots(() => this.totalLimit, () => this.reservePerStage);
  private controllers = new Map<string, AbortController>();
  private store: Store;
  private llm: LLM;
  private opts: RuntimeOptions;
  readonly mcp: McpManager;
  /** 由其他模块注册的内置工具（所有智能体可用），如工作项工具 */
  private extraTools = new Map<string, { def: BetaToolUnion; run: ToolHandler; when?: (task: Task, agent: Agent) => boolean }>();
  private hooks: RuntimeHooks = {};
  cli: CliExecutor | null = null;
  readonly resourceWait = new Map<string, string>();
  memoryGate?: () => string | null;
  readonly memoryWaiting = new Set<string>();
  private nextRecovery = 0;
  private async awaitMemory(id: string, signal: AbortSignal) {
    try {
      for (;;) {
        signal.throwIfAborted();
        const reason = this.memoryGate?.();
        if (!reason && (!this.memoryWaiting.has(id) || Date.now() >= this.nextRecovery)) {
          if (this.memoryWaiting.has(id)) this.nextRecovery = Date.now() + 1000;
          return;
        }
        this.memoryWaiting.add(id);
        this.resourceWait.set(id, reason ? `机器内存保护：${reason}` : "内存已恢复，分批启动中");
        await delay(2000, undefined, { signal });
      }
    } finally { if (this.memoryWaiting.delete(id)) this.resourceWait.delete(id); }
  }
  /** 演示模式：忽略智能体的运行底座，全部走内置循环（脚本化模型） */
  forceBuiltin = false;

  constructor(store: Store, llm: LLM, opts: RuntimeOptions, mcp = new McpManager()) {
    this.store = store;
    this.llm = llm;
    this.opts = opts;
    this.mcp = mcp;
    this.modelLimit = opts.maxConcurrency;
    this.sem = new PrioritySlots(() => this.modelLimit);
    const saved = store.docGet<{ list: [string, number][]; info?: Record<string, { reason: string; kind: string; since: string; strikes: number }> }>("meta", "modelsDown");
    for (const [k, t] of saved?.list ?? []) if (t > Date.now()) { this.down.set(k, t); if (saved?.info?.[k]) this.downInfo.set(k, saved.info[k]); }
    this.events.setMaxListeners(0);
  }

  // ======================= 对外 API =======================

  /** 续跑时提供之前的对话（由 Work 注入）；返回 null 表示从头开始 */
  resumeMessagesFor: ((task: Task) => BetaMessageParam[] | null) | null = null;

  /** 注册一个对所有智能体可用的内置工具 */
  addTool(def: BetaToolUnion & { name: string }, run: ToolHandler, when?: (task: Task, agent: Agent) => boolean) {
    this.extraTools.set(def.name, { def, run, when });
  }

  /** 调整内置运行底座同时在途的模型请求数（设置里修改后立即生效） */
  private builtinLimits: Record<string,number> = {};
  private builtinSlots = new Map<string,PrioritySlots>();
  private slotNotice?: NodeJS.Timeout;
  private slotsChanged() {
    // No database write per tool/model transition. The browser also throttles snapshot reads.
    this.slotNotice ??= setTimeout(() => { this.slotNotice = undefined; this.events.emit('event', {type:'board-slots'}); }, 300).unref();
  }
  private builtinActivity = new Map<string, 'queued' | 'busy'>();
  private async builtinRequest<T>(model: string, call: () => Promise<T>, priority: number, signal: AbortSignal, stage: ModelStage = 'coordinate', taskId?: string) {
    let slots = this.builtinSlots.get(model);
    if (!slots) { slots = new PrioritySlots(() => this.builtinLimits[model] ?? Infinity); this.builtinSlots.set(model,slots); }
    if (taskId) { this.builtinActivity.set(taskId, 'queued'); this.slotsChanged(); }
    const acquired = () => { if (taskId) { this.builtinActivity.set(taskId, 'busy'); this.slotsChanged(); } return call(); };
    try { return await this.totalSlots.run(() => slots.run(() => this.sem.run(acquired, priority, signal, stage), priority, signal, stage), priority, signal, stage); }
    finally { if (taskId) { this.builtinActivity.delete(taskId); this.slotsChanged(); } }
  }
  setConcurrency(n: number, total?: number, builtinLimits?: Record<string,number>, reservePerStage = 0) {
    this.reservePerStage = reservePerStage;
    this.builtinLimits = builtinLimits ?? {}; for (const slot of this.builtinSlots.values()) slot.pump();
    if (total !== undefined) { this.totalLimit = Math.max(1, total); this.totalSlots.pump(); }
    this.modelLimit = Math.max(1, Math.floor(n) || 1);
    this.sem.pump();
  }
  concurrency() {
    return { total: { limit: this.totalLimit, reservePerStage: Math.min(this.reservePerStage, Math.floor(this.totalLimit / 4)), stages: this.totalSlots.stages, running: this.totalSlots.running, waiting: this.totalSlots.waiting }, model: { limit: this.modelLimit, running: this.sem.running, waiting: this.sem.waiting } };
  }

  setHooks(h: RuntimeHooks) {
    this.hooks = { ...this.hooks, ...h };
  }

  /** 设置里更换 API Key 等情况下替换模型客户端 */
  setLLM(llm: LLM) {
    this.llm = llm;
  }
  /** 不占智能体槽位的一次性模型调用（判断难易之类的小问题）：返回文本 */
  async quickAsk(model: string, prompt: string, timeoutMs = 30_000): Promise<string> {
    const signal = AbortSignal.timeout(timeoutMs);
    const res = await this.builtinRequest(model, () => this.llm.create({ model, max_tokens: 400, messages: [{ role: "user", content: prompt }] } as never, { signal }), 0, signal);
    return (res.content as { type: string; text?: string }[]).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
  }

  /** 供 CLI 底座通过 MCP 桥调用 Hub 的工具（以某个任务的身份） */
  async invokeTool(taskId: string, name: string, input: unknown): Promise<ToolOutput> {
    const task = this.store.getTask(taskId);
    if (!task || TERMINAL.has(task.status)) throw new Error("任务不存在或已结束");
    const agent = this.store.getAgent(task.agent);
    if (!agent) throw new Error("智能体不存在");
    if (this.hooks.readOnlyStage?.(task) && !READ_STAGE_TOOLS.has(name)) return {content:'本阶段只读，不可变更工作项、派单或汇报交付',isError:true};
    const signal = this.controllers.get(taskId)?.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    this.touch(taskId);
    const extra = this.extraTools.get(name);
    if (extra && (!extra.when || extra.when(task, agent))) return extra.run(input, { task, agent, signal });
    return { content: await this.runTool(name, input, agent, task) };
  }

  /** 供 CLI 桥列出某任务可用的 Hub 工具 */
  toolDefsFor(taskId: string): BetaToolUnion[] {
    const task = this.store.getTask(taskId);
    const agent = task && this.store.getAgent(task.agent);
    return task && agent ? this.toolsFor(agent, task).filter((t) => !("type" in t && t.type && t.type !== "custom")) : [];
  }

  /** 心跳：更新任务的 updated_at，哨兵据此判断是否卡住 */
  touch(id: string) {
    this.store.updateTask(id, {});
  }

  /** 结束一个运行中的任务（由工作项生命周期等调用） */
  fail(id: string, error: string) {
    this.controllers.get(id)?.abort();
    this.finish(id, { status: "failed", error });
  }

  /** 重新排队一个已有的任务（Hub 重启后接回上一个进程交接的 CLI 运行） */
  resume(id: string): boolean {
    const t = this.store.getTask(id);
    if (!t || !["pending", "running"].includes(t.status)) return false;
    const task = this.store.updateTask(id, { status: "pending" });
    this.emitTask(task);
    this.enqueueReady(task);
    return true;
  }

  /** 创建任务并异步开始执行，立即返回任务记录 */
  submit(
    agentName: string,
    input: string,
    meta: { parent?: Task; source?: TaskSource; hops?: number; issueId?: number | null; priority?: number; collaboration?: Task["collaboration"]; boardScope?: Task['boardScope'] } = {},
  ): Task {
    if (!this.store.getAgent(agentName)) throw new Error(`unknown agent: ${agentName}`);
    const id = randomUUID();
    const task = this.store.insertTask({
      id,
      agent: agentName,
      input,
      status: "pending",
      result: null,
      error: null,
      parentId: meta.parent?.id ?? null,
      rootId: meta.parent?.rootId ?? id,
      depth: meta.parent ? meta.parent.depth + 1 : 0,
      hops: meta.hops ?? 0,
      source: meta.source ?? "api",
      issueId: meta.issueId ?? null,
      collaboration: meta.collaboration,
      boardScope: meta.boardScope,
      priority: meta.priority ?? meta.parent?.priority ?? 0,
    });
    this.emitTask(task);
    this.enqueueReady(task);
    return task;
  }

  /**
   * 直接调用一个智能体并等待结果（管家、外部入口用）。
   * 与智能体之间的 call_agent 不同：这里没有父任务，也不受 delegation 限制，
   * 调用方拿到的是最终回复文本。
   */
  /** CLI 任务持有的进程槽位（可在阻塞等待时让出） */
  /** 暂时用不了的底座 + 模型（runtime|model）→ 到什么时候之前不再派活 */
  /**
   * Hub 正在退出（重启 / 收到终止信号）：之后被杀掉的 CLI 进程会以退出码 143 结束，不能当成任务失败记下来
   * （会计入连续失败、显示成「上次失败」）。这时不写结果，保持运行中，由新进程统一标为「被重启中断」后续跑。
   */
  shuttingDown = false;
  private down = new Map<string, number>();
  private isDown(runtime: string, model: string) { const t = this.down.get(`${runtime}|${model}`); return !!t && t > Date.now(); }
  /** 记下暂时用不了的模型并持久化（重启后仍然避开，不必每个任务再先失败一次） */
  private markDown(key: string, reason: string) {
    // 一小时内同一个模型第几次被判定不可用：临时故障反复出现要避开更久
    const prev = this.downInfo.get(key);
    const strikes = prev && Date.now() - Date.parse(prev.since) < 3600_000 ? prev.strikes + 1 : 1;
    const until = downUntil(reason, new Date(), strikes);
    const known = this.down.get(key) ?? 0;
    this.down.set(key, until);
    this.downInfo.set(key, { reason: reason.slice(0, 300), kind: downKind(reason), since: prev && strikes > 1 ? prev.since : new Date().toISOString(), strikes });
    this.saveDown();
    if (known <= Date.now()) this.hooks.modelDown?.(key, reason, until); // 只在新判定时通知一次
  }
  /** 每个被避开模型的原因、首次判定时间、一小时内的次数 */
  private downInfo = new Map<string, { reason: string; kind: string; since: string; strikes: number }>();
  private saveDown() {
    const live = [...this.down].filter(([, t]) => t > Date.now());
    this.store.docPut("meta", "modelsDown", { id: "modelsDown", list: live, info: Object.fromEntries(live.map(([k]) => [k, this.downInfo.get(k)]).filter(([, v]) => v)) });
  }
  private probedAt = new Map<string, number>();
  /**
   * 余额不足的模型：每 10 分钟用一个极小的请求探一次额度（不带任何上下文，花费可以忽略），
   * 探通了就恢复，工作项接着跑。不拿正在等的工作项去试——一次就要带十几万上下文。
   */
  async probeDown(everyMs = 10 * 60_000): Promise<string[]> {
    if (!this.cli?.probe) return [];
    const back: string[] = [];
    for (const [key, info] of this.downInfo) {
      if (!this.down.get(key) || this.down.get(key)! <= Date.now() || info.kind !== "余额不足") continue;
      if (Date.now() - (this.probedAt.get(key) ?? 0) < everyMs) continue;
      if (this.memoryGate?.()) break;
      this.probedAt.set(key, Date.now());
      const [rt, model] = key.split("|");
      if (await this.cli.probe(rt, model).catch(() => false)) { this.restoreModel(key); this.hooks.modelRestored?.(key); back.push(key); }
    }
    return back;
  }
  /** 人工恢复一个被避开的模型（比如刚配好了供应商） */
  restoreModel(key: string) { this.down.delete(key); this.downInfo.delete(key); this.saveDown(); }
  /** 这个智能体这次该用哪个底座和模型：自己的不可用时，取兜底链里第一个可用的 */
  private routeCli(agent: Agent, tried: Set<string> = new Set(), base = agent, preferFree = false): Agent | null {
    const approved = [{ runtime: base.runtime, model: base.cliModel }, ...(base.allowedModels ?? [])];
    const extras = this.cli?.fallbacks?.(base) ?? approved;
    const cands = [{ runtime: agent.runtime, model: agent.cliModel }, ...extras.filter(c => approved.some(a => a.runtime === c.runtime && a.model === c.model))].filter((c, i, list) => list.findIndex(x => x.runtime === c.runtime && x.model === c.model) === i);
    // 本机不可用的模型（包括智能体自己配的）直接跳过：去撞只会得到「未登录供应商」
    const usable = cands.filter((c) => !tried.has(`${c.runtime}|${c.model}`) && !this.isDown(c.runtime, c.model) && (this.cli?.available?.(c.runtime, c.model) ?? true));
    // 自己的模型能用就用（满了就排队）；已经在兜底时，优先挑现在有空位的，都满了才排第一个的队
    let own = usable[0] && usable[0].runtime === agent.runtime && usable[0].model === agent.cliModel ? usable[0] : null;
    // 自己的模型排队太长（例如并发很小的订阅），而兜底链里有空位：溢出过去，别让一串任务干等
    const limit = this.cli?.overflow?.() ?? 0;
    if (own) {
      const overflow = limit > 0 && (this.cli?.queued?.(own.runtime, own.model) ?? 0) >= limit;
      const scanWouldQueue = preferFree && this.cli?.busy?.(own.runtime, own.model);
      if ((overflow || scanWouldQueue) && usable.slice(1).some(c => !this.cli?.busy?.(c.runtime, c.model))) own = null;
    }
    const ok = own ?? usable.find((c) => !this.cli?.busy?.(c.runtime, c.model)) ?? usable[0];
    return ok ? { ...agent, runtime: ok.runtime, cliModel: ok.model } : null;
  }
  /** 查看暂时避开的模型（界面 / 调试用） */
  downList() { return [...this.down].filter(([, t]) => t > Date.now()).map(([k, t]) => ({ key: k, until: new Date(t).toISOString(), ...(this.downInfo.get(k) ?? {}) })); }
  private slotHandles = new Map<string, { held: () => boolean; release: () => void; reacquire: () => Promise<void> }>();
  taskSlot(t:Pick<Task,'id'|'status'>) {
    const reason = this.resourceWait.get(t.id) ?? null;
    const slot = this.slotHandles.get(t.id)?.held() ? 'busy' : this.builtinActivity.get(t.id) ?? (reason || t.status==='pending' ? 'queued' : 'idle');
    return {slot, reason} as const;
  }
  boardRuns() { return this.store.activeBoardTasks().map(t=>({...t,...this.taskSlot(t)})); }
  /**
   * 阻塞等待别的工作（等测试、等委派的子任务、等人确认需求）期间让出 CLI 槽位，结束后再拿回。
   * 否则「占着槽位等待」的任务会和「等槽位才能开始」的任务互相卡死：
   * 例如 Claude Code 并发上限 2、两个开发任务都在等测试，tester 永远拿不到槽位。
   * 非 CLI 任务（内置底座按模型请求限流）直接执行 fn。
   */
  async waiting<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const h = this.slotHandles.get(taskId);
    if (!h) return fn();
    h.release(); this.slotsChanged();
    try { return await fn(); }
    finally { await h.reacquire().catch(() => {}); this.slotsChanged(); } // 拿回时被取消：任务本身也已取消，交给原有流程收尾
  }

  async callAgent(agentName: string, input: string, opts: { timeoutMs?: number; priority?: number; collaboration?: Task["collaboration"]; boardScope?: Task['boardScope'] } = {}): Promise<{ taskId: string; status: string; result: string | null; error: string | null; timedOut: boolean }> {
    if (!this.store.getAgent(agentName)) throw new Error(`智能体 ${agentName} 不存在`);
    const task = this.submit(agentName, input, { source: "api", hops: 0, priority: opts.priority ?? 2, collaboration: opts.collaboration, boardScope: opts.boardScope });
    const done = await this.waitFor(task.id, opts.timeoutMs ?? 120_000);
    const timedOut = !TERMINAL.has(done.status);
    // A one-shot collaboration has lost its waiter. Drop only its own unstarted
    // queue entry, never a writer or an in-flight/reacquiring CLI. Report the
    // state at expiry (not a fabricated verdict) to the caller.
    if(timedOut && opts.collaboration && done.status==='pending' && this.store.taskStatus(task.id)==='pending') this.cancel(task.id);
    return { taskId: task.id, status: done.status, result: done.result ?? null, error: done.error ?? null, timedOut };
  }

  /** 模型调用遇到网络抖动时退避重试，最多约 7 分钟；其他错误原样抛出 */
  /**
   * 调模型，遇到「某个参数不认」的 400 就去掉它重试。只对这一次请求去掉、不记住：
   * 只有部分渠道不认，其他渠道带着 cache_control 能省钱。
   * 网关会把请求轮到不同上游渠道：有的渠道不认顶层 cache_control、fallbacks 等较新的参数，
   * 报「cache_control: Extra inputs are not permitted」。这些都是锦上添花的参数，去掉不影响结果；
   * 不处理的话整次调用失败（11-30 负责人代为决定因此失败 35 次，单子全落到人身上）。
   */
  private async createTolerant(params: Record<string, unknown>, signal: AbortSignal) {
    const OPTIONAL = ["cache_control", "fallbacks", "betas", "output_config"];
    const drop = new Set<string>();
    for (let n = 0; ; n++) {
      const p = Object.fromEntries(Object.entries(params).filter(([k]) => !drop.has(k)));
      try { return await this.llm.create(p as never, { signal }); }
      catch (e) {
        const m = /(\w+)(?:\.\w+)*: Extra inputs are not permitted|Unrecognized request argument supplied: (\w+)|unknown (?:field|parameter)[:\s"']+(\w+)/i.exec(String((e as Error)?.message ?? e));
        const field = m?.[1] ?? m?.[2] ?? m?.[3];
        if (!field || !OPTIONAL.includes(field) || drop.has(field) || n >= OPTIONAL.length) throw e;
        drop.add(field);
        console.warn(`[模型] 这次请求的上游渠道不认参数 ${field}，去掉后重试`);
      }
    }
  }
  private async createWithRetry<T>(taskId: string, fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    for (let n = 0; ; n++) {
      try { return await fn(); }
      catch (e) {
        if (signal.aborted || n >= 6 || !isTransientError(e)) throw e;
        const wait = backoffMs(n) * 1000;
        console.warn(`[task] ${taskId.slice(0, 8)} 模型调用网络异常（${String((e as Error).message ?? e).slice(0, 80)}），${wait / 1000} 秒后第 ${n + 1} 次重试`);
        this.touch(taskId);
        await sleep(wait, signal);
      }
    }
  }

  /** 等待任务结束（completed / failed / cancelled） */
  waitFor(id: string, timeoutMs?: number): Promise<Task> {
    const current = this.store.getTask(id);
    if (!current) return Promise.reject(new Error(`unknown task: ${id}`));
    if (TERMINAL.has(current.status)) return Promise.resolve(current);
    return new Promise((resolve) => {
      const done = (t: Task) => {
        clearTimeout(timer);
        resolve(t);
      };
      const timer = timeoutMs
        ? setTimeout(() => {
            this.events.off(`done:${id}`, done);
            resolve(this.store.getTask(id)!);
          }, timeoutMs)
        : undefined;
      this.events.once(`done:${id}`, done);
    });
  }

  /** 取消任务，连带取消其所有未结束的子任务 */
  cancel(id: string): Task | undefined {
    const task = this.store.getTask(id);
    if (!task) return undefined;
    for (const child of this.store.listTasks({ parentId: id, limit: 1000, lean: true })) {
      if (!TERMINAL.has(child.status)) this.cancel(child.id);
    }
    if (!TERMINAL.has(task.status)) {
      this.controllers.get(id)?.abort();
      this.finish(id, { status: "cancelled", error: "cancelled" });
    }
    return this.store.getTask(id);
  }

  /** 向总线发布消息，并为订阅该主题的智能体创建任务 */
  publish(topic: string, content: string, from: { sender: string; task?: Task; hops?: number }): BusMessage {
    const hops = from.hops ?? 0;
    const msg = this.store.publish({ topic, sender: from.sender, content, taskId: from.task?.id ?? null, hops });
    this.events.emit("event", { type: "bus", message: msg } satisfies HubEvent);

    if (hops >= this.opts.maxHops) return msg; // 防止订阅环路无限触发
    for (const agent of this.store.listAgents()) {
      if (!agent.subscribe.includes(topic) || agent.name === from.sender) continue;
      this.submit(
        agent.name,
        `总线主题「${topic}」收到一条来自 ${from.sender} 的新消息（#${msg.id}）：\n\n${content}\n\n` +
          `请按你的职责处理。如需回应，可用 publish 工具发布到相应主题。`,
        { source: "bus", hops: hops + 1, priority: from.task?.priority ?? 0 },
      );
    }
    return msg;
  }

  // ======================= 执行循环 =======================

  /** 同一批提交的任务按优先级启动，避免先提交的低优先级任务抢先占满槽位 */
  // A terminal DB row is not proof that the CLI has restored the worktree files.
  private executing = new Map<string,Promise<void>>();
  async drainExecution(id:string) {
    const fence=this.cli?.writerFence?.(id);
    if(!fence) throw new Error('没有可确认的 CLI 写进程，未切换');
    const c=this.controllers.get(id), done=this.executing.get(id);
    if(!done || !c || c.signal.aborted || !this.slotHandles.get(id)?.held()) throw new Error('原执行未持有 CLI 槽位，未切换');
    c.abort(); await done;
    // Do not admit another writer while old CLI descendants still own the directory.
    while(!fence()) await delay(300);
  }
  private ready: Task[] = [];
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private enqueueReady(task: Task) {
    this.ready.push(task);
    if (this.readyTimer) return;
    this.readyTimer = setTimeout(() => {
      this.readyTimer = null;
      const batch = this.ready.sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority));
      this.ready = [];
      for (const t of batch) {
        const done=this.execute(t.id).finally(()=>this.executing.delete(t.id));
        this.executing.set(t.id,done);
      }
    }, 0);
  }

  private async execute(id: string) {
    const task = this.store.getTask(id);
    if (!task || task.status !== "pending") return;
    const stage = modelStage(task.agent, task.source, task.collaboration?.activity);
    const base = this.store.getAgent(task.agent);
    if (!base) return this.finish(id, { status: "failed", error: `agent ${task.agent} was deleted` });
    const target = (a: Agent) => ({ runtime: a.runtime || "builtin", model: a.runtime && a.runtime !== "builtin" ? a.cliModel || "" : a.model });
    const route: RunRoute = task.route ?? { host: hostname(), configured: target(base), steps: [] };
    const step = (a: Agent, reason: string) => route.steps.push({ at: new Date().toISOString(), ...target(a), reason });
    const staged=this.hooks.stageRoute?.(task);
    if (staged && !staged.models.length) return this.finish(id,{status:'failed',error:staged.reason});
    const first=staged?.models[0];
    const configuredRole=first ? {...base,runtime:first.runtime,cliModel:first.model,allowedModels:staged!.models.slice(1)} : base;
    let policy = staged?.reason ?? '';
    const proposed = staged ? configuredRole : this.hooks.agentFor?.(task, base, (why) => { policy = why; }) ?? base;
    const permitted = [target(configuredRole), ...(configuredRole.allowedModels ?? [])].some(c => c.runtime === target(proposed).runtime && c.model === target(proposed).model);
    const agent = permitted ? proposed : configuredRole;
    if (!permitted) policy = "角色未授权策略模型，保留主模型";

    const controller = new AbortController();
    this.controllers.set(id, controller);
    const viaCli = !!agent.runtime && agent.runtime !== "builtin" && !this.forceBuiltin;
    // 兜底：自己的模型最近用不了（额度、并发、鉴权）时，直接换成兜底链里能用的，不再先失败一次
    const tried = new Set<string>();
    let eff: Agent = agent;
    const adopt = viaCli ? this.cli?.adoptInfo?.(id) ?? null : null;
    if (!adopt && this.memoryGate) {
      try { await this.awaitMemory(id, controller.signal); }
      catch { this.controllers.delete(id); return; }
    }
    if (adopt) {
      eff = { ...agent, runtime: adopt.runtime, cliModel: adopt.model };
      step(eff, "重启交接：接回原 CLI 进程，沿用它的模型");
    } else {
      step(agent, policy || (agent === base ? "角色默认配置" : "工作项路由"));
      if (this.forceBuiltin && agent.runtime !== "builtin") step({ ...agent, runtime: "builtin" }, "演示模式：由内置模拟器执行");
    }
    if (!adopt && viaCli) {
      const scanBatch = base.name === 'backlog-scanner' && !!task.boardScope && 'column' in task.boardScope;
      const routed = this.routeCli(agent, new Set(), configuredRole, scanBatch || staged?.preferFree);
      // 自己的模型本机不可用、兜底里也没有能用的：直接说清楚，不去撞一个注定失败的运行
      if (!routed) {
        this.store.updateTask(id, { route });
        return this.finish(id, { status: "failed", error: `${agent.name} 配置的模型 ${agent.runtime} · ${agent.cliModel} 在本机不可用或正处于避让期，角色没有其他可用的授权模型。请检查主模型或配置角色许可模型` });
      }
      eff = routed ?? agent;
      if (eff.runtime !== agent.runtime || eff.cliModel !== agent.cliModel) {
        step(eff, this.isDown(agent.runtime, agent.cliModel) ? "启动兜底：原模型仍在避让期" : this.cli?.available?.(agent.runtime, agent.cliModel) === false ? "启动兜底：本机没有可用的原模型" : staged?.preferFree ? "本阶段主模型繁忙，使用已授权的空闲模型" : scanBatch ? "扫描主模型繁忙，改用已授权的空闲备用模型" : "排队溢出：改用有空位的兜底模型");
      }
    }
    this.store.updateTask(id, { route });
    // CLI 底座：先排队拿进程槽位，排队期间保持 pending（哨兵不会把它当成卡住）
    const slotWait = (reason: string | null) => { if (reason) this.resourceWait.set(id, reason); else this.resourceWait.delete(id); this.slotsChanged(); };
    let releaseCli: (() => void) | null = null;
    if (viaCli && this.cli?.acquire) {
      this.emitTask(this.store.updateTask(id, { runtime: eff.runtime, model: eff.cliModel }));
      try {
        for (;;) {
          releaseCli = await this.cli.acquire(eff.runtime, adopt ? 1 : task.priority, controller.signal, eff.cliModel, slotWait, stage);
          if (adopt || !this.memoryGate?.()) break;
          releaseCli(); releaseCli = null;
          await this.awaitMemory(id, controller.signal);
        }
      }
      catch { this.controllers.delete(id); return; } // 排队时被取消，cancel() 已写入状态
      if (controller.signal.aborted || this.store.getTask(id)?.status !== "pending") { releaseCli(); this.controllers.delete(id); return; }
      // 阻塞等待其它任务时可以让出槽位（见 waiting()）
      const cli = this.cli;
      this.slotHandles.set(id, {
        held: () => releaseCli !== null,
        release: () => { const r = releaseCli; releaseCli = null; r?.(); },
        // 拿回槽位用最高优先级：手上的活做了一半，应先于新任务收尾
        reacquire: async () => { if (!releaseCli) releaseCli = await cli.acquire!(eff.runtime, 1, controller.signal, eff.cliModel, slotWait, stage); },
      });
    }
    this.emitTask(this.store.updateTask(id, { status: "running", runtime: viaCli ? eff.runtime : "builtin", model: viaCli ? eff.cliModel ?? "" : agent.model }));

    const system = this.systemFor(agent) + (this.hooks.systemExtra?.(task, agent) ?? "");
    let inputTokens = 0;
    let outputTokens = 0;
    let cost = 0;

    if (viaCli) {
      try {
        if (!this.cli) throw new Error(`运行底座 ${agent.runtime} 不可用`);
        // 对话记录边跑边存（最多每 2 秒一次）：CLI 运行动辄几十分钟，不能等结束才让人看到它在做什么
        let lastSave = 0;
        let pending: BetaMessageParam[] | null = null;
        let timer: NodeJS.Timeout | null = null;
        const flush = () => {
          timer = null;
          if (!pending || controller.signal.aborted) return;
          this.store.saveMessages(id, pending);
          pending = null;
          lastSave = Date.now();
          const t = this.store.getTask(id);
          if (t) this.emitTask(t);
        };
        const progress = (transcript: BetaMessageParam[]) => {
          pending = transcript.slice();
          if (timer) return;
          timer = setTimeout(flush, Math.max(0, 2000 - (Date.now() - lastSave)));
        };
        let out: Awaited<ReturnType<CliExecutor["run"]>>;
        const failures: string[] = [];
        /** 这次运行已经因为网络抖动就地重试了几次 */
        let netRetry = 0;
        // 用量边跑边写进任务：失败、取消、换模型前花掉的都算上（base = 之前几次尝试的合计）。
        // 接回来的运行：上一个进程已经记过的那部分要带上，否则这次只写增量会把之前的花销抹掉
        const prev = adopt ? this.store.getTask(id) : null;
        const base = { cost: prev?.cost ?? 0, inputTokens: prev?.inputTokens ?? 0, outputTokens: prev?.outputTokens ?? 0 };
        let last = { ...base };
        const usage = (u: { cost: number; inputTokens: number; outputTokens: number }) => {
          last = u;
          // 被取消的任务也照记：已经花掉的钱不会因为取消而退回
          if (!this.store.getTask(id)) return;
          this.store.updateTask(id, { cost: base.cost + u.cost, inputTokens: base.inputTokens + u.inputTokens, outputTokens: base.outputTokens + u.outputTokens });
        };
        const cliRunner = this.cli;
        const beforeSpawn = async () => {
          if (this.memoryGate?.()) {
            releaseCli?.(); releaseCli = null;
            do {
              await this.awaitMemory(id, controller.signal);
              releaseCli = await cliRunner.acquire?.(eff.runtime, 1, controller.signal, eff.cliModel, slotWait, stage) ?? null;
              if (!this.memoryGate()) break;
              releaseCli?.(); releaseCli = null;
            } while (true);
          }
        };
        let firstLaunch = true;
        for (;;) {
          if (!(firstLaunch && adopt)) await beforeSpawn();
          firstLaunch = false;
          tried.add(`${eff.runtime}|${eff.cliModel}`);
          try {
            last = { cost: 0, inputTokens: 0, outputTokens: 0 };
            out = await this.cli.run(task, eff, { system, signal: controller.signal, heartbeat: () => this.touch(id), progress, fresh: eff.runtime !== agent.runtime, usage }).finally(() => { if (timer) clearTimeout(timer); });
            break;
          } catch (err) {
            base.cost += last.cost; base.inputTokens += last.inputTokens; base.outputTokens += last.outputTokens;
            const msg = describeError(err);
            if (controller.signal.aborted || !providerDown(msg)) throw err;
            // 网络抖动：先就地重试同一个模型（5s、10s、20s），别急着换模型、更别把它判成不可用
            if (retryInPlace(msg) && netRetry < CLI_RETRY_MS.length) {
              const wait = CLI_RETRY_MS[netRetry++];
              this.hooks.retrying?.(this.store.getTask(id)!, `${eff.runtime}${eff.cliModel ? ` ${eff.cliModel}` : ""}`, netRetry, msg, wait);
              try { await sleep(wait, controller.signal); } catch { return; }
              if (controller.signal.aborted) return;
              continue;
            }
            this.markDown(`${eff.runtime}|${eff.cliModel}`, msg);
            failures.push(`${eff.runtime}${eff.cliModel ? ` · ${eff.cliModel}` : "（默认模型）"}：${downKind(msg)}（${msg.slice(0, 120)}）`);
            const next = this.routeCli(agent, tried, configuredRole);
            if (!next) throw new Error(`${agent.name} 没有可用的模型，依次试过：\n${failures.map((f) => `- ${f}`).join("\n")}\n这些模型已记为不可用，其他智能体兜底时也会避开；配好后可在「设置 → 兜底换模型」里手动恢复。`);
            // 换模型：放掉原来的槽位，按新底座 / 厂商重新排队
            releaseCli?.(); releaseCli = null;
            const from = `${eff.runtime}${eff.cliModel ? ` ${eff.cliModel}` : ""}`;
            eff = next;
            step(eff, `运行中兜底：${downKind(msg)}`);
            this.store.updateTask(id, { runtime: eff.runtime, model: eff.cliModel ?? "", route });
            this.hooks.fallback?.(this.store.getTask(id)!, from, `${eff.runtime}${eff.cliModel ? ` ${eff.cliModel}` : ""}`, msg);
            netRetry = 0;
            releaseCli = await this.cli.acquire?.(eff.runtime, 1, controller.signal, eff.cliModel, slotWait, stage) ?? null;
            if (controller.signal.aborted) return;
          }
        }
        if (controller.signal.aborted) return;
        // 第一轮跑完：用量并进 base（续催还用同一个 usage 回调边跑边记，不能让它重复记账）
        base.cost += out.cost ?? 0; base.inputTokens += out.inputTokens ?? 0; base.outputTokens += out.outputTokens ?? 0;
        // 命令行底座跑完一次就退出：生命周期还没走完（常见是写完计划就收工）时，在同一个会话里接着催，
        // 不必结束运行、等哨兵重新排队装上下文。兜底换了底座的运行用这张单在那个底座上的会话，同样可以续催
        let turns = 1;
        let transcript = out.transcript ?? null;
        while (!controller.signal.aborted) {
          const more = await this.hooks.continuation?.(this.store.getTask(id)!, out.result ?? "");
          if (!more) break;
          const sofar = transcript;
          last = { cost: 0, inputTokens: 0, outputTokens: 0 };
          let next: typeof out;
          try {
            await beforeSpawn();
            next = await this.cli.run({ ...task, input: more }, eff, { system, signal: controller.signal, heartbeat: () => this.touch(id), progress: (t) => progress([...(sofar ?? []), ...t]), usage }).finally(() => { if (timer) clearTimeout(timer); });
          } catch (err) {
            if (controller.signal.aborted) return;
            // 续跑失败就按原来的结果收尾，交给哨兵；这一轮已经花掉的照记
            base.cost += last.cost; base.inputTokens += last.inputTokens; base.outputTokens += last.outputTokens;
            break;
          }
          out = next;
          turns++;
          transcript = [...(sofar ?? []), ...(next.transcript ?? [{ role: "user", content: more }])];
          base.cost += next.cost ?? 0; base.inputTokens += next.inputTokens ?? 0; base.outputTokens += next.outputTokens ?? 0;
        }
        if (controller.signal.aborted) return;
        if (transcript) this.store.saveMessages(id, transcript);
        this.store.updateTask(id, { inputTokens: base.inputTokens, outputTokens: base.outputTokens, cost: base.cost, turns });
        return this.finish(id, { status: "completed", result: out.result });
      } catch (err) {
        if (controller.signal.aborted || this.shuttingDown) return;
        return this.finish(id, { status: "failed", error: describeError(err) });
      } finally {
        releaseCli?.();
        this.slotHandles.delete(id);
        this.controllers.delete(id);
      }
    }

    try {
      const external = await buildExternalTools(agent, this.store, this.mcp);
      const tools = [...this.toolsFor(agent, task), ...external.defs];
      const input = external.warnings.length
        ? `${task.input}\n\n[系统提示] 以下配置的工具当前不可用：\n- ${external.warnings.join("\n- ")}`
        : task.input;
      // 被中断的运行续跑：把之前的对话装回去接着跑，不从头再来
      const prior = this.resumeMessagesFor?.(task) ?? null;
      const messages: BetaMessageParam[] = prior ?? [{ role: "user", content: input }];
      this.store.saveMessages(id, messages);
      recordReceipt(
        this.store,
        builtinReceipt({
          taskId: id, agent: agent.name, model: agent.model, system, input,
          tools: tools.map((t) => ("name" in t ? String(t.name) : String((t as { type?: string }).type ?? "?"))),
          skills: agent.skills ?? [], knowledge: (input.match(/^- \[/gm) ?? []).length,
        }),
      );

      for (let turn = 1; turn <= agent.maxTurns; turn++) {
        if (controller.signal.aborted) return;

        // 排队等模型槽位、以及长时间的模型调用期间每 30 秒更新心跳，避免被哨兵误判为卡住
        // 心跳只是给哨兵看的，不该让进程因为它退不出（unref）
        const beat = setInterval(() => this.touch(id), 30_000);
        beat.unref?.();
        // 网络抖动（连接超时、5xx、限流、过载）就地重试，不让整次运行失败——对话进度都在内存里，失败就白跑了
        const params: Record<string, unknown> = {
          model: agent.model,
          max_tokens: 16000,
          system,
          messages,
          ...(tools.length ? { tools } : {}),
          output_config: { effort: agent.effort },
          cache_control: { type: "ephemeral" },
        };
        const response = await this.builtinRequest(agent.model, () => this.createWithRetry(id, () => this.createTolerant(params, controller.signal), controller.signal), task.priority, controller.signal, stage, id).finally(() => clearInterval(beat));

        inputTokens +=
          response.usage.input_tokens +
          (response.usage.cache_read_input_tokens ?? 0) +
          (response.usage.cache_creation_input_tokens ?? 0);
        outputTokens += response.usage.output_tokens;
        cost += costOf(agent.model, response.usage);
        messages.push({ role: "assistant", content: response.content });
        this.store.saveMessages(id, messages);
        this.emitTask(this.store.updateTask(id, { turns: turn, inputTokens, outputTokens, cost }));

        switch (response.stop_reason) {
          case "end_turn":
          case "stop_sequence": {
            const more = await this.hooks.continuation?.(this.store.getTask(id)!, finalText(response));
            if (more) {
              messages.push({ role: "user", content: more });
              this.store.saveMessages(id, messages);
              continue;
            }
            return this.finish(id, { status: "completed", result: finalText(response) });
          }
          case "pause_turn":
            continue; // 服务端工具未跑完，原样回传继续
          case "tool_use": {
            const results = await this.runTools(response, agent, this.store.getTask(id)!, external, controller.signal);
            if (controller.signal.aborted) return;
            messages.push({ role: "user", content: results });
            this.store.saveMessages(id, messages);
            continue;
          }
          case "refusal":
            return this.finish(id, {
              status: "failed",
              error: `model refused (${response.stop_details?.category ?? "unknown"})`,
            });
          default:
            return this.finish(id, { status: "failed", error: `stopped: ${response.stop_reason}` });
        }
      }
      this.finish(id, { status: "failed", error: `exceeded maxTurns (${agent.maxTurns})` });
    } catch (err) {
      if (controller.signal.aborted) return; // cancel() 已经写入状态
      this.finish(id, { status: "failed", error: describeError(err) });
    } finally {
      this.controllers.delete(id);
    }
  }

  private finish(id: string, patch: { status: Task["status"]; result?: string; error?: string }) {
    const current = this.store.getTask(id);
    if (!current || TERMINAL.has(current.status)) return;
    const task = this.store.updateTask(id, { status: patch.status, result: patch.result ?? null, error: patch.error ?? null });
    this.emitTask(task);
    this.events.emit(`done:${id}`, task);
  }

  private emitTask(task: Task) {
    this.events.emit("event", { type: "task", task } satisfies HubEvent);
  }

  // ======================= 工具 =======================

  private canCall(agent: Agent, target: string): boolean {
    if (agent.delegation === "any") return true;
    if (agent.delegation === "none") return false;
    return agent.delegation.includes(target);
  }

  private toolsFor(agent: Agent, task?: Task): BetaToolUnion[] {
    const tools: BetaToolUnion[] = [];
    if (agent.delegation !== "none") {
      tools.push(
        {
          name: "list_agents",
          description: "列出你可以调用的其他智能体及其职责说明。",
          input_schema: { type: "object", properties: {}, additionalProperties: false },
        },
        {
          name: "call_agent",
          description:
            "把一个子任务交给另一个智能体执行，并等待它返回结果。对方看不到你的上下文，task 里要写清楚背景、要求和期望的输出格式。" +
            "多个互不依赖的子任务请在同一轮里并行发起多次调用。",
          input_schema: {
            type: "object",
            properties: {
              agent: { type: "string", description: "目标智能体名称" },
              task: { type: "string", description: "完整、自包含的任务描述" },
            },
            required: ["agent", "task"],
            additionalProperties: false,
          },
          strict: true,
        },
      );
    }
    tools.push(
      {
        name: "publish",
        description: "向共享消息总线的某个主题发布消息。订阅该主题的智能体会被自动唤醒处理。",
        input_schema: {
          type: "object",
          properties: { topic: { type: "string" }, content: { type: "string" } },
          required: ["topic", "content"],
          additionalProperties: false,
        },
        strict: true,
      },
      {
        name: "read_topic",
        description: "读取消息总线上某个主题最近的消息（黑板）。",
        input_schema: {
          type: "object",
          properties: { topic: { type: "string" }, limit: { type: "integer", description: "默认 20" } },
          required: ["topic"],
          additionalProperties: false,
        },
      },
    );
    for (const { def, when } of this.extraTools.values()) if (!when || (task && when(task, agent))) tools.push(def);
    if (agent.serverTools.includes("web_search")) tools.push({ type: "web_search_20260209", name: "web_search", max_uses: 5 });
    if (agent.serverTools.includes("web_fetch")) tools.push({ type: "web_fetch_20260209", name: "web_fetch", max_uses: 5 });
    return task && this.hooks.readOnlyStage?.(task) ? tools.filter(t=>'name' in t && READ_STAGE_TOOLS.has(t.name)) : tools;
  }

  private systemFor(agent: Agent): string {
    const parts = [agent.system.trim()];
    parts.push(
      `\n\n---\n你是多智能体协作服务中的智能体「${agent.name}」。` +
        (agent.delegation !== "none"
          ? "你可以用 call_agent 把子任务交给其他智能体，先用 list_agents 了解有哪些智能体。"
          : "") +
        "你可以通过 publish / read_topic 使用共享消息总线。" +
        "完成任务后，直接给出最终结果作为回复。",
    );
    return parts.join("").trim();
  }

  /** 并行执行一轮里的所有工具调用，结果放在同一条 user 消息里返回 */
  private async runTools(
    response: BetaMessage,
    agent: Agent,
    task: Task,
    external: ExternalTools,
    signal: AbortSignal,
  ): Promise<BetaToolResultBlockParam[]> {
    const calls = response.content.filter((b) => b.type === "tool_use");
    return Promise.all(
      calls.map(async (call): Promise<BetaToolResultBlockParam> => {
        try {
          // 有的网关渠道会把工具名首字母改成大写（get_issue → Get_issue），按原名找不到就当「未知工具」：
          // 负责人因此一个工单都读不了（12-01）。精确匹配不到时按不区分大小写再找一次
          const known = [...this.extraTools.keys(), ...external.handlers.keys(), "list_agents", "call_agent", "publish", "read_topic"];
          if (!known.includes(call.name)) { const hit = known.find((k) => k.toLowerCase() === call.name.toLowerCase()); if (hit) call = { ...call, name: hit }; }
          if (this.hooks.readOnlyStage?.(task) && !READ_STAGE_TOOLS.has(call.name)) throw new Error('本阶段只读');
          const extra = this.extraTools.get(call.name);
          const handler = (extra && (!extra.when || extra.when(task, agent)) ? extra.run : undefined) ?? external.handlers.get(call.name);
          const out: ToolOutput = handler
            ? await handler(call.input, { task, agent, signal })
            : { content: await this.runTool(call.name, call.input, agent, task) };
          return {
            type: "tool_result",
            tool_use_id: call.id,
            content: out.content,
            ...(out.isError ? { is_error: true } : {}),
          };
        } catch (err) {
          return { type: "tool_result", tool_use_id: call.id, content: describeError(err), is_error: true };
        }
      }),
    );
  }

  private async runTool(name: string, rawInput: unknown, agent: Agent, task: Task): Promise<string> {
    switch (name) {
      case "list_agents": {
        const list = this.store
          .listAgents()
          .filter((a) => this.canCall(agent, a.name))
          .map((a) => ({ name: a.name, description: a.description, self: a.name === agent.name }));
        return JSON.stringify(list, null, 2);
      }
      case "call_agent": {
        const input = parse(CallAgentInput, rawInput);
        if (!this.canCall(agent, input.agent)) throw new ToolError(`你没有权限调用智能体 ${input.agent}`);
        if (!this.store.getAgent(input.agent)) throw new ToolError(`智能体 ${input.agent} 不存在，先用 list_agents 查看`);
        if (task.depth + 1 > this.opts.maxDepth)
          throw new ToolError(`委派深度已达上限 ${this.opts.maxDepth}，请自己完成这部分工作`);
        const child = this.submit(input.agent, input.task, { parent: task, source: "delegate", hops: task.hops });
        const done = await this.waiting(task.id, () => this.waitFor(child.id));
        if (done.status !== "completed") throw new ToolError(`${input.agent} 执行失败（${done.status}）：${done.error}`);
        return done.result ?? "";
      }
      case "publish": {
        const input = parse(PublishInput, rawInput);
        const msg = this.publish(input.topic, input.content, { sender: agent.name, task, hops: task.hops });
        return `已发布到 ${input.topic}（#${msg.id}）`;
      }
      case "read_topic": {
        const input = parse(ReadTopicInput, rawInput);
        const msgs = this.store.readTopic(input.topic, { limit: input.limit ?? 20 });
        if (!msgs.length) return `主题 ${input.topic} 暂无消息`;
        return msgs.map((m) => `#${m.id} [${m.createdAt}] ${m.sender}: ${m.content}`).join("\n\n");
      }
      default:
        throw new ToolError(`未知工具 ${name}`);
    }
  }
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) throw new ToolError(`参数不合法：${r.error.message}`);
  return r.data;
}

function finalText(msg: BetaMessage): string {
  return msg.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function describeError(err: unknown): string {
  if (err instanceof Anthropic.APIError) return `Claude API error ${err.status ?? ""}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}
