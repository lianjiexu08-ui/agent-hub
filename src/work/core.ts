/**
 * 工作项服务：项目（工作空间）、工作项、评论、生命周期、项目负责人、安全护栏、预算、项目知识。
 *
 * 单会话流程（见 docs/single-session-design.md）：一张单由一个智能体在一个会话里做完。
 * - 需求理解、计划、执行、测试、自查都在会话里完成（步骤写在技能 single-session-delivery 里），需要拍板时 ask_lead
 * - 做完调用一次 report_phase(do)：Hub 提交代码并跑项目的验证命令（没配命令时用测试智能体验收），结果作为返回值
 * - 检查不通过交回同一个会话修；连续 3 次不过开新一轮，最多 3 轮
 * - 交付时合并前做一次独立评审，要求修改就交回去；涉及界面的单合并后再做页面验收
 * 人只在红线（受保护路径、测试 / CI 没过）和最终验收时参与，其余由 AI（含项目负责人）完成。
 */
import type { Store } from "../db.ts";
import type { Runtime } from "../runtime.ts";
import type { Agent, HubEvent, Task } from "../types.ts";
import { planFacts, planKey, planSummary, readPlan, stageRouting } from './staged-delivery.ts';
import { assessRequirement } from "../quality.ts";
import { priorityRank } from "../priority.ts";
import { pickDevRole } from "../roles.ts";
import { type Goal } from "../goals.ts";
import { type CheckResult, type PlanCriterion, type PlanScope } from "../breakdown.ts";
import { type Wait } from "../handoff.ts";
import { presentHumanBlock } from './attention.ts';
import type { HandoffRow } from "../db.ts";
import type { Notifier } from "../notify.ts";
import { type Settings } from "../settings.ts";
import { type GitHub } from "../github.ts";
import { type Linear, type LinearState } from "../linear.ts";
import type { Workspace } from "../workspace.ts";
import { backoffMs, isTransientError, quotaReset, balanceExhausted } from "../transient.ts";
import { existsSync } from "node:fs";
import { machineMemory, memoryState } from "../host-health.ts";
import { type Onboard } from "../onboard.ts";
import { randomUUID } from "node:crypto";
export * from "./model.ts";
import { ME, PHASE_LABEL, PRIORITY_LABEL, STATUS_LABEL, TERMINAL, WorkError, deliveryOf, externalFollowUpReason, requestsRemoteDelivery, flowOf, modelLabel, localDeliveryRule, now, resumePoint, reworkTotal } from "./model.ts";
import type      { Comment, Hold, Issue, LearnEvent, Phase, Project, QAPort, ReviewEvidence} from "./model.ts";

/**
 * Work 的核心：基础读写、交接记录、项目、工作项、执行与生命周期、交付。
 * 其余按领域拆在 src/work/ 下的子类里，一层继承一层，最外层的 Work 在 src/work.ts（对外接口不变）。
 * 成员用 protected 而不是 private：子类在别的文件里，private 跨不过去。
 */
export interface CostRow { key: string | null; projectId: string | null; agent: string; cost: number; startedAt: string; model: string | null; status: string; sub: boolean }
export interface IssueInput { projectId: string; title: string; description?: string; status?: string; priority?: number; assignee?: string | null; labels?: string[]; parent?: string | null; github?: boolean; linear?: boolean; hotfix?: boolean; dependsOn?: (string | number)[]; scope?: PlanScope; checks?: PlanCriterion[]; size?: number; goal?: { id: string; index: number } }
export abstract class WorkCore {
  // —— 由上层子类实现、core 里要调用的方法（见 src/work.ts 的继承链） ——
  /** input.ts */
  protected abstract liveOf(i: Issue, runs: Task[], deps: { key: string; met: boolean }[]): { text: string; tone: "run" | "wait" | "need" | "fail"; title?: string } | null;
  protected abstract liveDetail(i: Issue, runs: Task[]): { taskId?: string; who: string; action: string; since: string; step?: string } | null;
  protected abstract newRoundInput(i: Issue): string;
  protected abstract continueInput(i: Issue): string;
  protected abstract rtOf(agent: string, i?: Issue): string;
  protected abstract newNotes(task: Task): string;
  /** sentinel.ts */
  protected abstract boostTarget(agent: string | null | undefined): { runtime: string; model: string } | null;
  protected abstract agentFor(task: Task, agent: Agent, explain?: (reason: string) => void): Agent | null;
  abstract canBoost(i: Issue): boolean;
  /** sentinel.ts：把这张单后续的运行换成升级模型（已经升级过或没有可升级目标时返回 false） */
  protected abstract boost(i: Issue, reason: string): boolean;
  protected abstract maybeBoost(i: Issue): void;
  protected abstract testFailures(i: Issue): { cycle: number; run: string; report: string }[];
  /** linear-sync.ts */
  protected abstract canPushLinear(p?: Project): boolean;
  protected abstract linearAutoAllows(i: Issue): boolean;
  protected abstract linearAllowsContinuation(i: Issue): boolean;
  protected abstract linearAutoOut(i: Issue): boolean;
  abstract linearAutoPass(id: string): Promise<number>;
  protected abstract pushLinearNew(i: Issue): Promise<string | null>;
  protected abstract pushLinearState(i: Issue): Promise<string | null>;
  /** goals.ts */
  protected abstract goalPaused(i: Issue): boolean;
  protected abstract rateDifficulty(i: Issue): Promise<void>;
  /** onboard.ts */
  abstract onboardOf(projectId: string): Onboard | null;
  abstract inspectRepo(projectId: string): Promise<Onboard>;
  /** recycle.ts */
  protected abstract recycle(i: Issue | undefined, why: string): void;
  /** handoff.ts */
  protected abstract track(issueId: number, periodic?: boolean): { h: HandoffRow; w: Wait } | null;
  protected abstract leadJudgeUnverified(i: Issue, runId: string, note: string, stage: "合并前检查" | "合并后页面验收"): Promise<{ pick: "放行" | "退回"; reason: string; byDefault: boolean }>;
  protected abstract linkFollowUps(srcId: number, runId: string, list: { title: string; dependsOn: string; note: string }[]): void;
  abstract askLead(i: Issue, question: string, asker: string, runId?: string | null): Promise<string>;
  /** sentinel.ts（reconcile 在构造时调用：只用 core 的成员，子类字段此时还没初始化） */
  protected abstract reconcile(): void;
  protected abstract recoverFinishedReviews(items:Issue[]):Promise<void>[];
  abstract budgetBlockedFor(i: Issue): string | null;
  abstract retryFailed(ref: string): Promise<boolean>;
  /** tools.ts（构造时调用） */
  protected abstract registerTools(): void;
  /** checks.ts */
  protected abstract reportPhase(task: Task, input: { phase: Phase; result: "pass" | "fail" | "blocked"; note: string }, signal: AbortSignal): Promise<string>;
  protected abstract afterDo(i: Issue, task: Task): Promise<string | null | { conflict: string[] }>;
  /** deliver.ts */
  protected abstract afterDeliver(i: Issue): Promise<void>;
  protected abstract missingPr(i: Issue): Promise<boolean>;
  protected abstract closeNoCode(i: Issue, diff: { ahead: number; base: string; status: string }, head: string): Promise<void>;
  protected abstract fixMergeConflict(i: Issue, by: string): Promise<boolean>;
  protected abstract fixCiFailure(i: Issue, by: string): Promise<boolean>;
  protected abstract merge(i: Issue, by: string): Promise<void>;
  protected abstract postTestReport(issueId: number, runs: { id: string; label: string }[]): Promise<void>;
  /** actions.ts */
  abstract postMergeQa(id: number): void;
  /** input.ts */
  protected abstract buildInput(i: Issue, resume?: boolean): string;
  protected abstract builtinHasHistory(taskId?: string | null): boolean;
  protected abstract continuation(task: Task, finalText?: string): Promise<string | null>;
  protected abstract systemExtra(task: Task, agent: { skills?: string[] }): string;
  protected store: Store;
  protected runtime: Runtime;
  protected notify: Notifier;
  protected settings: Settings;
  protected github: GitHub;
  protected linear: Linear;
  protected workspace: Workspace;
  /** Linear 工作流状态缓存（按团队，5 分钟） */
  protected linearStates = new Map<string, { at: number; states: LinearState[] }>();
  qa: QAPort | null = null;
  readonly simulate: boolean;
  /** 等待人确认需求的挂起调用 */
  /** 正在准入、同步或准备 worktree 的工作项。领取后才允许越过第一个 await。 */
  protected preparing = new Set<number>();
  /** 续跑提醒次数（按任务） */
  protected nudges = new Map<string, number>();
  /** 同一运行正在执行的 report_phase：桥重试 / 重复事件共享同一个 Promise，不能并行提交和排队。 */
  protected phaseReports = new Map<string, Promise<string>>();

  constructor(store: Store, runtime: Runtime, deps: { notify: Notifier; settings: Settings; github: GitHub; linear: Linear; workspace: Workspace; simulate: boolean }) {
    this.store = store;
    this.runtime = runtime;
    this.notify = this.gateNotify(deps.notify);
    this.settings = deps.settings;
    this.github = deps.github;
    this.linear = deps.linear;
    this.workspace = deps.workspace;
    this.simulate = deps.simulate;
    this.memAvailable = deps.simulate ? () => null : () => machineMemory().availableMb;
    runtime.events.on("event", (e: HubEvent) => {
      if(e.type==='task' && e.task.source==='api' && e.task.collaboration?.activity==='独立评审' && TERMINAL.has(e.task.status)) {
        const id=e.task.collaboration.issueId;
        // A reattached CLI has no old waitFor() callback. Wake just this card,
        // after any live consumer has had its turn; the periodic patrol is the fallback.
        setImmediate(()=>{const i=this.getIssue(id);if(i) this.recoverFinishedReviews([i]);});
      }
      if (e.type === "task" && e.task.issueId != null && e.task.parentId === null && TERMINAL.has(e.task.status)) {
        // 收尾（交付评论、负责人审核、等 CI、合并）是异步的：计数，空闲重启要等它处理完
        this.finishing++;
        void this.onRunFinished(e.task).finally(() => { this.finishing--; });
      }
    });
    runtime.setHooks({
      continuation: (task, text) => this.continuation(task, text),
      systemExtra: (task, agent) => this.systemExtra(task, agent),
      modelDown: (key, reason, until) => {
        // 鉴权失败、余额不足这类不会自己恢复，要人去处理：主动通知
        if (!/\b(401|403)\b|unauthori[sz]ed|authentication|身份验证|invalid.{0,20}api.?key|api.?key.{0,20}invalid|not logged in|login|credit balance|余额/i.test(reason) || /concurren(?:t|cy)/i.test(reason)) return;
        const [rt, model] = key.split("|");
        this.notify.push("budget", `模型 ${model || rt} 无法使用，需要你处理`, `${rt}${model ? ` ${model}` : ""} 报错：${reason.slice(0, 200)}。看起来是密钥失效、未登录或余额不足，请重新配置。在 ${new Date(until).toLocaleTimeString()} 之前，用到它的智能体会自动改用兜底链里的其他模型。`, null);
      },
      modelRestored: (key) => {
        const [rt, model] = key.split("|");
        this.balanceOkAt = Date.now();
        this.notify.push("budget", `模型 ${model || rt} 额度已恢复`, `Hub 探到 ${rt}${model ? ` ${model}` : ""} 可以用了，之前因余额不足停下的工作项会接着跑。`, null);
      },
      retrying: (task, model, n, reason, waitMs) => {
        const root = task.parentId ? this.store.getTask(task.rootId) ?? task : task;
        const i = root.issueId != null ? this.getIssue(root.issueId) : null;
        if (i) this.addComment(i.id, "system", "system", `↻ ${model} 网络不通（${reason.slice(0, 120)}），${Math.round(waitMs / 1000)} 秒后用同一个模型重试（第 ${n} 次）`, root.id);
      },
      readOnlyStage: task => {
        if (task.agent==='planner' && task.source==='issue' && task.issueId!=null) return !!this.getIssue(task.issueId)?.staged;
        return task.agent==='code-reviewer' && task.collaboration?.activity==='独立评审' && !!this.getIssue(task.collaboration.issueId)?.staged;
      },
      stageRoute: task => {
        const id=task.issueId ?? task.collaboration?.issueId;
        if(id==null) return null;
        const i=this.getIssue(id);
        const grant=task.source==='issue' && task.agent==='developer' && !task.parentId && this.store.docGet<{projectId:string;issueId:number;runtime:string;model:string}>('execution_handoffs',task.id);
        if(grant) {
          const current=i && this.proj(i.projectId)?.delivery?.staged?.execution;
          const ok=i?.projectId===grant.projectId && i?.id===grant.issueId && i.assignee==='developer' && current?.model===grant.model && current.runtime===grant.runtime;
          return {models:ok?[{runtime:grant.runtime,model:grant.model}]:[],reason:ok?'人工交接：仅本次执行使用项目执行模型':'项目或执行模型授权已变化'};
        }
        return stageRouting(i,task);
      },
      agentFor: (task, agent, explain) => this.agentFor(task, agent, explain),
      fallback: (task, from, to, reason) => {
        const root = task.parentId ? this.store.getTask(task.rootId) ?? task : task;
        const i = root.issueId != null ? this.getIssue(root.issueId) : null;
        if (i) this.addComment(i.id, "system", "system", `↪ ${task.agent} 的模型 ${from} 暂时用不了（${reason.slice(0, 160)}），这一步自动改用 ${to} 继续`, root.id);
      },
    });
    this.registerTools();
    this.reconcile();
  }

  /** 不属于工作项、但正在用的工作目录（拆单的 PLAN、接入的 ONBOARD）：清扫时跳过。键为「项目 id:目录名」 */
  protected dirsInUse = new Set<string>();
  protected async withDir<T>(projectId: string, key: string, f: () => Promise<T>): Promise<T> {
    const k = `${projectId}:${key}`;
    this.dirsInUse.add(k);
    try { return await f(); } finally { this.dirsInUse.delete(k); }
  }
  // —— 交接记录的基础设施：Hub 自己在做的事、保存后重新判定、读当前交接（判定与恢复在 handoff.ts） ——
  /** Hub 进程内正在为某张单做的事（等 CI、评审、合并…），栈顶是当前这一步 */
  protected hubOps = new Map<number, string[]>();
  protected async op<T>(issueId: number, name: string, fn: () => Promise<T>): Promise<T> {
    const st = this.hubOps.get(issueId) ?? [];
    st.push(name);
    this.hubOps.set(issueId, st);
    this.queueTrack(issueId);
    try { return await fn(); }
    finally {
      st.splice(st.lastIndexOf(name), 1);
      if (!st.length) this.hubOps.delete(issueId);
      this.queueTrack(issueId);
    }
  }
  /**
   * 「需要你处理」类的通知先过交接记录：发通知的那一刻球不在人手里（负责人代为决定、Hub 在收尾、智能体在改），就不发。
   * 原来散在交付、卡住等各处直接发，单子进了待审核或卡住就发，同一张单发十几条，大多是负责人一分钟内就接手的（12-02 未读 100 条）。
   * 真正转成等人时由 track() 统一发一次（见 handoff.ts）。只拦标题里写着「需要你 / 等你」的；完成、上线等告知类照发
   */
  protected gateNotify(n: Notifier): Notifier {
    const push = n.push.bind(n);
    const gated = Object.create(n) as Notifier;
    gated.push = (kind, title, body, key) => {
      if (!key || (kind !== "review" && kind !== "guard") || !/需要你|等你/.test(title)) return push(kind, title, body, key);
      // 发通知的调用方通常刚保存，交接记录在下一轮才重新判定：稍等再看
      setTimeout(() => {
        let id: number | null = null;
        try { id = this.find(key).id; } catch { return; }
        if (this.waitOf(id)?.to === "human") push(kind, title, body, key);
      }, 100).unref?.();
    };
    return gated;
  }
  /** 转成等人时统一发的通知：标题按原因归类 */
  protected notifyHumanWait(issueId: number, code: string, reason: string) {
    const i = this.getIssue(issueId);
    if (!i) return;
    const key = this.key(i);
    const title = code === "accept" ? `${key} 等你最终验收` : code === "merge" ? `${key} 等你验收并合并` : code === "stuck" ? `${key} 卡住了，需要你处理` : code.startsWith("guard-") ? `${key} 被安全护栏拦下，需要你确认` : `${key} 需要你处理`;
    this.notify.push(code.startsWith("guard-") ? "guard" : "review", title, `${i.title}：${reason}`, key);
  }
  protected trackQueue = new Set<number>();
  /** 状态可能变了：这一轮同步代码跑完后重新判定一次（合并同一轮里的多次保存，也避开改到一半的中间状态） */
  protected queueTrack(issueId: number) {
    if (this.trackQueue.has(issueId)) return;
    this.trackQueue.add(issueId);
    setImmediate(() => { this.trackQueue.delete(issueId); try { this.track(issueId); } catch { /* 记录失败不影响主流程 */ } });
  }
  protected waitCache: Map<number, HandoffRow> | null = null;
  /** 当前交接记录（给界面） */
  protected waitOf(issueId: number, root?:Task, review?:{id:string;status:string}, evidence?:ReviewEvidence) {
    this.waitCache ??= new Map(this.store.handoffsOpen().map((h) => [h.issueId, h]));
    const h = this.waitCache.get(issueId);
    if (!h) return null;
    let reason=h.reason;
    if(root && h.code.startsWith('phase-')) {
      const {slot,reason:queue}=this.runtime.taskSlot(root),phase=PHASE_LABEL[h.code.slice(6)] ?? '当前';
      reason=slot==='busy'?`正在做「${phase}」阶段`:slot==='queued'?`「${phase}」阶段，排队等${queue ?? '运行槽位'}`:`「${phase}」阶段，当前未报告占用模型槽位`;
    } else if(h.code==='hub-senior-review' || h.code==='stage-review') {
      if(review && (review.status==='pending' || review.status==='running')) {
        const {slot,reason:queue}=this.runtime.taskSlot({id:review.id,status:review.status});
        reason=slot==='busy'?'独立评审正在核验当前提交':slot==='queued'?`独立评审排队等${queue ?? '运行槽位'}`:'独立评审任务当前未报告占槽';
      } else if(evidence?.reviewTask && !evidence.reviewedSha) {
        const status=this.store.taskStatus(evidence.reviewTask);
        reason=status==='completed'?'原评审已结束，等待核对该版本的结论':status==='failed'||status==='cancelled'?'原评审未完成，等待恢复重评':'正在交接独立评审，尚无评审占槽记录';
      } else if(evidence?.retryAt && Date.parse(evidence.retryAt)<=Date.now()) reason='评审重试期限已到，等待巡检派发（尚未占槽）';
      else if(h.code==='hub-senior-review') reason='正在交接独立评审，尚无评审占槽记录';
    }
    return {nextAction:h.rescue,to:h.to,owner:h.owner,code:h.code,reason,since:h.at,due:h.due};
  }
  // —— 交付用的状态（字段都放在 core：子类字段在基类构造之后才初始化） ——
  /** 正在等 CI 结果的工作项（交付后由 Hub 自动处理，不需要人操作） */
  protected waitingCi = new Set<number>();
  /** 正在做资深评审的工作项（不需要人处理） */
  protected seniorRunning = new Set<number>();
  /** 测试里调小 */
  syncPollMs = 2000;
  /** 仓库有 CI 时，新提交上迟迟没有检查最多等多久 */
  noneWaitMs = 5 * 60_000;
  /** 等人超过期限：让项目负责人看一眼，代为决定。每次交接只问一次 */
  /** 每张单最近找负责人代为决定的时间：同一张单一小时内最多问 3 次，防止「重试 → 又卡住 → 再问」空转 */
  protected leadAsked = new Map<number, number[]>();
  protected autoPassing = new Set<string>();
  /** 跑的过程中又被触发（同步完成、设置又改了）：跑完再补一次，不能丢 */
  protected autoPassAgain = new Set<string>();
  // ======================= 基础读写 =======================
  protected emit(type: string, extra: Record<string, unknown> = {}) {
    // SAFETY: HubEvent's "work" member is { type: "work", kind, ...extra }; the payload is assembled from caller-supplied extra, which TypeScript cannot narrow against the union.
    this.runtime.events.emit("event", { type: "work", kind: type, ...extra } as unknown as HubEvent);
  }
  projectsRaw(): Project[] { return this.store.docList<Project>("projects"); }
  proj(id: string): Project | undefined {
    if (!this.pin) return this.store.docGet<Project>("projects", id);
    if (!this.pin.projs.has(id)) this.pin.projs.set(id, this.store.docGet<Project>("projects", id));
    return this.pin.projs.get(id);
  }
  protected saveProj(p: Project, change: { source?: "explicit" | "initial-binding"; binding?: boolean; flowScan?: boolean; staged?:boolean; executionMode?:boolean; reviewAlternate?:boolean } = {}) {
    // 编号只增不减：很多地方先读出项目、await 一阵再整对象写回，期间别处新建的单已经把计数器往前推了，
    // 直接写回会把它退回去，后面的单拿到重复编号、共用工作树和分支（OPS-503：一个编号上挂了 20 张单）
    const cur = this.store.docGet<Project>("projects", p.id);
    if (cur) {
      p.nextNumber = Math.max(cur.nextNumber, p.nextNumber);
      // 后台巡检、学习或同步可能持有切换来源前的快照。它们不拥有来源与绑定字段。
      if (!change.source || (change.source === "initial-binding" && cur.sync.source && cur.sync.source !== "manual")) {
        p.sync = { ...p.sync, source: cur.sync.source };
      }
      if (!change.binding) p.multica = cur.multica;
      if (!change.flowScan) p.flowScan = cur.flowScan;
      if (!change.staged && (p.delivery?.staged || cur.delivery?.staged)) p.delivery={...deliveryOf(p),staged:cur.delivery?.staged};
      if (!change.reviewAlternate && (p.delivery?.reviewAlternate!==undefined || cur.delivery?.reviewAlternate!==undefined)) p.delivery={...deliveryOf(p),reviewAlternate:cur.delivery?.reviewAlternate};
      if (!change.executionMode && (p.delivery?.executionMode!==undefined || cur.delivery?.executionMode!==undefined)) p.delivery={...deliveryOf(p),executionMode:cur.delivery?.executionMode};
    }
    this.store.docPut("projects", p.id, p);
    if (this.pin) this.pin.projs.delete(p.id);
  }
  /**
   * 一次读取（组装 /api/state、首页数据）期间固定住快照：不受 250ms 的过期时间影响，项目和运行记录也只查一次。
   * 机器忙的时候算几百张单的视图要好几秒，快照中途过期就会把一万多条评论重新解析好几遍（12-02 首页要等 25 秒）。
   * 期间有写入照常失效（save / addComment 会清掉快照）。
   */
  protected pin: { depth: number; projs: Map<string, Project | undefined>; runs: Map<number, Task[]>; brief: Map<number, Task[]>; views: Map<number, unknown>; briefAll?: Map<number, Task[]>; costs?: CostRow[]; cfg?: ReturnType<Settings["get"]> } | null = null;
  /** 只读用的设置：一次读取期间只解析一次（逐张单判断升级 / 小单时，每次都解析设置要几百毫秒） */
  protected cfg() { return this.pin ? (this.pin.cfg ??= this.settings.get()) : this.settings.get(); }
  reading<T>(fn: () => T): T {
    this.pin ??= { depth: 0, projs: new Map(), runs: new Map(), brief: new Map(), views: new Map() };
    this.pin.depth++;
    try { return fn(); } finally { if (--this.pin.depth === 0) this.pin = null; }
  }
  /**
   * 工作项与评论的快照缓存。
   * view() 会为每个工作项查一次 issues / comments，全表扫描的次数随工作项数量平方增长：
   * 300 个工作项 ≈ 9 万次 JSON 解析，事件循环被占满，连 /health 都要几十秒。
   * 这里一次性读出来分组复用，写操作后立刻失效；再加一个很短的 TTL 兜底，
   * 万一有没覆盖到的写入路径，最多陈旧 250ms。
   */
  protected snap: { at: number; issues: Issue[]; comments: Map<number, Comment[]>; kids: Map<number, Issue[]> } | null = null;
  protected snapshot() {
    const t = Date.now();
    // TTL 只是兜底：写入会就地补进快照（见 snapPatchIssue），正常不会走到这里重建
    if (this.snap && (this.pin || t - this.snap.at < 2000)) return this.snap;
    const issues = this.store.docList<Issue>("issues");
    const comments = new Map<number, Comment[]>();
    for (const c of this.store.docList<Comment>("comments")) {
      const arr = comments.get(c.issueId);
      if (arr) arr.push(c); else comments.set(c.issueId, [c]);
    }
    // 子工作项也预先分好组：view() 里每条单都 filter 一遍全表，500 张单就是 25 万次比较
    const kids = new Map<number, Issue[]>();
    for (const i of issues) {
      if (i.parentId === null || i.parentId === undefined || i.status === "canceled" || i.linear?.hidden) continue;
      const arr = kids.get(i.parentId);
      if (arr) arr.push(i); else kids.set(i.parentId, [i]);
    }
    this.snap = { at: t, issues, comments, kids };
    return this.snap;
  }
  /**
   * 写入时只补快照里那一条，不整份丢掉。
   * 以前每次 save / addComment 都清空快照，哨兵一轮巡检里写几十次评论，就要把 500 个工作项 +
   * 两万条评论重新解析几十遍（实测哨兵巡检能把单核吃到 85%）。这里就地更新，快照继续有效。
   */
  protected snapPatchIssue(i: Issue) {
    const s = this.snap; if (!s) return;
    const k = s.issues.findIndex((x) => x.id === i.id);
    const old = k >= 0 ? s.issues[k] : null;
    if (k >= 0) s.issues[k] = i; else s.issues.push(i);
    if (!old || old.parentId !== i.parentId || old.status !== i.status || old.linear?.hidden !== i.linear?.hidden) {
      if (old) this.snapKidsRemove(old);
      this.snapKidsAdd(i);
    }
    s.at = Date.now();
    this.pin?.views.delete(i.id);
  }
  private snapKidsAdd(i: Issue) {
    const s = this.snap; if (!s || i.parentId == null || i.status === "canceled" || i.linear?.hidden) return;
    const arr = s.kids.get(i.parentId) ?? [];
    if (!arr.some((x) => x.id === i.id)) arr.push(i);
    s.kids.set(i.parentId, arr);
  }
  private snapKidsRemove(old: Issue) {
    const s = this.snap; if (!s || old.parentId == null) return;
    const arr = s.kids.get(old.parentId); if (!arr) return;
    const n = arr.findIndex((x) => x.id === old.id);
    if (n >= 0) arr.splice(n, 1);
  }
  protected snapAddComment(c: Comment) {
    const s = this.snap; if (!s) return;
    const arr = s.comments.get(c.issueId);
    if (arr) arr.push(c); else s.comments.set(c.issueId, [c]);
    s.at = Date.now();
  }
  protected invalidateWait() { this.waitCache = null; }
  protected invalidate() { this.snap = null; this.waitCache = null; this.pin?.runs.clear(); this.pin?.brief.clear(); this.pin?.views.clear(); if (this.pin) this.pin.costs = undefined; }
  protected childrenOf(id: number): Issue[] { return this.snapshot().kids.get(id) ?? []; }
  protected issues(): Issue[] { return this.snapshot().issues.filter((i) => !i.linear?.hidden); }
  protected getIssue(id: number): Issue | undefined { return this.store.docGet<Issue>("issues", id); }
  protected save(i: Issue) { i.updatedAt = now(); this.store.docPut("issues", i.id, i); this.snapPatchIssue(i); this.invalidateWait(); this.queueTrack(i.id); }

  /**
   * 工作项编号（给人和智能体看的）：以项目的来源系统为准，不然两边编号对不上——
   * 来源是 Linear 的用 Linear 的编号（如 OPS-380），来源是 GitHub 的用 issue 号。
   * 还没关联上的（刚建、推送失败）用 H 前缀的 Hub 号（如 OPS-H521），免得和来源系统的编号撞上。
   * 工作目录、分支、验收记录、本机隔离（HUB_ISSUE_SLUG）一律用 hubKey，编号变了它们也不变。
   */
  key(i: Issue) {
    const p = this.proj(i.projectId);
    const src = p ? this.sourceOf(p) : "manual";
    if (src === "linear" && p?.linear) return i.linear?.identifier ?? `${p.key}-H${i.number}`;
    if (src === "github" && p?.repo) return i.github ? `${p.key}-${i.github.number}` : `${p.key}-H${i.number}`;
    return this.hubKey(i);
  }
  /** Hub 内部编号：工作目录、分支名、验收记录、本机隔离都按它，建好后不再变 */
  hubKey(i: Issue) { return `${this.proj(i.projectId)?.key ?? "?"}-${i.number}`; }
  /** CLI / QA 需要的窄查询；不要为启动一个进程渲染所有工作项及对话记录。 */
  workspaceIssue(ref:number|string) {
    const i=typeof ref==='number'?this.getIssue(ref):this.findByHubKey(ref);
    return i && !i.linear?.hidden ? {projectId:i.projectId,hubKey:this.hubKey(i)} : null;
  }
  /** 按 Hub 内部编号找（验收记录、工作目录反查用）：不能走 find，find 优先认来源系统的编号 */
  findByHubKey(hubKey: string): Issue | undefined {
    const m = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/.exec(hubKey.trim());
    const p = m && this.projectsRaw().find((x) => x.key.toUpperCase() === m[1].toUpperCase());
    return p ? this.issues().find((x) => x.projectId === p.id && x.number === Number(m![2])) : undefined;
  }
  protected comments(issueId: number): Comment[] { return this.snapshot().comments.get(issueId) ?? []; }
  /**
   * 按编号找工作项：先认现在显示的编号（来源系统的），再认 Hub 内部编号（旧链接、旧对话里的）。
   * own：智能体调工具时它自己负责的那张单。它对话里记着的可能是改编号前的 Hub 号，
   * 正好又等于另一张单的新编号——这时认它自己的单，免得改错单。
   */
  find(ref: string | number, own?: number | null): Issue {
    let i: Issue | undefined;
    if (typeof ref === "number" || /^\d+$/.test(String(ref))) i = this.getIssue(Number(ref));
    else {
      const r = String(ref).trim().toUpperCase();
      // 解绑了来源系统的项目，显示编号退回 Hub 号；旧链接里的 Linear 编号照样要能找到
      const shown = this.issues().find((x) => this.key(x).toUpperCase() === r) ?? this.issues().find((x) => x.linear?.identifier?.toUpperCase() === r);
      const h = /^([A-Za-z][A-Za-z0-9]*)-H?(\d+)$/i.exec(r);
      const legacy = h ? this.findByHubKey(`${h[1]}-${h[2]}`) : undefined;
      i = own != null && legacy?.id === own ? legacy : shown ?? legacy;
    }
    if (!i) throw new WorkError(`工作项 ${ref} 不存在`, 404);
    return i;
  }
  addComment(issueId: number, author: string, kind: Comment["kind"], body: string, runId: string | null = null): Comment {
    const c: Comment = { id: this.store.nextSeq("comment"), issueId, author, kind, body, runId, createdAt: now() };
    this.store.docPut("comments", c.id, c);
    this.snapAddComment(c);
    this.invalidateWait();
    return c;
  }
  protected runsOf(issueId: number): Task[] {
    const hit = this.pin?.runs.get(issueId);
    if (hit) return hit;
    // lean：只要元数据，不拉 input / result（一个运行的任务书就几十 KB，几百张单一遍就是几百 MB）
    const runs = this.store.listTasks({ issueId, rootsOnly: true, limit: 200, lean: true }).reverse();
    this.pin?.runs.set(issueId, runs);
    return runs;
  }
  /**
   * 看板卡片只需要运行的元数据（状态、模型、时间、成本、报错），不需要 input / result。
   * 状态接口一次要给几百张单查一遍，带上大字段就是几百 MB 的字符串白白分配（首页卡十几秒的主因之一）。
   * 一次读取期间改成一次全量预取再分组：原来每张单一条 SQL，五百张单就是五百条查询（每条几毫秒，加起来上秒）。
   */
  protected runsBriefOf(issueId: number): Task[] {
    if (this.pin) {
      if (!this.pin.briefAll) {
        const all = new Map<number, Task[]>();
        for (const t of this.store.listTasks({ rootsOnly: true, limit: 20000, lean: true })) {
          const key = t.issueId ?? -1;
          const arr = all.get(key);
          if (arr) { if (arr.length < 200) arr.push(t); } else all.set(key, [t]);
        }
        // SQL 是 created_at DESC：每张单取最新的 200 条后再反过来（与原来的 limit 200 + reverse 一致）
        for (const [k, arr] of all) all.set(k, arr.reverse());
        this.pin.briefAll = all;
      }
      return this.pin.briefAll.get(issueId) ?? [];
    }
    return this.store.listTasks({ issueId, rootsOnly: true, limit: 200, lean: true }).reverse();
  }
  private collaborationVersion = -1;
  private collaborations = new Map<number, ReturnType<Store["activeCollaborations"]>>();
  protected collaborationsOf(id: number) {
    if (this.collaborationVersion !== this.store.taskVersion) {
      this.collaborations.clear();
      for (const r of this.store.activeCollaborations()) {
        const rows = this.collaborations.get(r.issueId) ?? [];
        rows.push(r); this.collaborations.set(r.issueId, rows);
      }
      this.collaborationVersion = this.store.taskVersion;
    }
    return this.collaborations.get(id) ?? [];
  }
  protected activeRun(issueId: number): Task | undefined { return this.runsOf(issueId).find((t) => !TERMINAL.has(t.status)); }

  /**
   * 工作项视图。
   * 列表场景（看板、/api/state）只给描述摘要：仓库导入的 issue 正文常有几 KB，
   * 几百个工作项全量下发会让每次刷新都传几 MB，拖慢整个页面。
   * 需要完整正文的地方（详情抽屉、智能体读取）传 full。
   */
  view(i: Issue, full = false) {
    // 一次读取期间同一张单的视图只算一遍：/api/state 同时要 list() 和 attention()，两边都要每张单的视图，
    // 不缓存就等于把几百张单的活干两遍（实测占首页一半以上的 CPU）。
    if (!full && this.pin) {
      const hit = this.pin.views.get(i.id);
      if (hit) return hit as ReturnType<WorkCore["buildView"]>;
      const v = this.buildView(i, false);
      this.pin.views.set(i.id, v);
      return v;
    }
    return this.buildView(i, full);
  }
  private buildView(i: Issue, full: boolean) {
    const p = this.proj(i.projectId);
    const runs = this.runsBriefOf(i.id);
    const kids = this.childrenOf(i.id);
    const last = runs.at(-1);
    const q = assessRequirement(i);
    const body = i.description ?? "";
    const deps = (i.dependsOn ?? []).map((id) => this.getIssue(id)).filter((d): d is Issue => !!d)
      .map((d) => ({ key: this.key(d), title: d.title, status: d.status, met: this.depMet(d) }));
    return {
      ...i, key: this.key(i), hubKey: this.hubKey(i), projectName: p?.name ?? "", projectKey: p?.key ?? "",
      // 人工事项的分类与短摘要是展示投影；旧数据不改库，真实 status 也不受它影响。
      humanBlock: i.humanBlock ? { ...i.humanBlock, ...presentHumanBlock(i) } : i.humanBlock,
      // 界面和目标统计还按这几个数读（一次通过率、冲突次数）
      ciFixes: reworkTotal(i, "ci"), mergeFixes: reworkTotal(i, "conflict"), seniorReviews: reworkTotal(i, "senior"),
      deps, waitingDeps: deps.some((d) => !d.met),
      live: this.liveOf(i, runs, deps),
      /** 正在进行时：此刻具体在做的那一步（会随运行刷新） */
      now: this.liveDetail(i, runs),
      collaborations: this.collaborationsOf(i.id),
      description: full ? body : body.slice(0, 600),
      ...(p?.delivery?.mode==='local' && (i.status==='backlog' || i.status==='todo') ? {externalFollowUp:this.outsideLocalWork(i,p)} : {}),
      descriptionTruncated: !full && body.length > 600,
      descriptionLength: body.length,
      github: i.github && p?.repo ? { ...i.github, url: `https://github.com/${p.repo.fullName}/issues/${i.github.number}`, repo: p.repo.fullName } : null,
      pr: i.pr && p?.repo && !i.pr.local ? { ...i.pr, url: `https://github.com/${p.repo.fullName}/pull/${i.pr.number}` } : i.pr,
      comments: this.comments(i.id).filter((c) => c.kind !== "system").length,
      runs: runs.length, runningRuns: runs.filter((r) => r.status === "running").length, activeRuns: runs.filter((r) => !TERMINAL.has(r.status)).length, failStreak: this.failStreak(i, runs),
      /** 这张单的运行实际用过哪些模型；canBoost：还能按质量信号升级一次 */
      models: [...new Set(runs.map(modelLabel).filter(Boolean))], canBoost: this.canBoost(i),
      /** 现在在等谁（交接记录）：to 去向 · owner 具体是谁 · reason 原因 · since 从什么时候 · due 最晚什么时候该有结果 */
      wait: this.waitOf(i.id,runs.find(r=>!TERMINAL.has(r.status)),this.collaborationsOf(i.id).find(r=>r.activity==='独立评审'),i.staged ?? i.localReview),
      /** 上次运行因额度用完失败：预计恢复时间（之后哨兵自动续跑） */
      quotaUntil: last?.status === "failed" && i.status === "todo" ? this.quotaOf(last)?.toISOString() ?? null : null,
      /** 运行已提交但还在等并发槽位 */
      queued: !!last && last.status === "pending",
      lastRun: last ? { id: last.id, status: last.status === "pending" ? "running" : last.status, error: last.error, agent: last.agent, startedAt: last.createdAt } : null,
      children: { total: kids.length, done: kids.filter((x) => x.status === "done").length },
      cost: runs.reduce((s, r) => s + this.runCost(r), 0),
      quality: q,
    };
  }
  /** 每个根任务的花销合计（含委派出去的子任务）。看板一次要算几百个，按任务逐个查会拖垮状态接口 */
  protected costCache: { v: number; map: Map<string, number> } | null = null;
  protected runCost(t: Task): number {
    // 按写入次数失效，不按时间：刚跑完的运行要立刻看到花销
    if (this.costCache?.v !== this.store.taskVersion) this.costCache = { v: this.store.taskVersion, map: this.store.costByRoot() };
    return this.costCache.map.get(t.id) ?? t.cost;
  }

  /** projects.ts（项目、项目负责人）：core 里要调用的 */
  protected abstract sourceOf(p?: Project): "github" | "linear" | "multica" | "manual";
  protected abstract pushNew(i: Issue): Promise<number | null>;
  protected abstract syncStatusRemote(i: Issue): Promise<string[]>;
  protected abstract waitsForTesting(i: Issue): boolean;
  protected abstract linearHandoff(id: number, stage: "start" | "deliver"): Promise<void>;
  protected abstract checkAgentCancel(i: Issue, actor: string, reason?: string): void;
  // —— projects.ts 的实例字段（字段都放在 core：子类字段在基类构造之后才初始化） ——
  protected fromGithub = (p?: Project) => this.sourceOf(p) === "github";
  protected fromLinear = (p?: Project) => this.sourceOf(p) === "linear";
  // 推送与导入解耦：来源决定「issue 从哪来」，推送只看同步方向。
  // 手工建的工作项在 Linear 项目里也应该能推到 GitHub，否则绑定仓库对这类项目没有意义。
  protected canPush = (p?: Project) => !!p?.repo && (p.sync.mode === "two_way" || p.sync.mode === "push");
  protected canImport = (p?: Project) => !!p?.repo && (p.sync.mode === "two_way" || p.sync.mode === "import") && this.fromGithub(p);
  /** 已经报过的同步错误（按工作项），避免每次运行失败都刷一条评论 */
  protected syncWarned = new Map<number, string>();
  learning = new Set<Promise<unknown>>();
  /** 待归纳的经验：按「项目 + 负责人」排队，每小时整点一次批处理，避免每张单一条运行把底座槽位占满 */
  learningQueue = new Map<string, LearnEvent[]>();
  learningLoaded = false;
  learnTimer: ReturnType<typeof setTimeout> | null = null;
  /** 负责人巡检：分诊 bug；持续迭代模式下提出改进项 */
  /** 两次例行巡检的最短间隔（测试里调小） */
  patrolGapMs = 30 * 60_000;

  // ======================= 工作项 =======================
  protected newIssue(p: Project, o: Partial<Issue> & { title: string }): Issue {
    const fresh = this.proj(p.id)!;
    const i: Issue = {
      id: this.store.nextSeq("issue"), projectId: p.id, number: fresh.nextNumber++, title: o.title, description: o.description ?? "",
      status: o.status ?? (o.assignee ? "todo" : "backlog"), priority: o.priority ?? 0, assignee: o.assignee ?? null, labels: o.labels ?? [],
      parentId: o.parentId ?? null, createdBy: o.createdBy ?? ME, createdAt: now(), updatedAt: now(), github: null, linear: null, pr: null, phases: [], cycle: 0, phase: null,
    };
    this.saveProj(fresh);
    Object.assign(p, fresh);
    this.store.docPut("issues", i.id, i);
    this.snapPatchIssue(i);
    return i;
  }
  list(projectId?: string) { return this.issues().filter((i) => !projectId || i.projectId === projectId).map((i) => this.view(i)); }
  detail(ref: string | number) {
    const i = this.find(ref);
    return {
      ...this.view(i, true),
      parent: i.parentId && this.getIssue(i.parentId) ? this.view(this.getIssue(i.parentId)!) : null,
      childList: this.issues().filter((x) => x.parentId === i.id).map((x) => this.view(x, true)),
      activity: this.comments(i.id),
      handoffs: this.store.handoffList(i.id, 60),
      runList: this.runsOf(i.id).reverse().map((r) => ({ id: r.id, agent: r.agent, runtime: r.runtime, model: r.model, route: r.route, resourceWait: this.runtime.resourceWait.get(r.id), status: r.status, startedAt: r.createdAt, error: r.error, cost: this.runCost(r) })),
    };
  }
  activity(limit = 20, projectId?: string) {
    const its = new Map(this.issues().map((i) => [i.id, i]));
    return this.store.docList<Comment>("comments").filter((c) => its.has(c.issueId) && (!projectId || its.get(c.issueId)!.projectId === projectId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit)
      .map((c) => ({ ...c, key: this.key(its.get(c.issueId)!), title: its.get(c.issueId)!.title }));
  }
  protected outsideLocalWork(i:Issue,p=this.proj(i.projectId)) {
    if(p?.delivery?.mode!=='local') return null;
    return externalFollowUpReason(i) ?? (requestsRemoteDelivery(i.title)?'远端分支回填':null);
  }
  protected checkAssignee(name: string | null | undefined): string | null {
    if (!name) return null;
    if (!this.store.getAgent(name)) throw new WorkError(`智能体 ${name} 不存在`);
    return name;
  }

  async create(input: IssueInput, actor = ME): Promise<ReturnType<WorkCore["view"]>> {
    const i = this.insertIssue(input, actor);
    return this.finishCreate(i, input, actor);
  }
  /** 本地建单和目标关联同步完成；外部同步、调度只在提交后做。 */
  protected insertIssue(input: IssueInput, actor = ME) {
    const p = this.proj(input.projectId);
    if (!p) throw new WorkError("请先选择项目");
    if (!input.title?.trim()) throw new WorkError("标题不能为空");
    if(actor!==ME && deliveryOf(p).mode==='local' && externalFollowUpReason(input)) throw new WorkError('本地交付不为远端回填或部署后的人工复测另建工作项，请在原单提测说明中记录');
    if (actor !== ME && deliveryOf(p).mode === "local" && requestsRemoteDelivery(input.title)) throw new WorkError("本地交付不派发远端发布单，请按本地基线验收；发布需求须另行授权");
    const i = this.newIssue(p, {
      title: input.title.trim(), description: input.description ?? "", priority: input.priority ?? 0, labels: input.labels ?? [],
      assignee: this.checkAssignee(input.assignee), parentId: input.parent ? this.find(input.parent).id : null, createdBy: actor,
      status: input.status || undefined,
    });
    if (input.dependsOn?.length) i.dependsOn = this.resolveDeps(i, input.dependsOn);
    if (input.scope) i.scope = input.scope;
    if (input.checks?.length) i.checks = input.checks;
    if (input.size && input.size > 0) i.size = Math.round(input.size);
    const goal = input.goal ? this.store.docGet<Goal & { planLayers: number[][] }>("goals", input.goal.id) : null;
    if (goal && goal.projectId === p.id) i.goalId = goal.id;
    if (input.hotfix) {
      i.labels = [...new Set(["hotfix", ...i.labels])];
      i.priority = 1;
      i.assignee ||= pickDevRole(this.store, i);
      i.status = "todo";
    }
    this.save(i);
    // 挂到目标上：按它在计划里的序号放进对应的批
    if (goal && i.goalId) {
      const layer = goal.planLayers.findIndex((l) => l.includes(input.goal!.index));
      goal.layers[layer < 0 ? goal.layers.length : layer] = [...(goal.layers[layer < 0 ? goal.layers.length : layer] ?? []), i.id];
      goal.issueIds = [...goal.issueIds, i.id];
      this.store.docPut("goals", goal.id, goal);
    }
    return i;
  }
  protected async finishCreate(i: Issue, input: IssueInput, actor = ME) {
    const n = (input.github ?? (actor !== ME && flowOf(this.proj(i.projectId)!).agentPush.github)) ? await this.pushNew(i).catch(() => null) : null;
    // 界面建单会明确传勾选结果，按勾选决定；没传的（智能体、本机 Claude Code 等拿令牌调接口建的）
    // 一律按项目「新建工作项时同时创建 Linear issue」的设置——不能因为接口默认记成「我」就漏推
    const fl = flowOf(this.proj(i.projectId)!);
    const wantLinear = input.linear ?? fl.agentPush.linear;
    const ln = wantLinear ? await this.pushLinearNew(i).catch((e) => {
      i.linearPending = true;
      this.addComment(i.id, "system", "system", `⚠ 创建 Linear issue 失败：${(e as Error).message}\n下次 Linear 同步时会自动重试`);
      return null;
    }) : null;
    this.save(i);
    const depNote = i.dependsOn?.length ? `，依赖 ${i.dependsOn.map((d) => this.key(this.getIssue(d)!)).join("、")}` : "";
    this.addComment(i.id, "system", "system", `${actor} 创建了${input.hotfix ? " ⚡ Hotfix" : "工作项"}${depNote}${n ? `，并创建了 GitHub #${n}` : ""}${ln ? `，并创建了 Linear ${ln}` : ""}`);
    this.emit("issue");
    await this.maybeAutoRun(i, actor);
    return this.view(this.getIssue(i.id)!);
  }

  async update(ref: string | number, patch: { title?: string; description?: string; status?: string; priority?: number; assignee?: string | null; labels?: string[]; parent?: string | null; dependsOn?: (string | number)[]; reason?: string }, actor = ME) {
    const i = this.find(ref);
    const before = { ...i };
    if (actor !== ME && patch.status === "canceled") this.checkAgentCancel(i, actor, patch.reason);
    else if (actor !== ME && patch.status && !["backlog", "todo", "in_progress", "in_review"].includes(patch.status)) throw new WorkError("智能体不能把状态设为完成，最多推进到 in_review，由人验收");
    if (patch.title !== undefined) i.title = patch.title;
    if (patch.description !== undefined) i.description = patch.description;
    if (patch.status !== undefined) i.status = patch.status;
    if (patch.priority !== undefined) i.priority = patch.priority;
    if (patch.assignee !== undefined) i.assignee = this.checkAssignee(patch.assignee);
    if (patch.labels !== undefined) i.labels = patch.labels;
    if (patch.parent !== undefined) i.parentId = patch.parent ? this.find(patch.parent).id : null;
    // 手动切直通 / 完整：当作已分诊，负责人不再判；已经在做的单下一次运行才按新流程走
    const depsBefore = (before.dependsOn ?? []).join(",");
    if (patch.dependsOn !== undefined) i.dependsOn = this.resolveDeps(i, patch.dependsOn);
    const ch: string[] = [];
    if ((i.dependsOn ?? []).join(",") !== depsBefore) ch.push(`依赖 → ${i.dependsOn?.length ? i.dependsOn.map((d) => this.key(this.getIssue(d)!)).join("、") : "无"}`);
    if (i.status !== before.status) ch.push(`状态 ${STATUS_LABEL[before.status]} → ${STATUS_LABEL[i.status]}`);
    if (i.assignee !== before.assignee) ch.push(`负责人 ${before.assignee ?? "无"} → ${i.assignee ?? "无"}`);
    if (i.priority !== before.priority) ch.push(`优先级 ${PRIORITY_LABEL[before.priority]} → ${PRIORITY_LABEL[i.priority]}`);
    if (i.status === 'done' && before.status !== 'done' && i.pr?.state === 'open') await this.merge(i,actor).catch(e=>{if(i.staged || i.localReview) throw e; ch.push(`合并 PR 失败：${e.message}`);});
    this.save(i);
    // 状态或优先级变了就同步到远端；没变时不发请求
    const remote = i.status !== before.status || i.priority !== before.priority ? await this.syncStatusRemote(i) : [];
    if (ch.length) this.addComment(i.id, "system", "system", `${actor} 修改了${ch.join("，")}${i.status === "canceled" && patch.reason ? `（原因：${patch.reason}）` : ""}${remote.length ? `；${remote.join("；")}` : ""}`);
    // 把执行中的工作项挪出「进行中」= 停止当前运行
    const ar = this.activeRun(i.id);
    if (ar && before.status === "in_progress" && i.status !== "in_progress") this.runtime.cancel(ar.id);
    this.emit("issue");
    // 依赖被移除 / 调整后也要重新判断能不能开始
    if (i.assignee !== before.assignee || (i.status === "todo" && before.status !== "todo") || (i.dependsOn ?? []).join(",") !== depsBefore) await this.maybeAutoRun(this.getIssue(i.id)!, actor);
    if (i.status === "done" && before.status !== "done") this.releaseDependents(i.id);
    if (["done", "canceled"].includes(i.status) && i.status !== before.status) this.recycle(this.getIssue(i.id), i.status === "done" ? "已完成" : "已取消");
    return this.view(this.getIssue(i.id)!);
  }

  comment(ref: string | number, body: string, actor = ME) {
    const i = this.find(ref);
    if (!body?.trim()) throw new WorkError("评论不能为空");
    const c = this.addComment(i.id, actor, actor === ME ? "user" : "agent", body.trim());
    this.emit("comment");
    return c;
  }
  async unblock(ref: string | number, note: string) {
    const i = this.find(ref);
    if (!i.humanBlock || !["in_progress", "todo", "in_review"].includes(i.status)) throw new WorkError("当前没有可解除的人工阻塞");
    if (this.activeRun(i.id)) throw new WorkError("请等当前运行退出后再继续");
    if (!note?.trim()) throw new WorkError("请记录处理结果");
    if (i.status === "in_review") {
      i.humanBlock = null; this.addComment(i.id, ME, "user", `解除阻塞：${note.trim().slice(0, 1500)}`);
      this.save(i); this.track(i.id, true); this.emit("issue"); return;
    }
    i.humanBlock = null; i.resumeFrom = i.phase ?? "do"; i.phase = null; i.status = "todo";
    this.addComment(i.id, ME, "user", `解除阻塞：${note.trim().slice(0, 1500)}`);
    this.save(i); this.track(i.id); this.emit("issue");
    await this.maybeAutoRun(i, ME);
  }
  async run(ref: string | number) {
    const i = this.find(ref);
    if (i.humanBlock) throw new WorkError("请先处理并解除人工阻塞");
    if (!i.assignee) throw new WorkError("先指派一个智能体");
    if (this.activeRun(i.id)) throw new WorkError("已经在执行中", 409);
    const pending = this.depsPending(i);
    if (pending.length) throw new WorkError(`还在等依赖：${pending.map((d) => `${this.key(d)}「${d.title}」`).join("、")}。依赖完成（或 PR 合并）后会自动开始；要提前开始，先在工作项里移除依赖`);
    await this.startRun(i, ME);
  }
  stop(ref: string | number) { const r = this.activeRun(this.find(ref).id); if (r) this.runtime.cancel(r.id); }

  private replacing = new Set<string>();
  /** Operator-only, one exact legacy writer. This does not enroll the issue in staged delivery. */
  async handoffExecution(pid:string,id:number,oldId:string,runtime:string,model:string) {
    if(!Number.isSafeInteger(id) || id<=0 || typeof oldId!=='string' || typeof pid!=='string' || typeof runtime!=='string' || typeof model!=='string') throw new WorkError('请选择一张卡片和当前执行运行');
    const check=()=>{
      const i=this.getIssue(id), p=this.proj(pid), target=p?.delivery?.staged?.execution;
      if(!i || i.projectId!==pid || !target || p?.delivery?.mode!=='local' || target.runtime!==runtime || target.model!==model) throw new WorkError('不是本项目配置的执行模型');
      const old=this.store.getTask(oldId);
      if(!old || old.id!==this.activeRun(id)?.id || old.agent!=='developer' || old.issueId!==id || old.parentId || old.source!=='issue' || old.status!=='running' || old.model===model && old.runtime===runtime) throw new WorkError('原执行已变化，无需交接');
      if(i.assignee!=='developer' || i.status!=='in_progress' || i.phase!=='do' || i.lifecycleDone || i.staged || i.boost || i.difficulty?.level==='hard' || i.hold || i.stuck || i.humanBlock || i.pendingQa || i.linear?.hidden) throw new WorkError('不是可接手的普通执行阶段，保留原运行');
      if(this.runtime.shuttingDown || this.pauseStarts || this.cfg().paused || this.goalPaused(i) || this.memoryLow() || this.budgetBlockedFor(i) || !this.linearAllowsContinuation(i) || this.depsPending(i).length || this.fileBlockers(i).length) throw new WorkError('暂停、资源、依赖、文件或 Linear 范围不允许新执行');
      if(this.preparing.has(id) || this.hubOps.has(id) || this.qa?.runsFor(this.hubKey(i)).some(q=>['queued','running'].includes(q.status)) || this.store.listTasks({rootId:oldId,limit:1000,lean:true}).some(t=>t.id!==oldId && !TERMINAL.has(t.status))) throw new WorkError('有测试、委派或 Hub 操作正在进行');
      if(!p.repo || !existsSync(`${this.workspace.dir(p,this.hubKey(i))}/.git`)) throw new WorkError('原工作区不存在，不重建工作区');
      if(!this.cfg().runtimes[runtime]?.template || this.runtime.cli?.available?.(runtime,model)!==true || this.runtime.downList().some(d=>d.key===`${runtime}|${model}`)) throw new WorkError('项目执行模型不可用，未派发');
      return {i,old};
    };
    const before=check().i, facts=planKey(before), round=before.cycle;
    await this.runtime.drainExecution(oldId);
    try {
      const {i,old}=check();
      if(i.cycle!==round || planKey(i)!==facts) throw new WorkError('交接期间需求或轮次已改变');
      const decisions=this.comments(id).filter(c=>c.kind==='lead' || c.kind==='user').slice(-6).map(c=>c.body).join('\n\n');
      const input=[this.buildInput(i,true),`人工交接原运行 ${oldId}。保留现有改动，先检查 git status、diff 和最近提交；不要覆盖或重做已完成的部分。仍须按已批准的 PRD、自测、Hub QA 和独立评审交付。`,decisions].join('\n\n');
      this.store.db.exec('BEGIN IMMEDIATE');
      this.replacing.add(oldId);
      try {
        const next=this.runtime.submit(old.agent,input,{source:'issue',issueId:id,priority:old.priority});
        this.store.docPut('execution_handoffs',next.id,{id:next.id,projectId:pid,issueId:id,from:oldId,runtime,model});
        this.runtime.cancel(oldId);
        this.addComment(id,ME,'user',`人工交接执行：${old.model} → ${model}。保留第 ${i.cycle} 轮和原工作区；不改变负责人、测试或评审。原运行 ${oldId}`,next.id);
        this.store.db.exec('COMMIT');return {task:next.id,from:oldId};
      } catch(e){this.store.db.exec('ROLLBACK');throw e;} finally {this.replacing.delete(oldId);}
    } catch(e) {
      // Drained but no successor. Do not leave a non-existent writer marked running.
      if(this.store.getTask(oldId)?.status==='running') {
        this.replacing.add(oldId);
        try { this.runtime.cancel(oldId); } finally { this.replacing.delete(oldId); }
        this.addComment(id,'system','system',`人工交接未启动新执行：${(e as Error).message}。保留原工作区和阶段，由交接巡检按当前条件处理。`,oldId);
        this.track(id,true);this.emit('issue');
      }
      throw e;
    }
  }
  remove(ref: string | number) {
    const i = this.find(ref);
    const r = this.activeRun(i.id);
    if (r) this.runtime.cancel(r.id);
    const p = this.proj(i.projectId);
    if (p?.repo) void this.workspace.remove(p, this.hubKey(i)).catch(() => {});
    this.store.docDelete("issues", i.id);
    this.invalidate();
    for (const x of this.issues().filter((x) => x.parentId === i.id)) { x.parentId = null; this.save(x); }
    this.store.docDeleteWhere("comments", (c) => c.issueId === i.id);
    this.emit("issue");
  }

  /** 需要人处理的事项：卡住交给人的与最终验收（负责人关闭时，失败也需要人处理） */
  attention(projectId?: string) {
    const out: { kind: string; issue: ReturnType<WorkCore["view"]>; text: string; category?: string }[] = [];
    for (const i of this.issues().filter((x) => !projectId || x.projectId === projectId)) {
      const v = this.view(i);
      const leadOff = this.proj(i.projectId)?.lead.mode === "off";
      // 自动恢复两次仍然卡住、已交给人的：不管状态如何都要人看（负责人正在代为决定时除外）。
      // 放在「等提测」判断之前——已合并到本地的单卡住了，不能当成在等测试同学
      if (i.humanBlock && i.status !== "done" && i.status !== "canceled") {
        // 纯人工运维动作（轮换密钥、浏览器授权、上线后再验）智能体做不了：只单独标记，不改状态、不派单
        const block = presentHumanBlock(i)!;
        out.push(block.kind === "ops"
          ? { kind: "ops-only", category: block.kind, issue: v, text: block.summary }
          : { kind: "human-block", category: block.kind, issue: v, text: block.summary });
      }
      else if (i.stuck && v.wait?.code === "stuck" && v.wait.to === "human") out.push({ kind: "stuck", issue: v, text: `卡住了：${i.stuck.reason}` });
      else if (this.waitingCi.has(i.id)) continue; // Hub 在等 CI，结果出来后自动审核、合并或拦下，不需要人操作
      else if (i.status === "in_review" && this.waitsForTesting(i)) continue;
      else if (i.status === "in_review" && this.seniorRunning.has(i.id)) continue;
      // 以交接记录为准：记录说球不在人手里（排队等名额、等负责人决定、在跑收尾……）就不算要你处理。
      // 只看状态会把「待审核」一律当成等你验收（12-02 首页 4 张在排队的单显示「去验收」）
      else if (i.status === "in_review" && v.wait && v.wait.to !== "human") continue;
      else if (i.status === "in_review") out.push({ kind: "review", issue: v, text: i.pr?.local === "local" ? (i.pr.state === "merged" ? "已合并到本地，等你提测" : "验收后合并到本地") : i.pr?.local === "branch" ? `分支 ${i.pr.branch} 已推送，最终验收` : i.pr?.guard && i.pr.state === "open" ? `安全护栏拦截：${i.pr.guard}` : i.pr?.state === "merged" ? `最终验收（PR #${i.pr.number} 已由 AI 合并）` : i.pr?.state === "open" ? `验收并合并 PR #${i.pr.number}` : "最终验收" });
      else if (leadOff && i.status === "todo" && v.lastRun?.status === "failed") out.push({ kind: "failed", issue: v, text: "运行失败（项目负责人已关闭，需要你处理）" });
    }
    return out.sort((a, b) => priorityRank(a.issue.priority) - priorityRank(b.issue.priority));
  }

  protected async maybeAutoRun(i: Issue, by: string) {
    if (i.assignee && i.status === "todo" && !this.activeRun(i.id)) await this.startRun(i, by);
  }

  // ---------- 空闲时重启 ----------
  /** 为空闲重启暂停：不再开始新的工作项运行（进行中的生命周期、测试照常） */
  pauseStarts = false;
  /**
   * 还没结束的任务数（等它们都结束才重启）：不只是工作项的主运行，
   * 还有测试任务、委派出去的评审 / 审计子任务——主运行结束了它们可能还在跑。
   */
  activeIssueRuns(): number {
    return this.finishing + ["pending", "running"].reduce((n, status) => n + this.store.listTasks({ status, limit: 1000, lean: true }).length, 0);
  }
  /** 此刻真正在干活的工作项（有运行在跑的） */
  activeIssues(): Issue[] { return this.issues().filter((i) => this.activeRun(i.id)); }
  /** 名额空出来了：放行排队中的工作项，按优先级先来后到 */
  async startQueued(): Promise<number> {
    const limit = this.settings.get().concurrency.issues;
    if (limit <= 0) return 0;
    let free = limit - this.activeIssues().length;
    if (free <= 0 || this.memoryLow() || this.settings.get().paused) return 0;
    let n = 0;
    // 先收尾、再开新：越接近做完的越先放行（已过的阶段越多、代码已经交付过的优先），同一档再按优先级。
    // 只按优先级排时，代码早就做完、只差一次验收的单会被一串还没开工的新单挡在后面（12-01 OPS-386）
    const progress = (x: Issue) => (x.pr ? 100 : 0) + (x.phases ?? []).filter((r) => r.cycle === x.cycle && r.result === "pass").length * 10 + (x.cycle ?? 0);
    for (const i of this.issues().filter((x) => (x.hold?.kind === "slot" || x.hold?.kind === "memory") && x.status === "todo" && x.assignee).sort((a, b) => progress(b) - progress(a) || priorityRank(a.priority) - priorityRank(b.priority))) {
      if (free <= 0) break;
      if (await this.startRun(i, "名额空出")) { n++; free--; }
    }
    return n;
  }
  /** 正在处理运行结束后的收尾（交付、审核、合并）的数量 */
  protected finishing = 0;
  /** 重启后（或取消重启时）放行被挂起的工作项 */
  resumeParked(): number {
    const list = this.issues().filter((i) => i.hold?.kind === "restart");
    for (const i of list) {
      i.hold = null;
      this.save(i);
      void this.maybeAutoRun(i, "重启恢复");
    }
    if (list.length) this.emit("issue");
    return list.length;
  }

  /**
   * 因预算熔断暂停的工作项：预算调高、或跨天额度重置后重新尝试开始。
   * startRun 会再判一次预算，仍然超限时安静地继续等（不重复评论）。返回开始了几个。
   */
  async resumeBudgetHeld(): Promise<number> {
    let n = 0;
    // 已经不在等开工了（比如已交付、在评审）：标记留着只会让界面一直显示熔断
    for (const i of this.issues().filter((x) => x.hold?.kind === "budget" && x.status !== "todo")) { i.hold = null; this.save(i); }
    for (const i of this.issues().filter((x) => x.hold?.kind === "budget" && x.status === "todo" && x.assignee && !this.activeRun(x.id))) {
      // 一张单开不起来（准备工作目录失败等）不能挡住后面的，原因写进日志
      try { if (await this.startRun(i, "预算恢复")) n++; } catch (e) { console.warn(`[预算恢复] ${this.key(i)} 没能开始：${(e as Error).message}`); }
    }
    return n;
  }

  /**
   * 最近连续失败了几次（自动重试的上限按它算，而不是按总运行次数——跑过几轮正常交付的工作项也该能重试）。
   * 因服务重启中断的不算；遇到正常完成的运行就停；最近一次「完成但没走完生命周期」算一次。
   */
  protected failStreak(i: Issue, runs = this.runsOf(i.id)): number {
    let n = 0;
    for (const r of [...runs].reverse()) {
      if (r.status === "completed") { if (n === 0 && !i.lifecycleDone) n = 1; break; }
      // 不是这张单自己的问题，不该消耗重试次数：服务重启中断、网络抖动、额度用完、被停止 / 取消
      if (r.status === "cancelled") continue;
      if (r.status === "failed" && (/interrupted by service restart|服务重启/.test(r.error ?? "") || isTransientError(r.error) || quotaReset(r.error))) continue;
      if (TERMINAL.has(r.status)) n++;
    }
    return n;
  }

  // ---------- 依赖 ----------
  protected depMet(d: Issue) {
    if (d.status === "done" || d.pr?.state === "merged") return true;
    // 已交付、确实没有代码改动的（只出方案 / 结论）：下游能用了，不必等人工提测
    return d.status === "in_review" && !!d.lifecycleDone && !d.pr && !this.hasUnregisteredCode(d);
  }
  /** 工作目录里有提交但没登记交付（兜底登记之前），这类不能当「没代码」放行 */
  protected hasUnregisteredCode(d: Issue): boolean {
    const p = this.proj(d.projectId);
    return !!p?.repo && !!d.assignee && this.workspace.enabledFor(p, this.store.getAgent(d.assignee)) && existsSync(this.workspace.dir(p, this.hubKey(d)));
  }
  /** 还没满足的依赖（被删掉的依赖忽略） */
  protected depsPending(i: Issue): Issue[] {
    return (i.dependsOn ?? []).map((id) => this.getIssue(id)).filter((d): d is Issue => !!d && !this.depMet(d));
  }
  /** 把编号 / id 解析成同项目的工作项 id；拒绝依赖自己、跨项目和循环依赖 */
  protected resolveDeps(i: Issue, refs: (string | number)[]): number[] {
    const ids = [...new Set(refs.map((r) => this.find(r)))].map((d) => {
      if (d.id === i.id) throw new WorkError("工作项不能依赖自己");
      if (d.projectId !== i.projectId) throw new WorkError(`${this.key(d)} 不在同一个项目里，不能作为依赖`);
      return d.id;
    });
    // 循环检测：从每个依赖出发沿依赖链走，走回自己就是环
    const seen = new Set<number>();
    const walk = (id: number): boolean => {
      if (id === i.id) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return (this.getIssue(id)?.dependsOn ?? []).some(walk);
    };
    const loop = ids.find((id) => walk(id));
    if (loop != null) throw new WorkError(`循环依赖：${this.key(this.getIssue(loop)!)} 已经（间接）依赖 ${this.key(i)}`);
    return ids;
  }
  /** 一张单占着的文件：拆单时定的范围，加上实际已经改了的 */
  protected fileClaims(x: Issue): string[] {
    return [...new Set([...(x.scope?.modify ?? []), ...(x.scope?.add ?? []), ...(x.changedFiles ?? [])])];
  }
  /**
   * 开工前的文件检查：这张单拆单时定的范围，和同项目里正在改的单（进行中，或已交付但还没合并）占着的文件有没有重叠。
   * 没有范围的单（不是拆单建的）不检查；它依赖的单由依赖关系管，不算在这里
   */
  protected fileBlockers(i: Issue): { key: string; files: string[] }[] {
    const mine = [...(i.scope?.modify ?? []), ...(i.scope?.add ?? [])];
    if (!mine.length) return [];
    const hit = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
    return this.issues()
      .filter((x) => x.id !== i.id && x.projectId === i.projectId && !(i.dependsOn ?? []).includes(x.id)
        && (x.status === "in_progress" || (x.status === "in_review" && x.pr?.state === "open")))
      .map((x) => ({ key: this.key(x), files: mine.filter((f) => this.fileClaims(x).some((c) => hit(f, c))) }))
      .filter((b) => b.files.length);
  }
  /** 某个工作项完成 / 合并后，唤醒依赖它、且依赖已全部满足的待办工作项 */
  protected releaseDependents(depId: number) {
    // 这张单负责的数据 / 环境有了：通知在等它的工作项（验收时挂过来的待办）
    const d = this.getIssue(depId);
    const owed = (d?.followUps ?? []).filter((f) => !f.done);
    if (d && owed.length) {
      for (const f of owed) f.done = true;
      this.save(d);
      for (const fromId of new Set(owed.map((f) => f.fromId))) {
        const titles = owed.filter((f) => f.fromId === fromId).map((f) => `「${f.title}」`).join("、");
        if (this.getIssue(fromId)) this.addComment(fromId, "system", "system", `📌 依赖的 ${this.key(d)} 已交付：${titles} 要用它取回的数据重跑验证。重跑结论见 ${this.key(d)} 写过来的留言；没看到结论的，请在 ${this.key(d)} 的记录里找它取回的数据再验一次。`);
      }
    }
    setImmediate(() => {
      // 在等它把文件空出来的单：没有别的单挡着了就开始
      const depKey = d ? this.key(d) : "";
      for (const x of this.issues().filter((x) => x.hold?.kind === "files" && x.hold.on?.includes(depKey))) {
        if (x.status !== "todo" || !x.assignee || this.activeRun(x.id) || this.depsPending(x).length || this.fileBlockers(x).length) continue;
        this.addComment(x.id, "system", "system", `▶ ${depKey} 已合并，要改的文件空出来了，自动开始执行`);
        void this.startRun(x, "文件空出");
      }
      for (const x of this.issues().filter((x) => x.dependsOn?.includes(depId))) {
        if (x.status !== "todo" || !x.assignee || this.activeRun(x.id) || this.depsPending(x).length) continue;
        this.addComment(x.id, "system", "system", `▶ 依赖已全部完成（最后一个：${this.key(this.getIssue(depId)!)}），自动开始执行`);
        void this.startRun(x, "依赖完成");
      }
    });
  }
  protected enterPhase(i: Issue, phase: Phase) {
    i.phases.push({ cycle: i.cycle, phase, result: "active", note: "", startedAt: now(), endedAt: null });
    i.phase = phase;
  }
  /** 开始一次运行。resume = 从当前阶段继续（哨兵重启、需求确认后恢复） */
  async startRun(i: Issue, by: string, opts: { resume?: boolean; hops?: number; scanLocal?: boolean } = {}): Promise<Task | null> {
    const fresh=this.getIssue(i.id);
    if (!fresh?.assignee || fresh.linear?.hidden || fresh.humanBlock || ['done','canceled'].includes(fresh.status) || (fresh.staged && fresh.assignee!=='developer')) return null;
    if ((fresh.status==='backlog' || fresh.status==='todo') && this.outsideLocalWork(fresh)) {
      if(by===ME) throw new WorkError('该项超出本地交付范围；如有本地缺陷或待补的本地测试，请先明确改动范围');
      return null;
    }
    // Own the entire admission (including remote sync), not just workspace.prepare().
    if (this.preparing.has(i.id) || this.activeRun(i.id)) return null;
    this.preparing.add(i.id);
    try { return await this.startClaimed(fresh,by,opts); }
    finally { this.preparing.delete(i.id);this.queueTrack(i.id); }
  }
  private async startClaimed(i: Issue, by:string, opts:{resume?:boolean;hops?:number;scanLocal?:boolean}):Promise<Task|null> {
    // 暂停流转：什么都不开始（续跑也不），继续时由交接记录接着推
    if (this.settings.get().paused) return null;
    // 开工闸门：被拦下就记 hold（在等什么），同一件事只留言一次；都放行了才清掉
    const held = (h: Omit<Hold, "since">, say: string | null) => {
      const same = i.hold?.kind === h.kind && JSON.stringify(i.hold.on ?? []) === JSON.stringify(h.on ?? []);
      i.hold = { ...h, since: same ? i.hold!.since : now() };
      this.save(i);
      if (!same && say) { this.addComment(i.id, "system", "system", say); this.emit("issue"); }
      return null;
    };
    // 即将空闲重启：新的运行先挂起，重启后自动开始（继续中的生命周期不受影响）
    if (this.pauseStarts && !opts.resume) return held({ kind: "restart" }, "⏸ 服务即将重启（等运行中的工作项结束），重启后自动开始");
    // 所属目标暂停了：不开始新单（继续中的不受影响）；目标继续时再开始
    if (!opts.resume && this.goalPaused(i)) return null;
    // 依赖没满足就不开始（指派、负责人分诊、Linear 自动执行都走这里）；继续中的生命周期不受影响
    const pending = opts.resume ? [] : this.depsPending(i);
    if (pending.length) return held({ kind: "deps", on: pending.map((d) => this.key(d)) }, `⏸ 等待依赖 ${pending.map((d) => `${this.key(d)}「${d.title}」`).join("、")} 完成（或 PR 合并）后自动开始`);
    // 要改的文件正被别的单改着：排队，等那张单合并后再开始，免得两边同时改、合并时撞车
    const blockers = opts.resume ? [] : this.fileBlockers(i);
    if (blockers.length) {
      const files = [...new Set(blockers.flatMap((b) => b.files))];
      return held({ kind: "files", on: blockers.map((b) => b.key), files }, `⏸ 要改的 ${files.slice(0, 4).map((f) => `\`${f}\``).join("、")}${files.length > 4 ? ` 等 ${files.length} 个文件` : ""} 正被 ${blockers.map((b) => b.key).join("、")} 改着，等它合并后自动开始`);
    }
    // 同时进行中的工作项上限：每张单都要起开发服务、跑测试，开太多会把机器拖到换页、全都变慢。
    // 续跑（重启恢复、网络重试、哨兵）不占新名额，否则做到一半的单会被卡在外面
    const limit = this.settings.get().concurrency.issues;
    if (!opts.resume && limit > 0 && new Set([...this.store.activeIssueIds(),...this.preparing]).size > limit)
      return held({ kind: "slot" }, `⏸ 同时进行中的工作项已满（${limit} 个），排队等名额，有单结束就自动开始`);
    // 内存不够：不再开新单，排队（续跑照常，做到一半的单不能卡在外面）
    const memoryReason = !opts.resume && !this.activeRun(i.id) && this.memoryReason();
    if (memoryReason) return held({ kind: "memory" }, `⏸ ${memoryReason}，先不开新单，内存回来后自动开始`);
    const why = this.budgetBlockedFor(i);
    if (why) {
      if (i.hold?.kind !== "budget") {
        // 停在哪就等在哪：记下当前阶段，预算恢复后从这里接着做，不从「需求理解」重来
        i.resumeFrom ??= (opts.resume ? i.phase : null) ?? i.phases.findLast((r) => r.result === "active")?.phase ?? i.phase ?? null;
        this.notify.push("budget", `${this.key(i)} 因预算熔断暂停`, `${i.title}：${why}。调整预算后可继续。`, this.key(i));
      }
      return held({ kind: "budget" }, `⛔ 预算熔断：${why}，暂不执行`);
    }
    i.hold = null;
    i.stuck = null;
    const delivery=this.proj(i.projectId)?.delivery;
    if (!i.staged && !i.lifecycleDone && !i.session && !i.phases.length && delivery?.mode==='local' && delivery.staged && i.assignee==='developer' && !opts.resume && !i.cycle && !this.store.lastIssueRun(i.id)) {
      i.staged={lane:'plan',policy:structuredClone(delivery.staged)};
    }
    // Sample the project preference at a stage boundary. Never retarget a submitted/active task.
    if (i.staged) i.staged.executionMode=delivery?.executionMode ?? 'conservative';
    if (i.staged?.plan && !i.lifecycleDone && i.staged.inputKey!==planKey(i)) {
      delete i.staged.plan;i.staged.lane='plan';delete i.staged.reviewedSha;
    }
    const planning=!!i.staged && !i.staged.plan;
    if (i.staged && !planning) {
      if (i.lifecycleDone && i.status==='in_review') return null;
      i.staged.lane='execute'; delete i.staged.reviewedSha; delete i.staged.reviewTask; delete i.staged.retryAt;
    }
    // 上次因基础设施原因中断：从中断的阶段继续，不新开一轮（轮次只留给「评审不通过、重来」）
    let resume = !!opts.resume;
    if (planning) {
      i.cycle ||= 1; i.lifecycleDone=false;
      if (!i.phases.some(r=>r.phase==='plan' && r.result==='active')) this.enterPhase(i,'plan');
      else i.phase='plan';
    } else if (!resume && i.resumeFrom && i.cycle > 0) {
      this.enterPhase(i, resumePoint(i.resumeFrom));
      resume = true;
    }
    i.resumeFrom = null;
    if (!planning && (!resume || !i.phase)) {
      i.cycle = (i.cycle ?? 0) + 1;
      i.lifecycleDone = false;
      this.enterPhase(i, "do");
    }
    // 旧流程留下的阶段（需求理解 / 计划 / 评审）：单会话流程里都在会话内完成，接着做就是「执行」
    else if (!planning && i.phase && i.phase !== "do" && i.phase !== "test") {
      const old = i.phases.findLast((r) => r.result === "active");
      if (old) { old.result = "cancelled"; old.endedAt = now(); old.note = old.note || "改为单会话流程"; }
      this.enterPhase(i, "do");
    }
    i.status = "in_progress";
    const localScan = !!i.multica && (opts.scanLocal || i.multica.scanLocalStatus === 'todo');
    if (localScan) i.multica!.scanLocalStatus = i.status;
    this.save(i);
    // 状态变了就同步（Linear 上会显示为 Started）；失败只记录，不影响执行
    if (!localScan) await this.syncStatusRemote(i).catch(() => []);
    // 先准备好 worktree 再启动：CLI 底座以 worktree 为工作目录，目录不存在会直接启动失败
    if (this.workspace.enabledFor(this.proj(i.projectId), this.store.getAgent(i.assignee!))) {
      this.emit("issue");
      try {
        // 开工前：和准备工作目录同时判断难易，简单的交给小单模型（每张单只判一次；开关打开前就开工过的老单在这里补判）
        await Promise.all([this.workspace.prepare(this.proj(i.projectId)!, this.hubKey(i)), opts.resume || i.staged ? null : this.rateDifficulty(i)]);
      } catch (e) {
        const cur = this.getIssue(i.id)!;
        const act = cur.phases.findLast((r) => r.result === "active");
        if (act) { act.result = "fail"; act.endedAt = now(); act.note = "准备工作目录失败"; }
        cur.phase = null;
        if (cur.status === "in_progress") cur.status = "todo";
        if (localScan && cur.multica) cur.multica.scanLocalStatus = cur.status;
        this.save(cur);
        if (!localScan) await this.syncStatusRemote(cur).catch(() => []);
        this.addComment(i.id, "system", "system", `✕ 准备工作目录失败，未开始执行：${(e as Error).message}`);
        this.emit("issue");
        return null;
      }
    }
    const cur0 = this.getIssue(i.id);
    if (!cur0 || cur0.humanBlock || cur0.linear?.hidden || cur0.status!=='in_progress' || cur0.assignee!==i.assignee || cur0.cycle!==i.cycle || this.cfg().paused || this.activeRun(i.id)) return null;
    if (planning && cur0.staged) {
      const f=cur0.staged;
      f.inputKey=planKey(cur0);
      const p=this.proj(i.projectId)!;
      const byDifficulty=f.executionMode==='difficulty' || f.executionMode==='planned';
      const prompt=[localDeliveryRule(p),`需求理解与规划：${this.key(cur0)}。只读当前代码，禁止修改、派单或汇报执行。`,
        '以当前已批准的 PRD 版本和验收条款为准；无法确认需求或存在未决冲突时返回 clarify，不要猜。',
        `需求不清只返回 {"decision":"clarify","question":"缺少什么、要确认什么"}。否则只返回 JSON：{"decision":"ready","difficulty":"simple|normal|hard",${byDifficulty?'':'"highRisk":true或false,'}"reason":"难度依据","scope":"具体实现步骤及涉及的文件","exclude":"不修改什么","acceptance":"可核验的验收条件"}。`,
        '写细一点，执行方只看这份交接：先读相关实现再写方案，只引用你实际打开过的文件与函数，没读到的不写。scope 要落到具体文件与函数/接口，逐条列出改什么、为什么改，不要停在「某模块」「按既有模式改」这种没法执行的话。exclude 要写明相邻的接口、数据、行为哪些不能变。acceptance 每条都要给出判定方式（命令、用例或可观察结果）与预期结果，不要「功能正常」这类无法判定的说法。',
        f.executionMode==='planned' ? '复杂单不必为了下放而改标 normal。若需求明确且设计已定，在 ready JSON 里附 design：{"prd":"已核对的 PRD 名称、版本及条款","decision":"已定的设计与关键接口/约束","steps":[{"file":"仓库相对路径（不要通配符）","change":"具体实现步骤"}],"checks":[{"scenario":"可执行的用例或检查","expected":"可判定的预期结果"}],"openDecisions":[]}。交接会直接提供给开发与独立评审。design 同样要细：steps 覆盖每个要动的文件，change 写到函数/签名/分支/边界这一层；checks 既要有正常路径也要有失败与回归，每条都能照着跑；改了接口或数据要写清兼容处理。注意：复杂单（hard）没有 design、或还留着未决设计，会被判为规划不合格退回重规划，连续三次就停下要人补需求。所以要么给出定稿设计（openDecisions 为空），要么直接返回 clarify 把待定问题问清楚；无法验证 PRD、需求待拍板时也返回 clarify，不要编造依据，不要交半成品方案。' : '',
        byDifficulty ? '执行派单只看实现难度，不要求风险等级。已明确的一处改动或既有模式内实现记 simple/normal；需要复杂算法、跨模块设计或架构取舍才记 hard。不因标题涉及鉴权、资金等领域自动判 hard。保留真实测试与独立复核，不为用某个模型而低估难度。' : '鉴权、迁移、资金、并发、架构改动或风险不明，标为 highRisk。',
        planFacts(cur0),...this.comments(i.id).filter(c=>c.kind==='lead'||c.kind==='user').slice(-6).map(c=>c.body.slice(-1000))].join('\n\n');
      if (!this.store.getAgent('planner')) {cur0.status='todo';f.reason='缺少 planner 角色';this.save(cur0);return null;}
      const t=this.runtime.submit('planner',prompt,{source:'issue',issueId:i.id,priority:i.priority});
      f.planTask=t.id;delete f.reason;this.save(cur0);this.emit('issue');return t;
    }
    this.maybeBoost(cur0);
    const prev = this.runsOf(i.id).at(-1);
    const rt = this.rtOf(i.assignee!, cur0);
    // 旧版本建的会话没记底座：按智能体自己（未升级时）的底座和模型算。不能当成「没变」——
    // 升级到别的底座后会拿旧底座的会话 ID 去续，CLI 找不到会话、一启动就失败（OPS-496）
    const sessRt = cur0.session?.rt || this.rtOf(i.assignee!);
    const sameAgent = !!cur0.session && cur0.session.agent === i.assignee && sessRt === rt;
    const same = resume && sameAgent && cur0.session!.cycle === i.cycle;
    // 新开了一轮（评审不通过、验收连续不过……），负责的智能体和模型都没变：接着原来的会话，它记得上一轮试过什么
    const carry = !same && sameAgent && cur0.session!.cycle < i.cycle;
    cur0.session = same || carry ? { ...cur0.session!, cycle: i.cycle, prevTask: prev?.id ?? null, rt } : { id: randomUUID(), agent: i.assignee!, cycle: i.cycle, started: false, prevTask: null, rt };
    const continuing = (same || carry) && (cur0.session.started || this.builtinHasHistory(cur0.session.prevTask));
    cur0.session.continuing = continuing;
    if (!same) cur0.altSessions = {};
    this.save(cur0);
    const input = continuing ? (carry && !resume ? this.newRoundInput(cur0) : this.continueInput(cur0)) : this.buildInput(cur0, resume);
    const task = this.runtime.submit(i.assignee!, input, { source: "issue", issueId: i.id, hops: opts.hops ?? 0, priority: i.priority });
    if (!resume && !localScan) void this.linearHandoff(i.id, "start");
    this.addComment(i.id, "system", "system", continuing && carry && !resume ? `▶ ${i.assignee} 开始第 ${i.cycle} 轮（由 ${by} 触发，接着上一轮的对话，先说明上一轮错在哪）`
      : continuing ? `▶ ${i.assignee} 接着上次的进度继续「${PHASE_LABEL[(cur0.phase ?? cur0.resumeFrom ?? "do") as keyof typeof PHASE_LABEL]}」（由 ${by} 触发，保留之前的对话，第 ${i.cycle} 轮）`
      : resume ? `▶ ${i.assignee} 从「${PHASE_LABEL[(cur0.phase ?? cur0.resumeFrom ?? "do") as keyof typeof PHASE_LABEL]}」继续（由 ${by} 触发，仍是第 ${i.cycle} 轮）` : `▶ ${i.assignee} 开始执行（由 ${by} 触发），第 ${i.cycle} 轮`, task.id);
    this.emit("issue");
    return task;
  }

  /** 截图目录（由 index 注入），失败报告里给出可直接打开的路径 */
  shotDir: string | undefined;

  /** 每个运行已经转交到哪条留言（时间） */
  protected notesSeen = new Map<string, string>();

  // ---------- 按质量信号升级模型 ----------
  /** 把某种来源的结果写回对应的验收标准（评审判断、页面验收） */
  protected recordChecks(i: Issue, by: CheckResult["by"], pick: (c: PlanCriterion, k: number) => { pass: boolean; note: string } | null) {
    const checks = i.checks ?? [];
    if (!checks.length) return;
    const res = [...(i.checkResults ?? checks.map(() => null))];
    for (const [k, c] of checks.entries()) {
      const v = pick(c, k);
      if (v) res[k] = { status: v.pass ? "pass" : "fail", note: v.note, at: now(), by };
    }
    i.checkResults = res;
  }
  /** 这个完成事件仍属于工作项的最新主运行；旧运行晚到或已有新运行时不得再推进生命周期。 */
  private currentRunFinished(task: Task): boolean {
    // 多个任务常在同一毫秒创建，只按 created_at 排序无法区分新旧；lastIssueRun 使用 rowid 决胜。
    return this.store.lastIssueRun(task.issueId!)?.id === task.id;
  }
  protected async onRunFinished(task: Task) {
    const i = this.getIssue(task.issueId!);
    if (!i || !this.currentRunFinished(task)) return;
    this.nudges.delete(task.id);
    if (this.replacing.has(task.id) || i.humanBlock) { this.emit("issue"); return; }
    // Runtime 自身会避免重复 finish，但进程接管、手工恢复和未来其他事件入口不能依赖这一点。
    // 回执存在 SQLite 中：即便另一个 Work 实例或重启后的进程收到同一事件，也不会重复交付。
    if (!this.store.claimEvent("work.run-finished", task.id)) return;
    if (i.staged && task.agent==='planner') {
      const f=i.staged;
      if (f.planTask!==task.id || f.lane!=='plan' || i.status!=='in_progress' || i.linear?.hidden) return;
      const plan=task.status==='completed' && f.inputKey===planKey(i) ? readPlan(task.result,f.executionMode) : null;
      const rec=i.phases.findLast(r=>r.phase==='plan' && r.result==='active');
      f.reason=plan?.decision==='clarify' ? plan.question : !plan ? '规划没有有效结论或输入已变化，未派执行' : undefined;
      if (rec) {rec.endedAt=now();rec.result=plan?.decision==='ready'?'pass':plan?.decision==='clarify'?'blocked':'cancelled';rec.note=f.reason ?? planSummary(plan as NonNullable<typeof f.plan>);}
      i.phase=null;i.status='todo';
      if (plan?.decision==='ready') {f.plan=plan;f.lane='execute';f.planTries=0;i.resumeFrom='do';i.difficulty={level:plan.difficulty,reason:plan.reason,at:now()};}
      if (plan?.decision==='clarify') i.humanBlock={at:now(),reason:plan.question,kind:'clarify'};
      // 规划不合格（没有可执行结论 / 复杂单缺设计交接）就不下放。连续 3 次停下来要人补需求或设计，
      // 否则它会一直重规划：这里几乎都是需求没理解对，继续自动重试只会白烧模型。
      if (!plan && f.lane==='plan') {
        f.planTries=(f.planTries??0)+1;
        // 连续规划不出可执行结论：先升级模型重规划一次（计数清零重来）；升级过仍不行才停下要人补需求
        if (f.planTries>=3) {
          if (this.canBoost(i) && this.boost(i, `规划连续 ${f.planTries} 次没有可执行结论，升级模型重新规划`)) {
            f.planTries=0;
            this.addComment(i.id,'system','system',`🧭 规划连续 ${f.planTries+3} 次没有可执行结论，已升级模型重新规划一轮`);
          } else i.humanBlock={at:now(),reason:`规划连续 ${f.planTries} 次没有可执行的结论（复杂单缺设计交接或方案无法核验），已停下：请补充需求与设计后再重试`,kind:'clarify',summary:'规划连续未产出可执行方案，请补充需求或设计'};
        }
      }
      this.save(i);this.addComment(i.id,'planner','agent',f.reason ?? planSummary(f.plan!),task.id);this.emit('issue');
      if (f.plan) await this.startRun(i,'规划交接',{scanLocal:!!i.multica?.scanLocalStatus});
      return;
    }
    const key = this.key(i);
    if (task.status !== "failed") i.netRetries = 0;
    if (task.status === "completed" && i.lifecycleDone) {
      this.addComment(i.id, task.agent, "agent", task.result || "(无输出)", task.id);
      const p = this.proj(i.projectId);
      if (i.github && p?.sync.postDeliverable && this.canPush(p)) {
        if (this.github.available()) await this.github.comment(p.repo!.fullName, i.github.number, `**${task.agent} 交付：**\n\n${task.result ?? ""}`).catch(() => {});
        this.addComment(i.id, "system", "system", `↗ 交付内容已评论到 GitHub #${i.github.number}`);
      }
      if (i.linear && !i.linear.hidden && p?.linear?.postDeliverable && this.canPushLinear(p)) {
        await this.linear.comment(i.linear.id, `**${task.agent} 交付：**\n\n${task.result ?? ""}`).catch(() => {});
        this.addComment(i.id, "system", "system", `↗ 交付内容已评论到 Linear ${i.linear.identifier}`);
      }
      // 远端评论可能很慢。等待期间若已有人工返工、哨兵改派或新运行接管，旧快照不能覆盖它。
      const latest = this.getIssue(i.id);
      if (!latest || !this.currentRunFinished(task)) { this.emit("issue"); return; }
      if (latest.status === "in_progress") latest.status = "in_review";
      this.save(latest);
      await this.syncStatusRemote(latest);
      const beforeDeliver = this.getIssue(i.id);
      if (!beforeDeliver || !this.currentRunFinished(task)) { this.emit("issue"); return; }
      await this.afterDeliver(beforeDeliver);
      // 非本地交付：交付审核完就可以提测；本地交付要等合并后的页面验收通过（见 postMergeQa）
      const dvp = this.proj(latest.projectId);
      if (dvp && deliveryOf(dvp).mode !== "local" && this.getIssue(latest.id)?.status === "in_review") void this.linearHandoff(latest.id, "deliver");
    } else if (task.status === "failed" && i.session && /No conversation found|already in use|session.{0,20}not found/i.test(task.error ?? "") && i.assignee) {
      // 会话恢复本身失败（会话丢了 / ID 被占用）：换一个新会话，从当前阶段开头接着做
      i.session = null;
      this.save(i);
      this.addComment(i.id, "system", "system", `⟳ 之前的对话无法恢复（${(task.error ?? "").slice(0, 60)}），改为从「${PHASE_LABEL[i.phase ?? "understand"]}」阶段开头继续`, task.id);
      this.emit("issue");
      setTimeout(() => { const cur = this.getIssue(i.id); if (cur && !this.activeRun(cur.id)) void this.startRun(cur, "会话恢复", { resume: true }).catch(() => {}); }, 2000);
      return;
    } else if (task.status === "failed" && isTransientError(task.error) && (i.netRetries ?? 0) < 6 && i.assignee) {
      // 网络抖动（连不上模型服务、5xx、限流）：不算失败，工作目录与阶段进度都保留，退避后从中断的阶段接着跑。
      // 不改状态、不同步到 Linear / GitHub、不写「运行失败」，避免一次抖动把整张单打回待办。
      const n = i.netRetries ?? 0;
      const act = i.phases.findLast((r) => r.result === "active");
      // 阶段保持「进行中」：中断不是这个阶段的结论；phase 也不清空，续跑时接着同一个阶段、同一轮
      if (act) act.note = `网络异常，自动续跑中（第 ${n + 1} 次）`;
      i.netRetries = n + 1;
      this.save(i);
      const wait = backoffMs(n);
      this.addComment(i.id, "system", "system", `⟳ 网络异常（${(task.error ?? "").slice(0, 80)}），${wait} 秒后接着「${act ? PHASE_LABEL[act.phase] : "中断处"}」继续（第 ${n + 1} 次，保留之前的对话）`, task.id);
      this.emit("issue");
      setTimeout(() => {
        const cur = this.getIssue(i.id);
        if (cur && cur.status === "in_progress" && !this.activeRun(cur.id)) void this.startRun(cur, "网络重试", { resume: true }).catch(() => {});
      }, wait * 1000);
      return;
    } else {
      // 这次运行结束时，可能已经有新的一轮在跑了（哨兵重启阶段 = 先取消旧运行、立刻开新的）。
      // 这时手里的 i 是开始收尾前读到的旧快照，再写回去会把新运行刚设好的状态与阶段抹掉，
      // 工作项就会一边跑着一边显示「待办」，而且没有进行中的阶段，智能体汇报时会被拒。
      const newer = this.activeRun(i.id);
      const act = i.phases.findLast((r) => r.result === "active");
      // 测试阶段由 Hub 跑：运行在等结果时结束（智能体的工具调用超时、提前收工），测试本身没有结论，
      // 不能记成「测试失败」（12-01 OPS-379 就这样显示了一个没有原因的不通过）。记为中断；
      // 验收还在跑的，保留 qaRun，续跑时智能体重新汇报执行完成，直接接上这次验收的结果
      const qaLive = act?.phase === "test" && !!act.qaRun && ["queued", "running"].includes(this.qa?.run?.(act.qaRun)?.status ?? "");
      if (act?.phase === "test" && task.status !== "cancelled") {
        act.result = "cancelled"; act.endedAt = now();
        act.note ||= qaLive ? `运行在等验收结果时结束，验收 ${act.qaRun} 还在进行，续跑时接上它的结果` : `运行在等验收结果时结束（${(task.error ?? "智能体提前收工").slice(0, 120)}），续跑时重新验收`;
        if (qaLive) i.pendingQa = act.qaRun;
      } else if (act) { act.result = task.status === "cancelled" ? "cancelled" : "fail"; act.endedAt = now(); act.note ||= task.status === "cancelled" ? "已停止" : task.error ?? ""; }
      // 不是人主动停止的（运行失败、提前收工）：记下中断的阶段，重试时接着做，不消耗轮次
      if (task.status !== "cancelled" && act) i.resumeFrom = resumePoint(act.phase);
      if (task.status !== "cancelled" && act?.phase === "test") i.retest = true;
      i.phase = null;
      const quota = task.status === "failed" ? quotaReset(task.error) : null;
      const at = quota ? quota.toLocaleString("zh-CN", { hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
      const msg = task.status === "cancelled" ? "■ 运行已停止。可修改后重新运行。" : task.status === "completed" ? "✕ 智能体没有走完生命周期就结束了。可重新运行。"
        : quota ? `⏸ ${task.agent} 所用模型的额度用完了（${(task.error ?? "").slice(0, 160)}）。预计 ${at} 恢复，届时哨兵会从「${i.resumeFrom ? PHASE_LABEL[i.resumeFrom] ?? i.resumeFrom : "开头"}」自动继续，不消耗轮次；着急的话可以把这个智能体换个模型或底座后点重新运行。`
        : `✕ 运行失败：${task.error}。可修改后重新运行。`;
      this.addComment(i.id, "system", "system", msg, task.id);
      if (newer && newer.id !== task.id) { this.emit("issue"); return; } // 新的一轮已经在跑，不动状态与阶段
      if (i.status === "in_progress") i.status = "todo";
      this.save(i);
      await this.syncStatusRemote(i);
    }
    this.emit("run_finished", { key, status: task.status });
  }

  /** 本机可用内存（MB）；演示模式和非 Linux 返回 null = 不看内存。测试里可以替换 */
  memAvailable: () => number | null;
  memoryReason() {
    const a = this.memAvailable();
    return a == null ? null : memoryState(machineMemory().totalMb, a, this.settings.get().memoryPolicy).reason;
  }
  memoryLow(): boolean { return !!this.memoryReason(); }
  /** 已经提醒过的大进程：每个进程只提醒一次 */
  protected hogsNoted = new Set<number>();
  /** 已经发过 SIGTERM 的遗留进程（pid → 时间），下一轮还活着就 SIGKILL */
  protected reaped = new Map<number, number>();
  /** 最近一次 Hub 探到额度恢复的时间：在这之前因「余额不足」失败的运行不再等 */
  balanceOkAt = 0;
  /** 运行因额度失败时的预计恢复时间；余额不足的，探到额度恢复后立刻算恢复 */
  protected quotaOf(t: Task): Date | null {
    if (balanceExhausted(t.error) && this.balanceOkAt > Date.parse(t.updatedAt)) return null;
    return quotaReset(t.error, new Date(t.updatedAt));
  }
}
