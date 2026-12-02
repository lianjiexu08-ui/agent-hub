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
import { assessRequirement } from "../quality.ts";
import { priorityRank } from "../priority.ts";
import { devArea, pickDevRole } from "../roles.ts";
import { type Goal } from "../goals.ts";
import { type CheckResult, type PlanCriterion, type PlanScope } from "../breakdown.ts";
import { type Wait } from "../handoff.ts";
import type { HandoffRow } from "../db.ts";
import type { Notifier } from "../notify.ts";
import { type Settings } from "../settings.ts";
import { type GitHub } from "../github.ts";
import { type Linear, type LinearState } from "../linear.ts";
import type { Workspace } from "../workspace.ts";
import { backoffMs, isTransientError, quotaReset, balanceExhausted } from "../transient.ts";
import { existsSync } from "node:fs";
import { findLeftovers, reapLeftovers, findHogs, memAvailableMb, type Leftover } from "../reaper.ts";
import { type Onboard } from "../onboard.ts";
import { randomUUID } from "node:crypto";
export * from "./model.ts";
import { HOG_MB, ME, MEM_LOW_MB, PHASE_LABEL, PRIORITY_LABEL, STATUS_LABEL, TERMINAL, WorkError, deliveryOf, flowOf, modelLabel, now, reworkTotal} from "./model.ts";
import type      { Comment, Hold, Issue, Phase, Project, QAPort} from "./model.ts";

/**
 * Work 的核心：基础读写、交接记录、项目、工作项、执行与生命周期、交付。
 * 其余按领域拆在 src/work/ 下的子类里，一层继承一层，最外层的 Work 在 src/work.ts（对外接口不变）。
 * 成员用 protected 而不是 private：子类在别的文件里，private 跨不过去。
 */
export abstract class WorkCore {
  // —— 由上层子类实现、core 里要调用的方法（见 src/work.ts 的继承链） ——
  /** linear-sync.ts */
  protected abstract canPushLinear(p?: Project): boolean;
  protected abstract linearAutoAllows(i: Issue): boolean;
  protected abstract linearAutoOut(i: Issue): boolean;
  abstract linearAutoPass(id: string): Promise<number>;
  protected abstract pushLinearNew(i: Issue): Promise<string | null>;
  protected abstract pushLinearState(i: Issue): Promise<string | null>;
  /** goals.ts */
  protected abstract goalPaused(i: Issue): boolean;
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
  abstract budgetBlockedFor(i: Issue): string | null;
  abstract retryFailed(ref: string): Promise<boolean>;
  /** tools.ts（构造时调用） */
  protected abstract registerTools(): void;
  /** checks.ts */
  protected abstract reportPhase(task: Task, input: { phase: Phase; result: "pass" | "fail"; note: string }, signal: AbortSignal): Promise<string>;
  protected abstract afterDo(i: Issue, task: Task): Promise<string | null | { conflict: string[] }>;
  /** deliver.ts */
  protected abstract afterDeliver(i: Issue): Promise<void>;
  protected abstract missingPr(i: Issue): Promise<boolean>;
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
  /** 正在准备 worktree 的工作项，防止重复启动 */
  protected preparing = new Set<number>();
  /** 续跑提醒次数（按任务） */
  protected nudges = new Map<string, number>();

  constructor(store: Store, runtime: Runtime, deps: { notify: Notifier; settings: Settings; github: GitHub; linear: Linear; workspace: Workspace; simulate: boolean }) {
    this.store = store;
    this.runtime = runtime;
    this.notify = this.gateNotify(deps.notify);
    this.settings = deps.settings;
    this.github = deps.github;
    this.linear = deps.linear;
    this.workspace = deps.workspace;
    this.simulate = deps.simulate;
    this.memAvailable = deps.simulate ? () => null : memAvailableMb;
    runtime.events.on("event", (e: HubEvent) => {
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
      agentFor: (task, agent) => this.agentFor(task, agent),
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
  protected waitOf(issueId: number) {
    this.waitCache ??= new Map(this.store.handoffsOpen().map((h) => [h.issueId, h]));
    const h = this.waitCache.get(issueId);
    return h ? { to: h.to, owner: h.owner, code: h.code, reason: h.reason, since: h.at, due: h.due } : null;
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
  protected saveProj(p: Project) { this.store.docPut("projects", p.id, p); if (this.pin) this.pin.projs.delete(p.id); }
  /**
   * 一次读取（组装 /api/state、首页数据）期间固定住快照：不受 250ms 的过期时间影响，项目和运行记录也只查一次。
   * 机器忙的时候算几百张单的视图要好几秒，快照中途过期就会把一万多条评论重新解析好几遍（12-02 首页要等 25 秒）。
   * 期间有写入照常失效（save / addComment 会清掉快照）。
   */
  protected pin: { depth: number; projs: Map<string, Project | undefined>; runs: Map<number, Task[]>; cfg?: ReturnType<Settings["get"]> } | null = null;
  /** 只读用的设置：一次读取期间只解析一次（逐张单判断升级 / 小单时，每次都解析设置要几百毫秒） */
  protected cfg() { return this.pin ? (this.pin.cfg ??= this.settings.get()) : this.settings.get(); }
  reading<T>(fn: () => T): T {
    this.pin ??= { depth: 0, projs: new Map(), runs: new Map() };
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
  protected snap: { at: number; issues: Issue[]; comments: Map<number, Comment[]> } | null = null;
  protected snapshot() {
    const t = Date.now();
    if (this.snap && (this.pin || t - this.snap.at < 250)) return this.snap;
    const issues = this.store.docList<Issue>("issues");
    const comments = new Map<number, Comment[]>();
    for (const c of this.store.docList<Comment>("comments")) {
      const arr = comments.get(c.issueId);
      if (arr) arr.push(c); else comments.set(c.issueId, [c]);
    }
    this.snap = { at: t, issues, comments };
    return this.snap;
  }
  protected invalidate() { this.snap = null; this.waitCache = null; this.pin?.runs.clear(); }
  protected issues(): Issue[] { return this.snapshot().issues; }
  protected getIssue(id: number): Issue | undefined { return this.store.docGet<Issue>("issues", id); }
  protected save(i: Issue) { i.updatedAt = now(); this.store.docPut("issues", i.id, i); this.invalidate(); this.queueTrack(i.id); }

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
    this.invalidate();
    return c;
  }
  protected runsOf(issueId: number): Task[] {
    const hit = this.pin?.runs.get(issueId);
    if (hit) return hit;
    const runs = this.store.listTasks({ issueId, rootsOnly: true, limit: 200 }).reverse();
    this.pin?.runs.set(issueId, runs);
    return runs;
  }
  protected activeRun(issueId: number): Task | undefined { return this.runsOf(issueId).find((t) => !TERMINAL.has(t.status)); }

  /**
   * 工作项视图。
   * 列表场景（看板、/api/state）只给描述摘要：仓库导入的 issue 正文常有几 KB，
   * 几百个工作项全量下发会让每次刷新都传几 MB，拖慢整个页面。
   * 需要完整正文的地方（详情抽屉、智能体读取）传 full。
   */
  view(i: Issue, full = false) {
    const p = this.proj(i.projectId);
    const runs = this.runsOf(i.id);
    const kids = this.issues().filter((x) => x.parentId === i.id && x.status !== "canceled");
    const last = runs.at(-1);
    const q = assessRequirement(i);
    const body = i.description ?? "";
    const deps = (i.dependsOn ?? []).map((id) => this.getIssue(id)).filter((d): d is Issue => !!d)
      .map((d) => ({ key: this.key(d), title: d.title, status: d.status, met: this.depMet(d) }));
    return {
      ...i, key: this.key(i), hubKey: this.hubKey(i), projectName: p?.name ?? "", projectKey: p?.key ?? "",
      // 界面和目标统计还按这几个数读（一次通过率、冲突次数）
      ciFixes: reworkTotal(i, "ci"), mergeFixes: reworkTotal(i, "conflict"), seniorReviews: reworkTotal(i, "senior"),
      deps, waitingDeps: deps.some((d) => !d.met),
      live: this.liveOf(i, runs, deps),
      /** 正在进行时：此刻具体在做的那一步（会随运行刷新） */
      now: this.liveDetail(i, runs),
      description: full ? body : body.slice(0, 600),
      descriptionTruncated: !full && body.length > 600,
      descriptionLength: body.length,
      github: i.github && p?.repo ? { ...i.github, url: `https://github.com/${p.repo.fullName}/issues/${i.github.number}`, repo: p.repo.fullName } : null,
      pr: i.pr && p?.repo && !i.pr.local ? { ...i.pr, url: `https://github.com/${p.repo.fullName}/pull/${i.pr.number}` } : i.pr,
      comments: this.comments(i.id).filter((c) => c.kind !== "system").length,
      runs: runs.length, activeRuns: runs.filter((r) => !TERMINAL.has(r.status)).length, failStreak: this.failStreak(i, runs),
      /** 这张单的运行实际用过哪些模型；canBoost：还能按质量信号升级一次 */
      models: [...new Set(runs.map(modelLabel).filter(Boolean))], canBoost: this.canBoost(i),
      /** 现在在等谁（交接记录）：to 去向 · owner 具体是谁 · reason 原因 · since 从什么时候 · due 最晚什么时候该有结果 */
      wait: this.waitOf(i.id),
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
  protected abstract sourceOf(p?: Project): "github" | "linear" | "manual";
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
      runList: this.runsOf(i.id).reverse().map((r) => ({ id: r.id, agent: r.agent, status: r.status === "pending" ? "running" : r.status, startedAt: r.createdAt, error: r.error, cost: this.runCost(r) })),
    };
  }
  activity(limit = 20, projectId?: string) {
    const its = new Map(this.issues().map((i) => [i.id, i]));
    return this.store.docList<Comment>("comments").filter((c) => its.has(c.issueId) && (!projectId || its.get(c.issueId)!.projectId === projectId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit)
      .map((c) => ({ ...c, key: this.key(its.get(c.issueId)!), title: its.get(c.issueId)!.title }));
  }
  protected checkAssignee(name: string | null | undefined): string | null {
    if (!name) return null;
    if (!this.store.getAgent(name)) throw new WorkError(`智能体 ${name} 不存在`);
    return name;
  }

  async create(input: { projectId: string; title: string; description?: string; status?: string; priority?: number; assignee?: string | null; labels?: string[]; parent?: string | null; github?: boolean; linear?: boolean; hotfix?: boolean; dependsOn?: (string | number)[]; scope?: PlanScope; checks?: PlanCriterion[]; size?: number; goal?: { id: string; index: number } }, actor = ME): Promise<ReturnType<WorkCore["view"]>> {
    const p = this.proj(input.projectId);
    if (!p) throw new WorkError("请先选择项目");
    if (!input.title?.trim()) throw new WorkError("标题不能为空");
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
    if (i.status === "done" && before.status !== "done" && i.pr?.state === "open") await this.merge(i, actor).catch((e) => ch.push(`合并 PR 失败：${e.message}`));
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
  async run(ref: string | number) {
    const i = this.find(ref);
    if (!i.assignee) throw new WorkError("先指派一个智能体");
    if (this.activeRun(i.id)) throw new WorkError("已经在执行中", 409);
    const pending = this.depsPending(i);
    if (pending.length) throw new WorkError(`还在等依赖：${pending.map((d) => `${this.key(d)}「${d.title}」`).join("、")}。依赖完成（或 PR 合并）后会自动开始；要提前开始，先在工作项里移除依赖`);
    await this.startRun(i, ME);
  }
  stop(ref: string | number) { const r = this.activeRun(this.find(ref).id); if (r) this.runtime.cancel(r.id); }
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
    const out: { kind: string; issue: ReturnType<WorkCore["view"]>; text: string }[] = [];
    for (const i of this.issues().filter((x) => !projectId || x.projectId === projectId)) {
      const v = this.view(i);
      const leadOff = this.proj(i.projectId)?.lead.mode === "off";
      // 自动恢复两次仍然卡住、已交给人的：不管状态如何都要人看（负责人正在代为决定时除外）。
      // 放在「等提测」判断之前——已合并到本地的单卡住了，不能当成在等测试同学
      if (i.stuck && v.wait?.code === "stuck" && v.wait.to === "human") out.push({ kind: "stuck", issue: v, text: `卡住了：${i.stuck.reason}` });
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
    return this.finishing + ["pending", "running"].reduce((n, status) => n + this.store.listTasks({ status, limit: 1000 }).length, 0);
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
      if (await this.startRun(i, "预算恢复")) n++;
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
  /** 依赖算满足：已完成，或 PR 已合并（代码已进主干，后续工作可以基于它） */
  /**
   * 这张单此刻在发生什么（看板卡片上的状态标记）。不论在哪一列，只要有东西在动或在等，都要让人看得出来。
   * tone：run = 正在进行；wait = 在排队 / 等条件；need = 等人；fail = 出问题了
   */
  protected liveOf(i: Issue, runs: Task[], deps: { key: string; met: boolean }[]): { text: string; tone: "run" | "wait" | "need" | "fail"; title?: string } | null {
    const active = runs.filter((r) => !TERMINAL.has(r.status));
    const qa = this.qa?.runsFor(this.hubKey(i)).find((r) => r.status === "queued" || r.status === "running");
    if (active.length) {
      const queued = active.every((r) => r.status === "pending");
      if (queued) return { text: "排队中", tone: "wait", title: "并发已满，按优先级等待" };
      return { text: i.phase ? `${PHASE_LABEL[i.phase]}中` : "执行中", tone: "run" };
    }
    if (qa) return qa.status === "running" ? { text: "验收中", tone: "run" } : { text: "验收排队", tone: "wait", title: "共用测试环境，一次只跑一个" };
    if (i.hold?.kind === "budget" && i.status === "todo") return { text: "预算熔断", tone: "need", title: "预算已用完，暂不执行；在「设置 → 预算与安全」调整后自动继续" };
    if ((i.netRetries ?? 0) > 0 && i.status === "in_progress") return { text: "网络重试中", tone: "wait", title: "网络异常，稍后从中断的阶段继续" };
    const waiting = deps.filter((d) => !d.met);
    if (waiting.length && ["todo", "backlog"].includes(i.status)) return { text: "等依赖", tone: "wait", title: `等 ${waiting.map((d) => d.key).join("、")} 完成` };
    if (this.settings.get().paused && !this.activeRun(i.id) && i.status !== "done" && i.status !== "canceled" && i.status !== "backlog") return { text: "已暂停", tone: "wait", title: "Hub 暂停了流转，继续后接着推" };
    if (this.pauseStarts && i.assignee && i.status === "todo") return { text: "重启后开始", tone: "wait" };
    if (i.hold?.kind === "memory" && i.status === "todo") return { text: "等内存", tone: "wait", title: `本机可用内存不足 ${Math.round(MEM_LOW_MB / 1024)} GB，暂缓开新单，内存回来后自动开始` };
    if (i.hold?.kind === "slot" && i.status === "todo") return { text: "等名额", tone: "wait", title: `同时进行中的工作项已满（${this.settings.get().concurrency.issues} 个），有单结束就自动开始` };
    const last = runs.at(-1);
    const quota = i.status === "todo" && last?.status === "failed" ? quotaReset(last.error, new Date(last.updatedAt)) : null;
    if (quota && +quota > Date.now()) return { text: `等额度 ${quota.toTimeString().slice(0, 5)}`, tone: "wait", title: `模型额度用完，预计 ${quota.toLocaleString()} 恢复后自动继续` };
    // 被重启或网络抖动打断：不是这张单的问题，哨兵会自动续跑，别显示成「失败」
    if (i.status === "todo" && last?.status === "failed" && (/interrupted by service restart|服务重启/.test(last.error ?? "") || isTransientError(last.error)))
      return { text: "等待续跑", tone: "wait", title: `${(last.error ?? "").slice(0, 200)}。不是需求或代码的问题，哨兵会自动从中断的阶段继续` };
    if (i.status === "todo" && last?.status === "failed") return { text: "上次失败", tone: "fail", title: last.error ?? "" };
    // 正常结束却没走完生命周期（智能体提前收工）：哨兵会自动从中断的阶段重试
    if (i.status === "todo" && last?.status === "completed" && !i.lifecycleDone && i.assignee)
      return { text: "等待续跑", tone: "wait", title: `上次运行没有走完生命周期就结束了，哨兵会从「${PHASE_LABEL[(i.resumeFrom ?? "do") as keyof typeof PHASE_LABEL] ?? "中断处"}」自动重试` };
    if (i.status === "in_review" && this.waitingCi.has(i.id)) return { text: "等 CI", tone: "wait", title: `等 GitHub 上的 CI 跑完${i.pr?.ci?.pending?.length ? `（${i.pr.ci.pending.join("、")}）` : ""}，之后自动审核、合并` };
    if (i.status === "in_review" && this.seniorRunning.has(i.id)) return { text: "资深评审中", tone: "wait", title: `${this.settings.guard().reviewer?.agent ?? "资深评审"} 正在评审整个 PR，通过后自动合并` };
    if (i.status === "in_review" && i.pr?.guard && i.pr.state === "open") return { text: "等你确认合并", tone: "need", title: i.pr.guard };
    if (i.status === "in_review" && i.pr?.local === "local" && i.pr.state === "merged") return { text: "待提测", tone: "wait", title: "已合并本地开发分支，等人工提测" };
    if (i.status === "todo" && i.assignee && !last) return { text: "待开始", tone: "wait" };
    return null;
  }
  /**
   * 运行中的这张单此刻在做什么：取最深一层还在跑的任务（比如开发正在等 code-reviewer，就看 code-reviewer），
   * 读它对话记录里最后一步——调用了什么工具、或者最后说了什么。验收中的单看当前用例与最后一步浏览器操作。
   */
  protected liveDetail(i: Issue, runs: Task[]): { who: string; action: string; since: string; step?: string } | null {
    const root = runs.find((r) => !TERMINAL.has(r.status));
    const qa = this.qa?.runsFor(this.hubKey(i)).find((r) => r.status === "running") as
      { cases: { id: string; title: string; status: string | null; steps: { desc: string; cmd: string; at?: string }[] }[]; startedAt?: string } | undefined;
    if (!root && qa) {
      const n = qa.cases.findIndex((c) => c.status === "running");
      const c = qa.cases[n >= 0 ? n : 0];
      const st = c?.steps.filter((x) => x.at).at(-1);
      return { who: "tester", action: st ? describeTool(st.cmd.replace(/^browser /, "browser "), "") : "准备中", since: qa.startedAt ?? now(), step: c ? `用例 ${n + 1}/${qa.cases.length}：${c.title.slice(0, 40)}` : undefined };
    }
    if (!root) return null;
    // 最深一层还在跑的子任务
    let cur: Task = root;
    for (let d = 0; d < 5; d++) {
      const kid = this.store.listTasks({ parentId: cur.id, limit: 50 }).find((t) => !TERMINAL.has(t.status));
      if (!kid) break;
      cur = kid;
    }
    const msgs = this.store.getMessages(cur.id);
    let action = cur.status === "pending" ? "排队等待运行槽位" : "思考中";
    for (let k = msgs.length - 1; k >= 0 && k >= msgs.length - 4; k--) {
      const m = msgs[k];
      if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
      const blocks = m.content as { type: string; name?: string; input?: unknown; text?: string }[];
      const tool = blocks.filter((b) => b.type === "tool_use").at(-1);
      if (tool) { action = describeTool(tool.name ?? "", tool.input); break; }
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join(" ").trim();
      if (text) { action = text.replace(/\s+/g, " ").slice(0, 80); break; }
    }
    return { who: cur.agent, action, since: (i.phases.at(-1)?.startedAt) ?? root.createdAt, step: i.phase ? PHASE_LABEL[i.phase] : undefined };
  }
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
  async startRun(i: Issue, by: string, opts: { resume?: boolean; hops?: number } = {}): Promise<Task | null> {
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
    if (!opts.resume && limit > 0 && this.activeIssues().length >= limit && !this.activeRun(i.id))
      return held({ kind: "slot" }, `⏸ 同时进行中的工作项已满（${limit} 个），排队等名额，有单结束就自动开始`);
    // 内存不够：不再开新单，排队（续跑照常，做到一半的单不能卡在外面）
    if (!opts.resume && !this.activeRun(i.id) && this.memoryLow())
      return held({ kind: "memory" }, `⏸ 本机可用内存不足 ${Math.round(MEM_LOW_MB / 1024)} GB（现在 ${this.memAvailable()} MB），先不开新单，内存回来后自动开始`);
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
    // 上次因基础设施原因中断：从中断的阶段继续，不新开一轮（轮次只留给「评审不通过、重来」）
    let resume = !!opts.resume;
    if (!resume && i.resumeFrom && i.cycle > 0) {
      this.enterPhase(i, resumePoint(i.resumeFrom));
      resume = true;
    }
    i.resumeFrom = null;
    if (!resume || !i.phase) {
      i.cycle = (i.cycle ?? 0) + 1;
      i.lifecycleDone = false;
      this.enterPhase(i, "do");
    }
    // 旧流程留下的阶段（需求理解 / 计划 / 评审）：单会话流程里都在会话内完成，接着做就是「执行」
    else if (i.phase && i.phase !== "do" && i.phase !== "test") {
      const old = i.phases.findLast((r) => r.result === "active");
      if (old) { old.result = "cancelled"; old.endedAt = now(); old.note = old.note || "改为单会话流程"; }
      this.enterPhase(i, "do");
    }
    i.status = "in_progress";
    this.save(i);
    // 状态变了就同步（Linear 上会显示为 Started）；失败只记录，不影响执行
    await this.syncStatusRemote(i).catch(() => []);
    // 先准备好 worktree 再启动：CLI 底座以 worktree 为工作目录，目录不存在会直接启动失败
    if (this.workspace.enabledFor(this.proj(i.projectId), this.store.getAgent(i.assignee!))) {
      if (this.preparing.has(i.id)) return null;
      this.preparing.add(i.id);
      this.emit("issue");
      try {
        await this.workspace.prepare(this.proj(i.projectId)!, this.hubKey(i));
      } catch (e) {
        const cur = this.getIssue(i.id)!;
        const act = cur.phases.findLast((r) => r.result === "active");
        if (act) { act.result = "fail"; act.endedAt = now(); act.note = "准备工作目录失败"; }
        cur.phase = null;
        if (cur.status === "in_progress") cur.status = "todo";
        this.save(cur);
        await this.syncStatusRemote(cur).catch(() => []);
        this.addComment(i.id, "system", "system", `✕ 准备工作目录失败，未开始执行：${(e as Error).message}`);
        this.emit("issue");
        return null;
      } finally {
        this.preparing.delete(i.id);
      }
    }
    const cur0 = this.getIssue(i.id) ?? i;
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
    if (!resume) void this.linearHandoff(i.id, "start");
    this.addComment(i.id, "system", "system", continuing && carry && !resume ? `▶ ${i.assignee} 开始第 ${i.cycle} 轮（由 ${by} 触发，接着上一轮的对话，先说明上一轮错在哪）`
      : continuing ? `▶ ${i.assignee} 接着上次的进度继续「${PHASE_LABEL[(cur0.phase ?? cur0.resumeFrom ?? "do") as keyof typeof PHASE_LABEL]}」（由 ${by} 触发，保留之前的对话，第 ${i.cycle} 轮）`
      : resume ? `▶ ${i.assignee} 从「${PHASE_LABEL[(cur0.phase ?? cur0.resumeFrom ?? "do") as keyof typeof PHASE_LABEL]}」继续（由 ${by} 触发，仍是第 ${i.cycle} 轮）` : `▶ ${i.assignee} 开始执行（由 ${by} 触发），第 ${i.cycle} 轮`, task.id);
    this.emit("issue");
    return task;
  }

  /** 截图目录（由 index 注入），失败报告里给出可直接打开的路径 */
  shotDir: string | undefined;
  /** 这张单历次测试不通过的完整记录（按时间顺序） */
  protected testFailures(i: Issue): { cycle: number; run: string; report: string }[] {
    return i.phases.filter((r) => r.phase === "test" && r.result === "fail" && r.qaRun)
      .map((r) => ({ cycle: r.cycle, run: r.qaRun!, report: this.qa?.failureReport?.(r.qaRun!, this.shotDir) || r.note }));
  }

  /** 带着原对话续跑时发的那一句：不重复整份需求，提醒它接着做、别重来 */
  /** 新的一轮、接着原会话：说清上一轮为什么没通过，要求先指出错在哪再动手（会话可能被压缩过，原因要随消息带上） */
  protected newRoundInput(i: Issue): string {
    const prevCycle = i.cycle - 1;
    const fail = i.phases.filter((r) => r.cycle === prevCycle && r.result === "fail").at(-1);
    const tf = this.testFailures(i).filter((x) => x.cycle === prevCycle).at(-1);
    const notes = this.comments(i.id).filter((c) => (c.kind === "user" || c.kind === "lead") && c.createdAt >= (i.phases.find((r) => r.cycle === prevCycle)?.startedAt ?? "")).slice(-3);
    return [
      `${this.key(i)} 开始第 ${i.cycle} 轮。上一轮（第 ${prevCycle} 轮）没有通过${fail ? `，卡在「${PHASE_LABEL[fail.phase]}」：${fail.note}` : "。"}`,
      tf ? `\n上一轮最后一次验收的完整记录：\n${tf.report.slice(0, 6000)}` : "",
      notes.length ? `\n这期间的意见：\n${notes.map((c) => `[${c.author}] ${c.body.slice(0, 1500)}`).join("\n\n")}` : "",
      "\n先用两三句话说明：上一轮错在哪、这一轮打算怎么改（不要重复上一轮已经证明不行的做法）。然后按「单会话交付流程」重新走一遍，做完调用 report_phase(phase=\"do\")。工作目录里上一轮的改动都还在，按需要保留或修改。",
    ].filter(Boolean).join("\n");
  }
  protected continueInput(i: Issue): string {
    if (i.retest && (i.phase ?? i.resumeFrom) === "do") return [
      `（上次运行在等 Hub 对 ${this.key(i)} 的验收结果时中断了（服务重启或工具调用超时），不是你的问题。上面是你之前的完整过程，工作目录里的改动都还在。）`,
      "测试阶段由 Hub 执行（验收队列），不由你汇报。请确认改动都已提交、工作区干净后，直接再调用一次 report_phase(phase=\"do\")，Hub 会重新跑验收并告诉你结果；单独调用它、超时设 1 小时（如 // @options: {\"timeout_ms\":3600000}）；验收还在进行的话 Hub 会直接接上，不会重测。不要重做执行阶段，也不要自己测试或汇报测试阶段。",
    ].join("\n");
    return [
      `（运行被中断了——网络异常或服务重启，不是你的问题。上面是你之前的完整过程，工作目录里的改动都还在。）`,
      `请接着做 ${this.key(i)}：先看一眼工作目录现状确认做到哪了，然后从中断的地方继续，不要重做已经完成的步骤。`,
      "全部做完后照常调用 report_phase(phase=\"do\") 汇报。",
      // 正在返工：把最近一次测试失败的完整记录再给一遍（之前可能只拿到了一句总结）
      ...(i.phase === "do" ? (() => { const f = this.testFailures(i).filter((x) => x.cycle === i.cycle).at(-1); return f ? ["", "这次返工要解决的测试失败（完整记录）：", f.report] : []; })() : []),
    ].join("\n");
  }
  /** 每个运行已经转交到哪条留言（时间） */
  protected notesSeen = new Map<string, string>();
  /**
   * 运行期间新来的人工 / 负责人留言：智能体每次调用 Hub 工具时附在结果后面。
   * 否则留言只在下次运行开始时才看得到——正在跑的智能体会按过时的指示一路做完。
   */
  protected newNotes(task: Task): string {
    if (task.issueId == null || task.parentId !== null) return "";
    const since = this.notesSeen.get(task.id) ?? task.createdAt;
    const fresh = this.comments(task.issueId).filter((c) => (c.kind === "user" || c.kind === "lead") && c.author !== task.agent && c.createdAt > since);
    if (!fresh.length) return "";
    this.notesSeen.set(task.id, fresh.at(-1)!.createdAt);
    return `\n\n---\n📨 你运行期间工作项里有新留言，请据此调整接下来的做法（与之前的指示冲突时以这里为准）：\n${fresh.map((c) => `[${c.author}] ${c.body.slice(0, 2000)}`).join("\n\n")}`;
  }
  /**
   * CLI 底座询问这次运行用哪个会话。agent 是这次实际用的底座和模型（兜底时与智能体自己的配置不同）。
   * 同一个底座：用主会话（同底座换模型也能续）。兜底到别的底座：用这张单在那个底座上的会话，没有就开一个并记下；
   * 新开的会话没有之前的过程，preamble 给它补上完整的任务背景。
   */
  sessionFor(task: Task, agent?: Pick<Agent, "runtime" | "cliModel">): { id: string; resume: boolean; preamble?: string } | null {
    if (task.issueId == null || task.parentId !== null || task.source !== "issue") return null;
    const i = this.getIssue(task.issueId);
    const s = i?.session;
    if (!i || !s || s.agent !== task.agent || (s.rt && s.rt !== this.rtOf(task.agent, i))) return null;
    const own = (s.rt || this.rtOf(task.agent, i)).split(" ")[0];
    const rt = agent?.runtime ?? own;
    if (rt === own) return { id: s.id, resume: s.started };
    const alts = i.altSessions ?? {};
    let a: (typeof alts)[string] | undefined = alts[rt];
    if (a && (a.agent !== task.agent || a.cycle !== s.cycle)) a = undefined;
    a ??= { id: randomUUID(), started: false, agent: task.agent, cycle: s.cycle, usedAt: now() };
    a.usedAt = now();
    i.altSessions = { ...Object.fromEntries(Object.entries(alts).filter(([, x]) => x.cycle === s.cycle)), [rt]: a };
    this.save(i);
    // 新会话：这次的输入如果是「接着做」的续跑提示，它看不懂，前面补上完整的任务背景
    // 续上旧会话：它不知道期间在主底座上又做了什么，提醒先看工作目录现状
    const preamble = !a.started
      ? (s.continuing ? `${this.buildInput(i, true)}\n\n---\n（你是接手的：之前这张单由同一个角色在另一个模型上做，上面是任务背景。工作目录里已有之前的改动，先看 git log 和 git status 确认做到哪了，再按下面的提示继续。）` : undefined)
      : "（这张单在你上次之后，又在别的模型上继续做过。工作目录以现在为准：先看 git log 和 git status 确认现状，再接着做。）";
    return { id: a.id, resume: a.started, ...(preamble ? { preamble } : {}) };
  }
  /** 智能体当前的底座与模型（用来判断旧会话还能不能接上） */
  protected rtOf(agent: string, i?: Issue): string {
    const a = this.store.getAgent(agent);
    const b = i?.boost ? this.boostTarget(agent) : null;
    return b ? `${b.runtime} ${b.model}`.trim() : a ? `${a.runtime ?? ""} ${a.cliModel ?? ""}`.trim() : "";
  }

  // ---------- 按质量信号升级模型 ----------
  /** 升级后用的底座和模型；没开、底座没配置、或智能体本来就在用它时返回 null */
  protected boostTarget(agent: string | null | undefined): { runtime: string; model: string } | null {
    const S = this.cfg(), E = S.escalation, a = agent ? this.store.getAgent(agent) : null;
    if (!a || !E?.on || !E.runtime || !S.runtimes[E.runtime]?.template) return null;
    if ((a.runtime ?? "builtin") === E.runtime && (a.cliModel ?? "") === (E.model ?? "")) return null;
    return { runtime: E.runtime, model: E.model ?? "" };
  }
  /** 运行开始时：已升级的工作项，负责它的智能体换用升级模型（只换底座和模型，角色、提示词、技能不变） */
  protected agentFor(task: Task, agent: Agent): Agent | null {
    if (task.issueId == null || task.parentId !== null || task.source !== "issue") return null;
    const i = this.getIssue(task.issueId);
    if (!i) return null;
    if (i.boost) {
      const b = this.boostTarget(agent.name);
      return b ? { ...agent, runtime: b.runtime, cliModel: b.model } : null;
    }
    // 小单分流：只换开发的模型，返工满次数后照常升级回强模型
    const sm = i.assignee === agent.name ? this.smallTarget(i) : null;
    return sm ? { ...agent, runtime: sm.runtime, cliModel: sm.model } : null;
  }
  /**
   * 拆单建的小单改用便宜模型：难的部分（读代码、划范围、定检查方式）拆单时已经由强模型做完，
   * 剩下的是在划定的文件里按标准改代码，做错了命令 / 测试检查会拦下来。
   * 条件：有范围和检查方式、每条标准都是命令或测试、预计行数不超过上限、不是前端（页面要人眼判断）
   */
  smallTarget(i: Issue): { runtime: string; model: string } | null {
    const S = this.cfg(), T = S.smallTickets;
    if (!T?.on || !T.runtime || !S.runtimes[T.runtime]?.template) return null;
    if (!i.scope || !i.checks?.length || !i.size || i.size > (T.maxLines || 300)) return null;
    if (!i.checks.every((c) => c.check === "cmd" || c.check === "test")) return null;
    if (i.assignee === "frontend-dev" || devArea(i) === "frontend-dev") return null;
    return { runtime: T.runtime, model: T.model ?? "" };
  }
  /** 测试 / 评审未通过、CI 修复、资深评审退回，合计返工了几次 */
  protected reworks(i: Issue) {
    const tests = i.phases.filter((r) => r.result === "fail" && (r.phase === "test" || r.phase === "review")).length;
    const ci = reworkTotal(i, "ci"), senior = reworkTotal(i, "senior");
    return { tests, ci, senior, total: tests + ci + senior };
  }
  /** 还能不能升级（没升级过，且设置里有可用的升级模型） */
  canBoost(i: Issue) { return !i.boost && !!this.boostFor(i); }
  /** 这张单升级后用什么：设置里的升级模型；小单的升级模型和智能体自己的一样时，升级就是回到智能体自己的模型 */
  protected boostFor(i: Issue): { runtime: string; model: string } | null {
    const b = this.boostTarget(i.assignee);
    if (b) return b;
    const a = this.smallTarget(i) && i.assignee ? this.store.getAgent(i.assignee) : null;
    return a ? { runtime: a.runtime ?? "builtin", model: a.cliModel ?? "" } : null;
  }
  /** 标记升级并留言；调用方负责保存。返回是否真的升级了 */
  protected boost(i: Issue, reason: string): boolean {
    const b = this.boostFor(i);
    if (i.boost || !b) return false;
    const to = `${b.runtime}${b.model ? ` ${b.model}` : ""}`;
    i.boost = { at: now(), reason, to };
    this.addComment(i.id, "system", "system", `⬆ ${reason}，这张单之后改由 ${to} 接手（仍是 ${i.assignee} 的角色和技能，只换模型）`);
    return true;
  }
  /** 每次开始运行前看一眼质量信号：返工次数到了、或连续没跑完，就升级 */
  protected maybeBoost(i: Issue) {
    if (!this.canBoost(i)) return;
    const r = this.reworks(i), need = Math.max(1, this.settings.get().escalation.reworks || 2);
    if (r.total >= need) {
      const parts = [r.tests ? `检查未通过 ${r.tests} 次` : "", r.ci ? `CI 修复 ${r.ci} 次` : "", r.senior ? `资深评审退回 ${r.senior} 次` : ""].filter(Boolean);
      this.boost(i, `已经返工 ${r.total} 次（${parts.join("、")}）`);
    } else if (this.failStreak(i) >= 2) this.boost(i, `连续 ${this.failStreak(i)} 次运行没有跑完`);
  }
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
  protected async onRunFinished(task: Task) {
    const i = this.getIssue(task.issueId!);
    if (!i) return;
    this.nudges.delete(task.id);
    const key = this.key(i);
    if (task.status !== "failed") i.netRetries = 0;
    if (task.status === "completed" && i.lifecycleDone) {
      this.addComment(i.id, task.agent, "agent", task.result || "(无输出)", task.id);
      const p = this.proj(i.projectId);
      if (i.github && p?.sync.postDeliverable && this.canPush(p)) {
        if (this.github.available()) await this.github.comment(p.repo!.fullName, i.github.number, `**${task.agent} 交付：**\n\n${task.result ?? ""}`).catch(() => {});
        this.addComment(i.id, "system", "system", `↗ 交付内容已评论到 GitHub #${i.github.number}`);
      }
      if (i.linear && p?.linear?.postDeliverable && this.canPushLinear(p)) {
        await this.linear.comment(i.linear.id, `**${task.agent} 交付：**\n\n${task.result ?? ""}`).catch(() => {});
        this.addComment(i.id, "system", "system", `↗ 交付内容已评论到 Linear ${i.linear.identifier}`);
      }
      if (i.status === "in_progress") i.status = "in_review";
      this.save(i);
      await this.syncStatusRemote(i);
      await this.afterDeliver(i);
      // 非本地交付：交付审核完就可以提测；本地交付要等合并后的页面验收通过（见 postMergeQa）
      const dvp = this.proj(i.projectId);
      if (dvp && deliveryOf(dvp).mode !== "local" && this.getIssue(i.id)?.status === "in_review") void this.linearHandoff(i.id, "deliver");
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
  /** 可用内存低于 MEM_LOW_MB：不开新运行 */
  memoryLow(): boolean { const a = this.memAvailable(); return a != null && a < MEM_LOW_MB; }
  /** 已经提醒过的大进程：每个进程只提醒一次 */
  protected hogsNoted = new Set<number>();
  /**
   * 哨兵每轮调用：智能体还在跑、它拉起的某个进程超过 HOG_MB 的，在工作项里提醒一次（智能体下次读评论能看到），
   * 不结束它——可能是确实需要的大任务。整机内存紧张时靠「不开新单」兜底（memoryLow）
   */
  noteHogs(find: typeof findHogs = findHogs): Leftover[] {
    const list = find((id) => { const t = this.store.getTask(id); return !!t && !TERMINAL.has(t.status); }, HOG_MB);
    const alive = new Set(list.map((x) => x.pid));
    for (const pid of this.hogsNoted) if (!alive.has(pid)) this.hogsNoted.delete(pid);
    const fresh = list.filter((x) => !this.hogsNoted.has(x.pid));
    for (const x of fresh) {
      this.hogsNoted.add(x.pid);
      const t = this.store.getTask(x.taskId);
      const root = t?.parentId ? this.store.getTask(t.rootId) ?? t : t;
      if (root?.issueId == null) continue;
      this.addComment(root.issueId, "system", "system", `⚠ ${t?.agent ?? "智能体"} 拉起的进程占了 ${x.rssMb} MB 内存（超过 ${Math.round(HOG_MB / 1024)} GB）：\n- \`${x.cmd.slice(0, 160)}\`\n本机所有工作项共用内存。如果不是确实需要，只跑和改动相关的测试文件，不要用 \`--root /\` 或扫整个仓库的命令。Hub 不会结束它。`);
    }
    return fresh;
  }
  /** 已经发过 SIGTERM 的遗留进程（pid → 时间），下一轮还活着就 SIGKILL */
  protected reaped = new Map<number, number>();
  /**
   * 哨兵每轮调用：结束智能体运行完留下的进程（自测起的 nuxt dev、vitest、浏览器……）。
   * 认 HUB_TASK_ID 环境变量，任务结束超过 1 分钟还活着的才动。详见 reaper.ts
   */
  reapLeftovers(): Leftover[] {
    const list = findLeftovers((id) => {
      const t = this.store.getTask(id);
      return t && TERMINAL.has(t.status) ? Date.parse(t.updatedAt) : null;
    });
    const done = reapLeftovers(list, this.reaped);
    // 首次结束的才留言（SIGKILL 补刀不重复说），按工作项归拢
    const fresh = done.filter((x) => this.reaped.get(x.pid) === undefined || Date.now() - this.reaped.get(x.pid)! < 5_000);
    const byIssue = new Map<number, Leftover[]>();
    for (const x of fresh) {
      const t = this.store.getTask(x.taskId);
      const root = t?.parentId ? this.store.getTask(t.rootId) ?? t : t;
      if (root?.issueId != null) byIssue.set(root.issueId, [...(byIssue.get(root.issueId) ?? []), x]);
    }
    for (const [id, xs] of byIssue) {
      const big = xs.filter((x) => x.rssMb >= 50).sort((a, b) => b.rssMb - a.rssMb);
      const mb = xs.reduce((n, x) => n + x.rssMb, 0);
      this.addComment(id, "system", "system", `🧹 回收了智能体运行结束后留下的 ${xs.length} 个进程（约 ${mb} MB）${big.length ? `：\n${big.slice(0, 5).map((x) => `- \`${x.cmd.slice(0, 120)}\`（${x.rssMb} MB）`).join("\n")}` : ""}\n自己起的开发服务、测试用完请关掉。`);
    }
    return done;
  }
  /** 最近一次 Hub 探到额度恢复的时间：在这之前因「余额不足」失败的运行不再等 */
  balanceOkAt = 0;
  /** 运行因额度失败时的预计恢复时间；余额不足的，探到额度恢复后立刻算恢复 */
  protected quotaOf(t: Task): Date | null {
    if (balanceExhausted(t.error) && this.balanceOkAt > Date.parse(t.updatedAt)) return null;
    return quotaReset(t.error, new Date(t.updatedAt));
  }
}

/** 单会话流程里 Hub 这边固定的约定（步骤本身写在技能 single-session-delivery 里，可以在界面上改） */
export const FLOW_SKILL = "single-session-delivery";
/** 本机所有工作项共用 8 核 / 32 GB：自测的跑法要收着点（12-02 OPS-497 vitest --root / 吃到 7 GB，整机卡死） */
export const RESOURCE_RULES = `## 本机资源（多张单共用一台机器）
- 只跑和改动相关的测试文件（如 \`vitest run path/to/x.test.ts\`），不要跑全量，**不要用 \`--root /\`** 或任何扫整个文件系统 / 整个仓库的命令。全量测试交给 Hub 的验收。
- 不要为了自测起开发服务（nuxt dev / vite）；确实要起，用完立刻关掉。
- 本机内存紧张时 Hub 会暂缓开新单；单个进程超过 4 GB 会在工作项里提醒。`;
export const SINGLE_GUIDE = `## 和 Hub 的约定（单会话流程）
- 五个步骤都在这一个会话里由你完成。不要调用 report_phase 汇报 understand、plan、review——Hub 只在你全部做完时接手。
- 全部确认后调用 report_phase(phase="do")，note 里逐条写明每条验收标准是怎么验证的。Hub 会提交代码并跑项目的验证命令，结果作为这次调用的返回告诉你。**这次调用会一直等到检查结束**：单独调用它，不要和别的工具放在一起，超时设 1 小时（如 // @options: {"timeout_ms":3600000}）。
- 检查通过就结束，输出最终交付内容（改了什么、怎么验证的、做了哪些假设）；没通过就按返回的失败输出改，改完再调用一次。
- 描述里每条验收标准后面写了检查方式（拆单时定的）：「命令」Hub 会在工作目录里原样执行，退出码 0 才算过；「测试」要按给的文件和用例名写，Hub 会核对它存在并跑验证命令；「页面操作」合并后由页面验收执行；「评审判断」由合并前的独立评审逐条判断。汇报前按这些方式自己先过一遍。
- 不要把实现、测试或评审委托给别的智能体（code-reviewer、security-auditor、tester 等）：合并前 Hub 会安排一次独立评审，重复评审只是多花钱。
- 没有人看着这次运行：需要别人拍板时调用 ask_lead 当场拿答复，不要停下来等人。

${RESOURCE_RULES}`;

/** 智能体最后一句话是在等别人（决定 / 批准 / 确认 / 提供数据 / 回复）：这种停下来不是没干完，是在等人 */
export const WAITING_FOR_SOMEONE = /(请|需要|等待?|待)[^。\n]{0,24}(负责人|人|你|需求方|管理员|授权|谁)?[^。\n]{0,12}(决定|拍板|批准|确认|回复|答复|回填|提供|指定|授权)|谁能提供|收到[^。\n]{0,20}(批准|决定|证据|数据|答复)前|(仍|尚|还)(无|没有)[^。\n]{0,8}(答复|回复|决定|批准)|决策请求/;
/** 中断后从哪个阶段继续：测试阶段由「执行」完成时的汇报触发，所以回到执行（代码已在，确认后重新汇报即可） */
const resumePoint = (_p: Phase): Phase => "do";
/** 读 CI 失败的原因，给人看的说法 */
export function ciReadError(e: unknown): string {
  const m = (e as Error)?.message ?? String(e);
  if (/→ (403|404)/.test(m)) return "GitHub 令牌没有读取 CI 的权限：细粒度令牌需要勾选 Actions（Read）";
  return m.slice(0, 160);
}
/** GitHub 合并接口的冲突：405 Pull Request is not mergeable */
/** 同步主干后 CI 没过：多半是和别的工作项的改动合在一起出了问题，交回开发修 */
export class CiAfterSync extends Error {
  failed: string[];
  constructor(failed: string[]) { super(`把最新主干合进 PR 后 CI 未通过（${failed.join("、")}）`); this.failed = failed; }
}
export function isMergeConflict(e: unknown): boolean { return /→ 405|not mergeable|merge conflict/i.test((e as Error)?.message ?? ""); }
export function globMatch(glob: string, path: string): boolean {
  const re = new RegExp("^" + glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "§").replace(/\*/g, "[^/]*").replace(/§/g, ".*") + "$");
  return re.test(path);
}

/** 把一次工具调用翻译成人能看懂的一句话 */
export function describeTool(name: string, input: unknown): string {
  const a = (input ?? {}) as Record<string, unknown>;
  const n = name.replace(/^mcp__[^_]+__/, "").toLowerCase();
  const str = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
  const short = (v: unknown, k = 70) => { const t = str(v); return t.length > k ? t.slice(0, k) + "…" : t; };
  const file = (v: unknown) => str(v).split("/").slice(-2).join("/");
  if (n.startsWith("browser ")) return `浏览器：${short(name.slice(8), 60)}`;
  if (n === "browser") return `浏览器：${short(a.command, 60)}`;
  if (["bash", "run_command", "shell", "exec"].includes(n)) return `运行 ${short(a.command ?? a.cmd)}`;
  if (["read", "read_file", "view"].includes(n)) return `读 ${file(a.file_path ?? a.path)}`;
  if (["edit", "multiedit", "str_replace", "write", "write_file", "create"].includes(n)) return `改 ${file(a.file_path ?? a.path)}`;
  if (["grep", "search_repo", "glob", "find", "ls", "list_files"].includes(n)) return `查找 ${short(a.pattern ?? a.query ?? a.path, 50)}`;
  if (n === "report_phase") return `汇报「${str(a.phase)}」阶段${a.result === "fail" ? "（不通过）" : ""}`;
  if (n === "report_case") return `汇报用例 ${str(a.case_id)}：${a.status === "passed" ? "通过" : "未通过"}`;
  if (n === "call_agent") return `请 ${str(a.agent)} 协助`;
  if (["task", "agent", "subagent"].includes(n)) return `派子代理：${short(a.description ?? a.prompt, 50)}`;
  if (n === "load_skill") return `加载技能 ${str(a.id ?? a.skill)}`;
  if (["webfetch", "web_fetch", "websearch", "web_search"].includes(n)) return `查资料 ${short(a.url ?? a.query, 50)}`;
  if (n === "todowrite") return "更新待办清单";
  return `调用 ${name}`;
}

/**
 * 从需求理解阶段的汇报里取出验收标准：优先取「验收标准」小节下的条目，没有小节时取所有列表项。
 * 只保留像标准的句子（不太短、不是问题），最多 8 条。
 */
export function pickCriteria(note: string): string[] {
  const lines = note.split("\n").map((l) => l.trim());
  const at = lines.findIndex((l) => /验收(标准|条件)|acceptance/i.test(l));
  const scope = at >= 0 ? lines.slice(at + 1) : lines;
  const out: string[] = [];
  for (const l of scope) {
    if (at >= 0 && out.length && /^(#|【|\*\*)/.test(l) && !/^[-*•]|^\d+[.)、]/.test(l)) break; // 下一个小节
    const m = l.match(/^(?:[-*•]|\d+[.)、])\s*(.+)$/);
    if (!m) continue;
    const t = m[1].replace(/\*\*/g, "").trim();
    if (t.length < 6 || /[?？]$/.test(t)) continue;
    out.push(t.slice(0, 200));
    if (out.length >= 8) break;
  }
  return out;
}
