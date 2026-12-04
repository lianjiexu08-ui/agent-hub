/**
 * 工作项服务的数据模型：工作项、项目、负责人、交付等类型，以及不依赖实例的常量和小函数。
 * 从 core.ts 原样搬出（只搬不改），core.ts 照旧 export * 出去，别处的导入路径不变。
 */
import type { WorkCore } from "./core.ts";
import { type CheckResult, type PlanCriterion, type PlanScope } from "../breakdown.ts";
import { type CiStatus } from "../github.ts";
import { quotaReset } from "../transient.ts";
import { externalFollowUpReason, requestsRemoteDelivery } from '../../public/assets/board-policy.js';
export { quotaReset, requestsRemoteDelivery, externalFollowUpReason };

export const PHASES = ["understand", "plan", "do", "test", "review"] as const;
export type Phase = (typeof PHASES)[number];
export type HoldKind = "slot" | "memory" | "budget" | "restart" | "deps" | "files";
/** 开工被拦下：since 是开始等的时间；deps / files 的 on 是挡着它的单，files 还带被占的文件 */
export interface Hold { kind: HoldKind; since: string; on?: string[]; files?: string[] }
/** 旧数据：5 个标记折成 hold（只在启动时做一次） */
export function migrateHold(i: Record<string, unknown> & { hold?: Hold | null }): boolean {
  const old = ["budgetHold", "waitingSlot", "waitingRestart", "waitingDeps", "waitingFiles"];
  if (!old.some((k) => k in i)) return false;
  const wf = i.waitingFiles as { on: string[]; files: string[] } | null | undefined;
  i.hold ??= i.budgetHold ? { kind: "budget", since: "" } : i.waitingRestart ? { kind: "restart", since: "" } : wf ? { kind: "files", since: "", on: wf.on, files: wf.files }
    : i.waitingDeps ? { kind: "deps", since: "" } : i.waitingSlot ? { kind: "slot", since: "" } : null;
  for (const k of old) delete i[k];
  return true;
}
export type ReworkKind = "ci" | "conflict" | "senior" | "no-pr";
export interface ReworkEntry { kind: ReworkKind; at: string; by?: string; /** 人重新放行：这之前的不再算进自动处理上限 */ reset?: boolean }
/** 这类返工自动处理了几次（最近一次 reset 之后） */
export function reworkCount(i: { reworkLog?: ReworkEntry[] }, kind: ReworkKind): number {
  let n = 0;
  for (const e of i.reworkLog ?? []) if (e.kind === kind) n = e.reset ? 0 : n + 1;
  return n;
}
/** 这类返工一共发生过几次（统计用，不管 reset） */
export function reworkTotal(i: { reworkLog?: ReworkEntry[] }, kind: ReworkKind): number {
  return (i.reworkLog ?? []).filter((e) => e.kind === kind && !e.reset).length;
}
/** 记一次返工；返回记完之后的次数 */
export function addRework(i: { reworkLog?: ReworkEntry[] }, kind: ReworkKind, by?: string): number {
  i.reworkLog = [...(i.reworkLog ?? []), { kind, at: new Date().toISOString(), ...(by ? { by } : {}) }];
  return reworkCount(i, kind);
}
/** 旧数据：四个独立计数器折成返工记录（只在启动时做一次，之后字段就没了） */
export function migrateReworks(i: Record<string, unknown> & { reworkLog?: ReworkEntry[] }): boolean {
  const old: [string, ReworkKind][] = [["ciFixes", "ci"], ["mergeFixes", "conflict"], ["seniorReviews", "senior"], ["missingPrFixes", "no-pr"]];
  let changed = false;
  for (const [f, kind] of old) {
    const n = Number(i[f]) || 0;
    if (f in i) { delete i[f]; changed = true; }
    for (let k = 0; k < n; k++) i.reworkLog = [...(i.reworkLog ?? []), { kind, at: "" }];
  }
  return changed;
}
export const PHASE_LABEL: Record<string, string> = { understand: "需求理解", plan: "计划", do: "执行", test: "检查", review: "评审" };
export const STATUS_LABEL: Record<string, string> = { backlog: "待规划", todo: "待办", in_progress: "进行中", in_review: "待审核", done: "完成", canceled: "已取消" };
export const PRIORITY_LABEL = ["无优先级", "紧急", "高", "中", "低"];
export const MAX_CYCLES = 3;
export const MAX_FIXES = 3;
export const ME = "我";
export const TERMINAL = new Set(["completed", "failed", "cancelled"]);
/** 智能体拉起的单个进程超过这个数（MB）就在工作项里提醒一次（12-02 OPS-497 vitest --root / 吃到 7 GB）。不结束它：可能是确实需要的大任务 */
export const HOG_MB = 4096;
export const now = () => new Date().toISOString();

export interface PhaseRec { cycle: number; phase: Phase; result: "active" | "pass" | "fail" | "blocked" | "cancelled"; note: string; startedAt: string; endedAt: string | null; qaRun?: string }
export interface PR { number: number; branch: string; state: "open" | "merged" | "closed" | "reverted"; checks: "pending" | "passing" | "failing"; tests: string | null; additions: number; deletions: number; /** GitHub 上的真实 CI 结果（PR 最新提交） */ ci?: CiStatus | null; /** 锁文件等生成文件的改动（不计入 additions / deletions） */ generated?: { files: number; lines: number }; /** 其中测试代码的改动（计入 additions / deletions，但不计入护栏的行数上限） */ testLines?: { files: number; lines: number }; files: number; reviewed?: boolean; guard?: string | null; mergedAt?: string; revert?: number; simulated?: boolean; /** 交付方式为 local / branch 时没有 GitHub PR，number 为 0 */ local?: "local" | "branch" }
/** Evidence for an independent review; not a grant to use any additional model. */
export interface ReviewEvidence {
  reviewTask?:string; reviewHead?:string; reviewKey?:string; reviewedSha?:string;
  rejectedKey?:string; retryAt?:string; reason?:string; attempts?:number;
}
/** 一次独立评审退回的完整交接。正文不按评论展示长度截断，开发续跑必须读到同一版本。 */
export interface ReviewFeedback {
  sha: string | null;
  requirementKey: string;
  reviewer: string;
  body: string;
  at: string;
  /** 这份退回意见已经尝试过一次全新会话；再次无进展就停止自动重启。 */
  freshSession?: boolean;
}
export type HumanBlockKind = "clarify" | "authorize" | "action" | "platform" | "ops";
export interface Issue {
  localReview?:ReviewEvidence;
  /** 最近一次独立评审的退回原因；通过时清除。 */
  reviewFeedback?:ReviewFeedback;
  staged?: import('./staged-delivery.ts').StagedWork;
  id: number; projectId: string; number: number; title: string; description: string; status: string; priority: number;
  assignee: string | null; labels: string[]; parentId: number | null; createdBy: string; createdAt: string; updatedAt: string;
  github: { number: number; state: "open" | "closed"; syncedAt: string; /** 是否已打上「待审核」标签 */ reviewed?: boolean } | null;
  /** creator / assignee 是 Linear 侧的真名，只读镜像：Hub 的 assignee 是智能体名，两者不能互相覆盖 */
  multica?: { id: string; identifier: string; workspace: string; project: string; status: string; scanLocalStatus?: string };
  /** manual：人手动拉的「特殊情况」，不受导入范围（指派给谁/标签）限制，后续同步也不会按范围藏起来 */
  linear: { id: string; identifier: string; url: string; state: "open" | "closed"; manual?: boolean; hidden?: "deleted" | "archived" | "out_of_scope"; stateId?: string; priority?: number; syncedAt: string; localStatus?: string; creator?: { id: string; name: string } | null; assignee?: { id: string; name: string } | null;
    /** 自动执行记录：claimed = 当前的智能体指派来自自动执行；fired = 本次进入范围已触发过（离开范围后清零）；warned = 运行中离开范围已提示过 */
    auto?: { claimed?: boolean; fired?: boolean; warned?: boolean };
    /** 最近一次按流转规则交接的阶段与轮次，如 "deliver:1"（同一阶段同一轮只交接一次） */
    handedOff?: string } | null;
  pr: PR | null; phases: PhaseRec[]; cycle: number; phase: Phase | null;
  /** 应该推到 Linear、但创建时推送失败（网络等）：下次 Linear 同步时重推 */ linearPending?: boolean;
  /** 因网络抖动自动续跑的次数（成功一次即清零） */ netRetries?: number;
  /**
   * 智能体会话：同一张单、同一负责人、同一轮用同一个会话。被中断（网络、重启）后带着原来的对话接着跑，
   * 而不是把这个阶段从头再做一遍。started = 会话里已经有内容；prevTask = 被中断的那次运行（内置底座从它恢复对话）
   */
  session?: { id: string; agent: string; cycle: number; started: boolean; prevTask?: string | null; /** 会话所在的底座与模型：智能体换了底座 / 模型后旧会话接不上，要开新会话 */ rt?: string; /** 这次运行的输入是「接着做」的续跑提示（而不是完整的任务背景） */ continuing?: boolean } | null;
  lifecycleDone?: boolean;
  /**
   * 开工被拦下、在等什么：名额满、内存不足、预算熔断、即将重启、依赖没完成、要改的文件正被别的单改着。
   * 原来是 5 个各自写各自清的标记（budgetHold / waitingSlot / waitingRestart / waitingDeps / waitingFiles），
   * 现在只在 startRun 的闸门里写（hold），开始运行时清掉；交接判定只看它（docs/handoff-design.md 第 6 节）
   */
  hold?: Hold | null;
  /** 合并后的页面验收因「没验完」补验了几次（没发现缺陷时不退回开发） */
  pageQaRetries?: number;
  /** 交付前的测试因「没验完」补验了几次 */
  testRetries?: number;
  /** 依赖的工作项 id：全部完成（或 PR 已合并）后才会开始执行 */
  dependsOn?: number[];
  /** 因基础设施原因（重启、运行失败、提前收工）中断时所在的阶段：下次运行从这里继续，不新开一轮 */
  resumeFrom?: Phase | null;
  /** 交回修 CI 时失败的那个提交：汇报执行完成时代码还停在这里，说明没修，不接受 */
  ciFixSha?: string | null;
  /** 因「没有新的修复」被退回的次数 */
  ciFixRejects?: number;
  /** 资深评审这次没给结论 / 次数用完，已交给人：重启时不再自动重评 */
  seniorSkipped?: boolean;
  /** 被安全护栏拦下时待评审的提交：负责人退回后如果提交没变，再退回一次只是把同一份代码重排一遍队列 */
  guardSha?: string | null;
  /** 验收被重启打断，退回执行阶段等智能体重新 report_phase(do) */
  retest?: boolean;
  /** 运行结束时还在进行的验收：续跑时智能体重新汇报执行完成，直接接上这次的结果（不重新排队） */
  pendingQa?: string | null;
  /** 负责人追加的轮次（3 轮用完、但离通过很近时「再给一轮」，最多 2 次） */
  extraCycles?: number;
  /**
   * 每条验收标准被测试打回（发现缺陷）的次数，跨轮累计。同一条反复被不同反例打回，
   * 说明开发在逐个补洞：第 2 次起换返工提示，第 3 次交给架构师做设计复核
   */
  criterionFails?: Record<string, number>;
  /** 负责人已验收完成（Hub 这边结束）；Linear 上留在 In Review 等测试同学提测，提测打回时清掉 */
  leadAccepted?: { by: string; at: string } | null;
  /**
   * 别的工作项有验收标准要用这张单取回的数据 / 环境才能验证（验收时 tester 报了 depends_on 指向这里）：
   * 这张单的智能体在输入里看到这些待办，做完后去重跑；这张单交付后 Hub 回头通知那些工作项
   */
  followUps?: { fromId: number; title: string; note: string; runId: string; at: string; done?: boolean }[];
  /**
   * 返工记录：CI 没过交回修、和主干冲突交回解决、资深评审要求修改、没提交成 PR 退回重交。
   * 各自的自动处理上限按「最近一次 reset 之后」的条数算；统计（一次通过率、冲突次数）按全部条数算
   */
  reworkLog?: ReworkEntry[];
  /** 人已经批准合并（点了合并，只是因为冲突没合进去）：解决冲突后测试与 CI 通过就直接合并，不再要人二次审核 */
  mergeApproved?: { by: string; at: string } | null;
  /** 最近一次验收前的本地验证：在哪个提交上、是否通过（同一提交上合并门禁不再重跑） */
  precheck?: { sha: string; ok: boolean; at: string } | null;
  /** 自动恢复两次仍然卡住，已交给人（下次开始运行或有人处理时清掉） */
  humanBlock?: { at: string; reason: string; kind?: HumanBlockKind; summary?: string } | null;
  stuck?: { at: string; reason: string } | null;
  /**
   * 兜底到其他底座时用的会话（按底座记）：同一张单、同一个智能体、同一轮里再兜底到同一个底座，接着之前的对话，
   * 不用重新读背景。主会话见 session
   */
  altSessions?: Record<string, { id: string; started: boolean; agent: string; cycle: number; usedAt: string }>;
  /** 拆单时定的范围：会改、新增、不动的文件（见 docs/goal-breakdown-design.md） */
  scope?: PlanScope;
  /** 拆单时定的验收标准与检查方式 */
  checks?: PlanCriterion[];
  /** 拆单时预计的改动行数（不含测试与生成文件） */
  size?: number;
  /** 开工前判断的难易（没有拆单范围的单才判断）：simple 走小单模型 */
  difficulty?: { level: "simple" | "normal" | "hard"; reason: string; at: string };
  /** 每条验收标准最近一次的检查结果，下标与 checks 对应 */
  checkResults?: (CheckResult | null)[];
  /** 所属目标（拆分计划创建的单才有） */
  goalId?: string;
  /** 实际改动的文件（每次提交后按与基线的差异记录） */
  changedFiles?: string[];
  /** 已经提醒过的范围外文件（每个文件只提醒一次） */
  outsideNoted?: string[];
  /** 已按质量信号升级：这张单之后的运行改用设置里的升级模型 */
  boost?: { at: string; reason: string; to: string } | null;
}
/** 运行实际用的模型，给人看的写法；老数据没记返回 null */
export const modelLabel = (t: { runtime?: string | null; model?: string | null }): string | null =>
  t.runtime == null ? null : t.model ? t.model : t.runtime === "builtin" ? "内置" : `${t.runtime} 默认`;
export interface Comment { id: number; issueId: number; author: string; kind: "user" | "agent" | "lead" | "system"; body: string; runId: string | null; createdAt: string }
/** 待规划扫描：负责人逐张判断能不能开工 */
export interface BacklogScan { at: string; doneAt?: string; running: boolean; agent: string; total: number; error?: string; /** 分批进度：共几批、完成几批、正在判断哪些单 */ progress?: { batches: number; done: number; judging: string[] }; items: { key: string; title: string; verdict: "start" | "wait" | "clarify" | "cancel"; reason: string; waitFor: string[]; /** 判为可以开工、已自动移到待办 */ moved?: boolean }[] }
/** 一条排队等归纳的经验：哪张单、什么问题、经过是什么。整点批处理时一起交负责人判断 */
export interface LearnEvent { projectId: string; issueId: number; key: string; title: string; what: string; detail: string; agent: string; at: string }
/** 待规划扫描的进度摘要：随 /api/state 下发，看板、首页等处显示进度用（明细仍走 work.backlogScan） */
export interface BacklogScanBrief { projectId: string; at: string; doneAt?: string; running: boolean; agent: string; total: number; judged: number; moved: number; counts: Record<"start" | "wait" | "clarify" | "cancel", number>; error?: string; progress?: { batches: number; done: number; judging: string[] }; /** 每张单的结论（编号 → 结论），卡片上标出来 */ verdicts: Record<string, "start" | "wait" | "clarify" | "cancel"> }
/** Hub 自身的缺陷（不是项目里的工作项）：智能体或人记录，Hub 维护者直接处理 */
export interface HubDefect { id: string; at: string; title: string; detail: string; where?: string; agent: string; issue: string | null; projectId: string | null; status: "open" | "fixed" | "dismissed"; by?: string; doneAt?: string }
export interface Lead { agent: string; mode: "off" | "on_demand" | "autopilot"; duties: { flow: boolean; review: boolean; bugs: boolean; testing: boolean }; mergePolicy: "auto" | "manual"; /** 最终验收：human = 合并后等人验收；lead = 测试、CI、评审都通过并已合并后由负责人验收完成（人可事后抽查，在 GitHub 上重开即可） */ acceptance?: "human" | "lead"; /** 等人超过多少分钟后交给负责人代为决定（受保护路径、测试 / CI 没过除外；需求问题 1 分钟就交）；0 = 只等人。缺省 30 */ humanWaitMin?: number; dailyRuns: number; runsToday: number; runsDay?: string; activity: { at: string; text: string }[]; /** 上次例行巡检：时间与当时工作项状态的指纹（没有变化就不再花一次模型调用） */ patrol?: { at: string; sig: string; taskId?: string } }
export interface LinearBinding {
  teamId: string; teamKey: string; teamName: string;
  mode: "two_way" | "import" | "push" | "off";
  /** assignee = 只导入指派给 importAssignees 里任一成员的 issue（Linear 侧的指派人） */
  importScope: "all" | "label" | "assignee"; importLabel: string;
  importAssignees?: { id: string; name: string }[];
  pushNew: boolean; postDeliverable: boolean;
  lastSyncAt: string | null; pendingRemote: number;
  /** 自动执行范围：哪些 Linear issue 不用人指派就交给智能体。缺省 = 不自动 */
  autoRun?: LinearAutoRun;
  /**
   * 上次与 Linear 对齐时 Hub 这边的状态。
   * 判断"要不要回推"只看它：本地状态没变就不推。
   * 之前用 stateId 比对，而 started 类型下 In Progress / In Review 会互相串，
   * 导致刚导入或刚恢复的 issue 被降级。
   */
  localStatus?: string;
}
/**
 * 交付策略。
 * - baseBranch：开发基线，也是合并目标。worktree 从它拉分支，冲突时与它合并。留空用仓库默认分支
 * - mode：pr = 推分支并开 PR 到 baseBranch；branch = 只推分支不开 PR；local = 不碰远端，合并进本机仓库 localPath 的 baseBranch
 * - localPath：mode=local 时本机仓库目录（例如本地起着 nuxt dev 的那份代码，合进去即热加载）
 * - afterMerge：本地合并后在 localPath 执行的命令（可选，例如重启服务）
 * 提测与发版永远由人完成，Hub 不触发。
 */
/** 一次交接：Linear 改成哪个状态（null = 按工作项状态自动对应），指派给谁（null = 不改指派人） */
export interface Handoff { stateId: string | null; assignee: { id: string; name: string } | null }
export interface Flow {
  /** 智能体自己建的单（比如拆出来的子单）是否推到 Linear / GitHub */
  agentPush: { linear: boolean; github: boolean };
  /** Hub 开始做这张单时 */
  start: Handoff;
  /** Hub 做完、可以提测时（本地交付 = 合并到本地且页面验收通过；其他 = 交付并通过审核） */
  deliver: Handoff;
}
export function flowOf(p: Pick<Project, "flow" | "linear">): Flow {
  const f = p.flow;
  return {
    agentPush: { linear: f?.agentPush?.linear ?? !!p.linear?.pushNew, github: f?.agentPush?.github ?? false },
    start: { stateId: f?.start?.stateId ?? null, assignee: f?.start?.assignee ?? null },
    deliver: { stateId: f?.deliver?.stateId ?? null, assignee: f?.deliver?.assignee ?? null },
  };
}
export interface Delivery {
  /** Opt-in for first starts only; each enrolled item retains its exact stage grants. */
  staged?: import('./staged-delivery.ts').StagePolicy | null;
  /** Only affects staged developer execution; planning/review have independent grants. */
  executionMode?: import('./staged-delivery.ts').ExecutionMode;
  /** Optional, exact grant for the independent review task only; never inferred from planner/developer grants. */
  reviewAlternate?: import('./staged-delivery.ts').StageTarget | null;
  baseBranch: string; mode: "pr" | "branch" | "local"; localPath: string; afterMerge: string;
  /** 合并前的测试门禁：github = 等 GitHub CI（跑不起来时有本地验证命令就改用本地）；local = 只在本地 worktree 跑验证命令 */
  ci?: "github" | "local";
  /** 本地验证命令（在工作项的 worktree 里执行，退出码 0 即通过），如 make lint test */
  testCmd?: string;
  /** 验收前先跑本地验证命令，不通过就直接退回开发、不启动验收（省一次模型验收）。配置了命令时默认开 */
  precheck?: boolean;
}
export interface Project {
  flowScan?: import('./scan-policy.ts').FlowScanPolicy;
  /** 这个仓库出现过 CI 检查（之后新提交上暂时没有检查时，当成还没开始而不是没有 CI） */
  ciSeen?: boolean;
  id: string; name: string; key: string; description: string; createdAt: string; nextNumber: number;
  repo: { fullName: string; defaultBranch?: string } | null;
  sync: {
    mode: "two_way" | "import" | "push" | "off"; importScope: "all" | "label"; importLabel: string; pushNew: boolean; postDeliverable: boolean;
    /** 工作项来源：从哪个系统导入。github = 仓库 issue，linear = Linear 团队 issue，both = 两边都导，manual = 只手动创建 */
    source?: "github" | "linear" | "multica" | "manual";
  };
  linear: LinearBinding | null;
  multica?: import("../multica.ts").MulticaBinding;
  lastSyncAt: string | null; pendingRemote: number; lead: Lead;
  /** previewCmd：在工作项 worktree 里启动本分支预览的命令（拿到 PREVIEW_PORT / PREVIEW_API_PORT / HUB_ISSUE_SLUG），用于浏览器验收 */
  env: { baseUrl: string; preview: string; accounts: string[]; previewCmd?: string };
  /** 交付策略：改完的代码合到哪、怎么合。不同项目流程不同（有的开 PR 进主干，有的只合本地 dev 再人工提测） */
  delivery?: Delivery;
  /** 与 Linear / GitHub 的流转规则：智能体建的单推不推、开始做 / 做完时远端改成什么状态、转给谁 */
  flow?: Flow;
  /** 演示模式下模拟的远端 issue */
  simRemote?: { number: number; title: string; body: string; labels: string[] }[];
  simGhNext?: number;
}

export class WorkError extends Error {
  status: number;
  constructor(m: string, status = 400) { super(m); this.status = status; }
}

/**
 * Linear issue 的自动执行范围。
 * - scope：off 不自动（要人在 Hub 里指派）；all 团队里所有 issue；assignees 只做指派给这些 Linear 成员的
 * - states：issue 处于哪些状态时才接手（Hub 状态名，对应 Linear 的 Backlog / Todo / In Progress），默认只认 todo
 */
export interface LinearAutoRun { scope: "off" | "all" | "assignees"; assignees: { id: string; name: string }[]; states: string[] }
export const LINEAR_AUTO_STATES = ["backlog", "todo", "in_progress"] as const;
export const normalizeAutoRun = (a?: Partial<LinearAutoRun> | null): LinearAutoRun => ({
  scope: a?.scope === "all" || a?.scope === "assignees" ? a.scope : "off",
  assignees: (Array.isArray(a?.assignees) ? a.assignees : []).filter((x) => x && typeof x.id === "string" && x.id).map((x) => ({ id: x.id, name: String(x.name ?? x.id) })),
  states: Array.isArray(a?.states) ? [...new Set(a.states.filter((s) => (LINEAR_AUTO_STATES as readonly string[]).includes(s)))] : ["todo"],
});

export const defaultLinear = (team: { id: string; key: string; name: string }): LinearBinding => ({ teamId: team.id, teamKey: team.key, teamName: team.name, mode: "two_way", importScope: "all", importLabel: "agent", pushNew: true, postDeliverable: true, lastSyncAt: null, pendingRemote: 0 });
/** 增量同步的起点：上次同步时间往前留 2 分钟重叠，防止时钟偏差漏掉变更（重复的会被去重） */
/**
 * Linear 状态 → Hub 状态。started 要区分「进行中」和「待审核」，
 * statusForStateType 对 started 返回 null（那是给"只推不拉"的老逻辑用的），
 * 拉回时必须补上，否则远端从 Backlog 恢复成 In Review 时本地永远停在待规划。
 */
export function remoteStatusOf(st?: { type?: string; name?: string } | null): "backlog" | "todo" | "in_progress" | "in_review" | "done" | "canceled" | null {
  switch (st?.type) {
    case "triage":
    case "backlog": return "backlog";
    case "unstarted": return "todo";
    case "started": return /review|审核|reviewed/i.test(st.name ?? "") ? "in_review" : "in_progress";
    case "completed": return "done";
    case "canceled": return "canceled";
    default: return null;
  }
}

export const sinceFor = (iso: string | null | undefined) => (iso ? new Date(new Date(iso).getTime() - 120_000).toISOString() : null);
/** 项目的交付策略（老项目没有这个字段：等同于开 PR 到仓库默认分支） */
export function deliveryOf(p: Pick<Project, "repo" | "delivery">): Delivery {
  return { baseBranch: "", mode: "pr", localPath: "", afterMerge: "", ...(p.delivery ?? {}) };
}
/** 基线分支：交付策略里填的优先，否则仓库默认分支 */
export function baseOf(p: Pick<Project, "repo" | "delivery"> | undefined): string {
  return (p && deliveryOf(p).baseBranch) || p?.repo?.defaultBranch || "main";
}
// 外部回填分支的拓扑并非本地交付门禁。不能把真正的本地冲突/迁移错误一概忽略。
export function needsLocalVerification(reason: string): boolean {
  return requestsRemoteDelivery(reason) || (/(?:Draft\s*PR|GitHub\s*(?:dev|PR)|backfill\/)/i.test(reason) && /(?:主干同步检查|origin\/dev.{0,40}(?:非祖先|没有\s*merge-base|没有共同祖先)|(?:不适用|豁免).{0,12}门禁)/is.test(reason));
}
export function localDeliveryRule(p: Pick<Project, "repo" | "delivery">): string {
  const d = deliveryOf(p);
  return d.mode === "local" ? `项目交付边界：${d.localPath || "配置的本地仓库"} 的本地 ${baseOf(p)} 是最终目标。以该分支实际代码及项目本地验证、验收为准。不要把 GitHub 分支差异、远端 CI、开/合 PR 或回填当成前置条件，不要为此拆单、阻塞或推送。只为上线或远端合并后由人再测一遍的事项，在原单提测说明里写明本地已验证内容、远端未验证内容，不新建开发单或挂为本地前置。真实的本地缺陷、测试缺口仍要修复。旧工单、历史评论中的远端要求不改变项目策略；另行发布须由用户明确授权并独立跟踪。不能仅凭远端状态判定本地已完成。` : "";
}
export const defaultLead = (mode: Lead["mode"] = "off"): Lead => ({ agent: "project-lead", mode, duties: { flow: true, review: true, bugs: true, testing: true }, mergePolicy: "auto", dailyRuns: 20, runsToday: 0, activity: [] });

export interface QAPort {
  enqueue(issue: ReturnType<WorkCore["view"]>, trigger: string, opts?: { web?: boolean; others?: string[]; stage?: "check" }): string;
  wait(runId: string, signal?: AbortSignal): Promise<{ passed: boolean; note: string; cases: number; /** 没有一条是「验过不符合预期」，只是有几条没验完 */ onlyUnverified?: boolean; unverified?: string[]; /** 依赖别的工作项才能验的用例 */ deferredTo?: { title: string; dependsOn: string; note: string }[] }>;
  runsFor(key: string): { id: string; status: string; trigger?: string; cases: { status: string | null }[] }[];
  /** 一次验收的完整失败报告（返工上下文） */
  failureReport?(id: string, shotDir?: string): string;
  /** 一次验收里通过的浏览器用例留下的截图文件名 */
  shots?(id: string): string[];
  run?(id: string): { status: string; cases?: { title: string; status: string | null; note?: string; steps: { shot?: string }[] }[] } | null | undefined;
  /** 按现在的规则重判一次已结束的验收（本机验不了的按通过）：改判了返回新结论 */
  rejudge?(id: string): string | null;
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
- 缺少授权、凭据或必须由人完成的外部操作，且负责人也无法处理时，调用 report_phase(phase="do", result="blocked")，在 note 里写明原因、已尝试的办法和需要人的具体动作，然后结束。不要为等待并发、依赖或临时网络故障上报人工阻塞。
- 全部确认后调用 report_phase(phase="do")，note 里逐条写明每条验收标准是怎么验证的。Hub 会提交代码并跑项目的验证命令，结果作为这次调用的返回告诉你。**这次调用会一直等到检查结束**：单独调用它，不要和别的工具放在一起，超时设 1 小时（如 // @options: {"timeout_ms":3600000}）。
- 检查通过就结束，输出最终交付内容（改了什么、怎么验证的、做了哪些假设）；没通过就按返回的失败输出改，改完再调用一次。
- 描述里每条验收标准后面写了检查方式（拆单时定的）：「命令」Hub 会在工作目录里原样执行，退出码 0 才算过；「测试」要按给的文件和用例名写，Hub 会核对它存在并跑验证命令；「页面操作」合并后由页面验收执行；「评审判断」由合并前的独立评审逐条判断。汇报前按这些方式自己先过一遍。
- Hub 平台自身的缺陷（工作项流转、验证命令、合并门禁、沙箱、会话恢复、输入构造等）用 report_hub_issue 记到「运行诊断」，**不要用 create_issue 建工作项**：你改不了 Hub 源码，建了只会空转、还会推进 Linear。项目代码的问题才建工作项。
- 不要把实现、测试或评审委托给别的智能体（code-reviewer、security-auditor、tester 等）：合并前 Hub 会安排一次独立评审，重复评审只是多花钱。
- 没有人看着这次运行：需要别人拍板时调用 ask_lead 当场拿答复，不要停下来等人。

${RESOURCE_RULES}`;

/** 智能体最后一句话是在等别人（决定 / 批准 / 确认 / 提供数据 / 回复）：这种停下来不是没干完，是在等人 */
export const WAITING_FOR_SOMEONE = /(请|需要|等待?|待)[^。\n]{0,24}(负责人|人|你|需求方|管理员|授权|谁)?[^。\n]{0,12}(决定|拍板|批准|确认|回复|答复|回填|提供|指定|授权)|谁能提供|收到[^。\n]{0,20}(批准|决定|证据|数据|答复)前|(仍|尚|还)(无|没有)[^。\n]{0,8}(答复|回复|决定|批准)|决策请求/;
/** 中断后从哪个阶段继续：测试阶段由「执行」完成时的汇报触发，所以回到执行（代码已在，确认后重新汇报即可） */
export const resumePoint = (_p: Phase): Phase => "do";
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
