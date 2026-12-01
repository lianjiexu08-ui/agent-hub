/**
 * 工作项服务：项目（工作空间）、工作项、评论、生命周期、项目负责人、安全护栏、预算、项目知识。
 *
 * 生命周期：需求理解 → 计划 → 执行 → 测试 → 评审。
 * - 智能体每完成一个阶段调用 report_phase；Hub 校验顺序并决定下一步
 * - 需求不够具体时，report_phase(understand) 会挂起，直到人确认需求
 * - 执行完成后，Hub 把验收交给测试队列，report_phase(do) 挂起到测试结果出来
 * - 测试不通过回到执行修复；评审不通过重新理解需求（新一轮）；最多 3 轮
 * 人只参与需求确认与最终验收，其余由 AI（含项目负责人）完成。
 */
import { z } from "zod";
import type { Store } from "./db.ts";
import type { Runtime } from "./runtime.ts";
import type { Agent, HubEvent, Task } from "./types.ts";
import { assessRequirement, extractCriteria } from "./quality.ts";
import { byPriority, priorityRank } from "./priority.ts";
import { pickDevRole } from "./roles.ts";
import { classify, sameWait, type Facts, type Wait } from "./handoff.ts";
import { parseRetro, retroPrompt, SKILL_MAX, type Retro, type ReworkEvent } from "./retro.ts";
import type { HandoffRow } from "./db.ts";
import type { Notifier } from "./notify.ts";
import type { Settings } from "./settings.ts";
import { failureExcerpt, type CiStatus, type GitHub } from "./github.ts";
import { pickState, statusForStateType, type Linear, type LinearState } from "./linear.ts";
import type { Workspace } from "./workspace.ts";
import { backoffMs, isTransientError, quotaReset, balanceExhausted } from "./transient.ts";
export { quotaReset };
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { findLeftovers, reapLeftovers, type Leftover } from "./reaper.ts";
import { inspectDir, type Onboard, type OnboardItem } from "./onboard.ts";
import { sandboxAvailable, sandboxProfile, writablePaths } from "./sandbox.ts";
import { createHash, randomUUID } from "node:crypto";
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";

export const PHASES = ["understand", "plan", "do", "test", "review"] as const;
export type Phase = (typeof PHASES)[number];
export const PHASE_LABEL: Record<string, string> = { understand: "需求理解", plan: "计划", do: "执行", test: "测试", review: "评审" };
const STATUS_LABEL: Record<string, string> = { backlog: "待规划", todo: "待办", in_progress: "进行中", in_review: "待审核", done: "完成", canceled: "已取消" };
const PRIORITY_LABEL = ["无优先级", "紧急", "高", "中", "低"];
const MAX_CYCLES = 3;
const MAX_FIXES = 3;
const ME = "我";
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const now = () => new Date().toISOString();

export interface PhaseRec { cycle: number; phase: Phase; result: "active" | "pass" | "fail" | "blocked" | "cancelled"; note: string; startedAt: string; endedAt: string | null; qaRun?: string }
export interface PR { number: number; branch: string; state: "open" | "merged" | "closed" | "reverted"; checks: "pending" | "passing" | "failing"; tests: string | null; additions: number; deletions: number; /** GitHub 上的真实 CI 结果（PR 最新提交） */ ci?: CiStatus | null; /** 锁文件等生成文件的改动（不计入 additions / deletions） */ generated?: { files: number; lines: number }; /** 其中测试代码的改动（计入 additions / deletions，但不计入护栏的行数上限） */ testLines?: { files: number; lines: number }; files: number; reviewed?: boolean; guard?: string | null; mergedAt?: string; revert?: number; simulated?: boolean; /** 交付方式为 local / branch 时没有 GitHub PR，number 为 0 */ local?: "local" | "branch" }
export interface Issue {
  id: number; projectId: string; number: number; title: string; description: string; status: string; priority: number;
  assignee: string | null; labels: string[]; parentId: number | null; createdBy: string; createdAt: string; updatedAt: string;
  github: { number: number; state: "open" | "closed"; syncedAt: string; /** 是否已打上「待审核」标签 */ reviewed?: boolean } | null;
  /** creator / assignee 是 Linear 侧的真名，只读镜像：Hub 的 assignee 是智能体名，两者不能互相覆盖 */
  linear: { id: string; identifier: string; url: string; state: "open" | "closed"; stateId?: string; priority?: number; syncedAt: string; localStatus?: string; creator?: { id: string; name: string } | null; assignee?: { id: string; name: string } | null;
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
  /** 项目负责人正在代为确认需求（此时还不需要人处理） */ leadDeciding?: boolean;
  /** 项目负责人已确定的部分需求，人回答剩余问题时合并进去 */ leadDraft?: string | null;
  blocked: string[] | null; reqConfirmed?: boolean; budgetHold?: boolean; lifecycleDone?: boolean;
  /**
   * 直通模式：改动很小的单只走「执行 → 合并前检查」，跳过需求理解、计划、评审和合并后的页面验收。
   * undefined = 还没判定（负责人分诊时定）；判定错了会在执行中自动升级回完整流程（见 escalate）
   */
  express?: boolean;
  /** 已经由负责人分诊过（不管结论是直通还是完整），不再重复花模型调用 */
  triaged?: boolean;
  /** 直通升级回完整流程的次数：升级过就不再判定为直通 */
  escalated?: number;
  /** 同时进行中的工作项已达上限，在等名额 */
  waitingSlot?: boolean;
  /** 合并后的页面验收因「没验完」补验了几次（没发现缺陷时不退回开发） */
  pageQaRetries?: number;
  /** 交付前的测试因「没验完」补验了几次 */
  testRetries?: number;
  /** 依赖的工作项 id：全部完成（或 PR 已合并）后才会开始执行 */
  dependsOn?: number[];
  /** 因基础设施原因（重启、运行失败、提前收工）中断时所在的阶段：下次运行从这里继续，不新开一轮 */
  resumeFrom?: Phase | null;
  /** 生命周期走完却没有 PR、被自动退回执行阶段的次数（上限 1） */
  missingPrFixes?: number;
  /** 交回修 CI 时失败的那个提交：汇报执行完成时代码还停在这里，说明没修，不接受 */
  ciFixSha?: string | null;
  /** 因「没有新的修复」被退回的次数 */
  ciFixRejects?: number;
  /** 资深评审做过几次（超过上限的大改动 / 受保护路径） */
  seniorReviews?: number;
  /** 资深评审这次没给结论 / 次数用完，已交给人：重启时不再自动重评 */
  seniorSkipped?: boolean;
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
  /** 因 CI 未通过被自动交回开发智能体的次数（上限 2） */
  ciFixes?: number;
  /** 因与主干冲突被自动交回开发智能体的次数（上限 2） */
  mergeFixes?: number;
  /** 人已经批准合并（点了合并，只是因为冲突没合进去）：解决冲突后测试与 CI 通过就直接合并，不再要人二次审核 */
  mergeApproved?: { by: string; at: string } | null;
  /** 正在等依赖（已提示过），依赖满足后自动开始 */
  waitingDeps?: boolean;
  /** 因「空闲时重启」被挂起，重启后自动开始 */
  waitingRestart?: boolean;
  /** 最近一次验收前的本地验证：在哪个提交上、是否通过（同一提交上合并门禁不再重跑） */
  precheck?: { sha: string; ok: boolean; at: string } | null;
  /** 自动恢复两次仍然卡住，已交给人（下次开始运行或有人处理时清掉） */
  stuck?: { at: string; reason: string } | null;
  /**
   * 兜底到其他底座时用的会话（按底座记）：同一张单、同一个智能体、同一轮里再兜底到同一个底座，接着之前的对话，
   * 不用重新读背景。主会话见 session
   */
  altSessions?: Record<string, { id: string; started: boolean; agent: string; cycle: number; usedAt: string }>;
  /** 视觉评审要求修改、退回执行阶段的次数 */
  visualFixes?: number;
  /** 已按质量信号升级：这张单之后的运行改用设置里的升级模型 */
  boost?: { at: string; reason: string; to: string } | null;
}
/** 运行实际用的模型，给人看的写法；老数据没记返回 null */
export const modelLabel = (t: { runtime?: string | null; model?: string | null }): string | null =>
  t.runtime == null ? null : t.model ? t.model : t.runtime === "builtin" ? "内置" : `${t.runtime} 默认`;
export interface Comment { id: number; issueId: number; author: string; kind: "user" | "agent" | "lead" | "system"; body: string; runId: string | null; createdAt: string }
export interface Lead { agent: string; mode: "off" | "on_demand" | "autopilot"; duties: { flow: boolean; review: boolean; bugs: boolean; testing: boolean; /** 分诊：判定很小的改动走直通流程（执行 + 合并前检查，跳过需求理解、计划、评审、页面验收） */ express?: boolean }; mergePolicy: "auto" | "manual"; /** 最终验收：human = 合并后等人验收；lead = 测试、CI、评审都通过并已合并后由负责人验收完成（人可事后抽查，在 GitHub 上重开即可） */ acceptance?: "human" | "lead"; /** 等人超过多少分钟后交给负责人代为决定（受保护路径、测试 / CI 没过、需求问题除外）；0 = 只等人。缺省 30 */ humanWaitMin?: number; dailyRuns: number; runsToday: number; runsDay?: string; activity: { at: string; text: string }[]; /** 上次例行巡检：时间与当时工作项状态的指纹（没有变化就不再花一次模型调用） */ patrol?: { at: string; sig: string; taskId?: string } }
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
  baseBranch: string; mode: "pr" | "branch" | "local"; localPath: string; afterMerge: string;
  /** 合并前的测试门禁：github = 等 GitHub CI（跑不起来时有本地验证命令就改用本地）；local = 只在本地 worktree 跑验证命令 */
  ci?: "github" | "local";
  /** 本地验证命令（在工作项的 worktree 里执行，退出码 0 即通过），如 make lint test */
  testCmd?: string;
  /** 验收前先跑本地验证命令，不通过就直接退回开发、不启动验收（省一次模型验收）。配置了命令时默认开 */
  precheck?: boolean;
}
export interface Project {
  /** 这个仓库出现过 CI 检查（之后新提交上暂时没有检查时，当成还没开始而不是没有 CI） */
  ciSeen?: boolean;
  id: string; name: string; key: string; description: string; createdAt: string; nextNumber: number;
  repo: { fullName: string; defaultBranch?: string } | null;
  sync: {
    mode: "two_way" | "import" | "push" | "off"; importScope: "all" | "label"; importLabel: string; pushNew: boolean; postDeliverable: boolean;
    /** 工作项来源：从哪个系统导入。github = 仓库 issue，linear = Linear 团队 issue，both = 两边都导，manual = 只手动创建 */
    source?: "github" | "linear" | "manual";
  };
  linear: LinearBinding | null;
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
const normalizeAutoRun = (a?: Partial<LinearAutoRun> | null): LinearAutoRun => ({
  scope: a?.scope === "all" || a?.scope === "assignees" ? a.scope : "off",
  assignees: (Array.isArray(a?.assignees) ? a.assignees : []).filter((x) => x && typeof x.id === "string" && x.id).map((x) => ({ id: x.id, name: String(x.name ?? x.id) })),
  states: Array.isArray(a?.states) ? [...new Set(a.states.filter((s) => (LINEAR_AUTO_STATES as readonly string[]).includes(s)))] : ["todo"],
});

const defaultLinear = (team: { id: string; key: string; name: string }): LinearBinding => ({ teamId: team.id, teamKey: team.key, teamName: team.name, mode: "two_way", importScope: "all", importLabel: "agent", pushNew: true, postDeliverable: true, lastSyncAt: null, pendingRemote: 0 });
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

const sinceFor = (iso: string | null | undefined) => (iso ? new Date(new Date(iso).getTime() - 120_000).toISOString() : null);
/** 项目的交付策略（老项目没有这个字段：等同于开 PR 到仓库默认分支） */
export function deliveryOf(p: Pick<Project, "repo" | "delivery">): Delivery {
  return { baseBranch: "", mode: "pr", localPath: "", afterMerge: "", ...(p.delivery ?? {}) };
}
/** 基线分支：交付策略里填的优先，否则仓库默认分支 */
export function baseOf(p: Pick<Project, "repo" | "delivery"> | undefined): string {
  return (p && deliveryOf(p).baseBranch) || p?.repo?.defaultBranch || "main";
}
const defaultLead = (mode: Lead["mode"] = "off"): Lead => ({ agent: "project-lead", mode, duties: { flow: true, review: true, bugs: true, testing: true, express: true }, mergePolicy: "auto", dailyRuns: 20, runsToday: 0, activity: [] });

export interface QAPort {
  enqueue(issue: ReturnType<Work["view"]>, trigger: string, opts?: { web?: boolean; others?: string[]; stage?: "check" }): string;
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

export class Work {
  private store: Store;
  private runtime: Runtime;
  private notify: Notifier;
  private settings: Settings;
  private github: GitHub;
  private linear: Linear;
  private workspace: Workspace;
  /** Linear 工作流状态缓存（按团队，5 分钟） */
  private linearStates = new Map<string, { at: number; states: LinearState[] }>();
  qa: QAPort | null = null;
  readonly simulate: boolean;
  /** 等待人确认需求的挂起调用 */
  private confirmWaiters = new Map<number, (answer: string) => void>();
  /** 正在准备 worktree 的工作项，防止重复启动 */
  private preparing = new Set<number>();
  /** 续跑提醒次数（按任务） */
  private nudges = new Map<string, number>();

  constructor(store: Store, runtime: Runtime, deps: { notify: Notifier; settings: Settings; github: GitHub; linear: Linear; workspace: Workspace; simulate: boolean }) {
    this.store = store;
    this.runtime = runtime;
    this.notify = deps.notify;
    this.settings = deps.settings;
    this.github = deps.github;
    this.linear = deps.linear;
    this.workspace = deps.workspace;
    this.simulate = deps.simulate;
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

  // ======================= 基础读写 =======================
  private emit(type: string, extra: Record<string, unknown> = {}) { this.runtime.events.emit("event", { type: "work", kind: type, ...extra } as unknown as HubEvent); }
  projectsRaw(): Project[] { return this.store.docList<Project>("projects"); }
  proj(id: string): Project | undefined { return this.store.docGet<Project>("projects", id); }
  private saveProj(p: Project) { this.store.docPut("projects", p.id, p); }
  /**
   * 工作项与评论的快照缓存。
   * view() 会为每个工作项查一次 issues / comments，全表扫描的次数随工作项数量平方增长：
   * 300 个工作项 ≈ 9 万次 JSON 解析，事件循环被占满，连 /health 都要几十秒。
   * 这里一次性读出来分组复用，写操作后立刻失效；再加一个很短的 TTL 兜底，
   * 万一有没覆盖到的写入路径，最多陈旧 250ms。
   */
  private snap: { at: number; issues: Issue[]; comments: Map<number, Comment[]> } | null = null;
  private snapshot() {
    const t = Date.now();
    if (this.snap && t - this.snap.at < 250) return this.snap;
    const issues = this.store.docList<Issue>("issues");
    const comments = new Map<number, Comment[]>();
    for (const c of this.store.docList<Comment>("comments")) {
      const arr = comments.get(c.issueId);
      if (arr) arr.push(c); else comments.set(c.issueId, [c]);
    }
    this.snap = { at: t, issues, comments };
    return this.snap;
  }
  private invalidate() { this.snap = null; this.waitCache = null; }
  private issues(): Issue[] { return this.snapshot().issues; }
  private getIssue(id: number): Issue | undefined { return this.store.docGet<Issue>("issues", id); }
  private save(i: Issue) { i.updatedAt = now(); this.store.docPut("issues", i.id, i); this.invalidate(); this.queueTrack(i.id); }

  // ======================= 交接记录：每张单「现在在等谁」 =======================
  /** Hub 进程内正在为某张单做的事（等 CI、评审、合并…），栈顶是当前这一步 */
  private hubOps = new Map<number, string[]>();
  private async op<T>(issueId: number, name: string, fn: () => Promise<T>): Promise<T> {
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
  private trackQueue = new Set<number>();
  /** 状态可能变了：这一轮同步代码跑完后重新判定一次（合并同一轮里的多次保存，也避开改到一半的中间状态） */
  private queueTrack(issueId: number) {
    if (this.trackQueue.has(issueId)) return;
    this.trackQueue.add(issueId);
    setImmediate(() => { this.trackQueue.delete(issueId); try { this.track(issueId); } catch { /* 记录失败不影响主流程 */ } });
  }
  private facts(i: Issue): Facts {
    const p = this.proj(i.projectId);
    const runs = this.runsOf(i.id);
    const run = runs.find((t) => !TERMINAL.has(t.status));
    const last = runs.at(-1);
    const L = this.leadOf(i);
    const R = this.store.docGet<{ phaseTimeout?: { sla?: Record<string, number> }; retryFailed?: { on?: boolean; times?: number } }>("auto", "rules");
    const qa = this.qa?.runsFor(this.hubKey(i)).find((r) => r.status === "queued" || r.status === "running");
    const quota = !run && last?.status === "failed" && i.status === "todo" ? this.quotaOf(last) : null;
    return {
      status: i.status, assignee: i.assignee, phase: i.phase, lifecycleDone: !!i.lifecycleDone, blocked: !!i.blocked?.length, leadDeciding: !!i.leadDeciding,
      budgetHold: !!i.budgetHold, waitingDeps: !!i.waitingDeps, waitingRestart: !!i.waitingRestart, waitingSlot: !!i.waitingSlot && (i.status === "todo" || i.status === "in_review"),
      quotaUntil: quota && quota.getTime() > Date.now() ? quota.toISOString() : null,
      depsPending: i.status === "todo" || i.status === "backlog" ? this.depsPending(i).map((d) => this.key(d)) : [],
      run: run ? { agent: run.agent, pending: run.status === "pending" } : null,
      qa: qa ? { id: qa.id, status: qa.status } : null,
      hubOp: this.hubOps.get(i.id)?.at(-1) ?? null,
      lastRun: last ? { status: last.status, error: last.error } : null,
      failStreak: this.failStreak(i, runs), retryLimit: R?.retryFailed?.on === false ? -1 : R?.retryFailed?.times ?? 1, canBoost: this.canBoost(i),
      stuck: i.stuck?.reason ?? null,
      pr: i.pr ? { number: i.pr.number, state: i.pr.state, guard: i.pr.guard ?? null, reviewed: !!i.pr.reviewed, local: !!i.pr.local, ciFailing: i.pr.ci?.state === "failing" || i.pr.checks === "failing" } : null,
      seniorSkipped: !!i.seniorSkipped, hasRepo: !!p?.repo && !this.simulate,
      lead: L?.agent ?? null, autoMerge: !!L && (L.mergePolicy === "auto" || !!i.mergeApproved || i.labels.includes("hotfix")), leadAccepts: this.leadAccepts(i), leadAccepted: !!i.leadAccepted,
      needPageQa: !!L && L.acceptance === "lead" && i.status === "in_review" && i.pr?.local === "local" && i.pr.state === "merged" && !i.leadAccepted && !qa && this.lastPageQa(i) !== "passed",
      sla: { understand: 15, plan: 15, do: 45, test: 30, review: 20, ...R?.phaseTimeout?.sla },
      humanWaitMin: L ? L.humanWaitMin ?? 30 : 0,
      preparing: this.preparing.has(i.id),
    };
  }
  /**
   * 重新判定这张单在等谁；和当前记录不是同一次交接就记一条新的。
   * 孤儿判定只在巡检时落记录：平时保存瞬间看到的「没人负责」多半是两步之间的过渡。
   */
  private track(issueId: number, periodic = false): { h: HandoffRow; w: Wait } | null {
    const i = this.getIssue(issueId);
    if (!i) return null;
    const w = classify(this.facts(i));
    const open = this.store.handoffOpen(issueId);
    if (open && sameWait(open, w)) return { h: open, w };
    if (w.code === "closed") { if (open) { this.store.handoffClose(issueId, "closed"); this.waitCache = null; this.emit("issue"); } return null; }
    if (w.orphan && !periodic) return open ? { h: open, w } : null;
    const h = this.store.handoffPush(issueId, { to: w.to, owner: w.owner, code: w.code, reason: w.reason, due: w.dueMin != null ? new Date(Date.now() + w.dueMin * 60_000).toISOString() : null, rescue: w.rescue ?? null });
    this.waitCache = null;
    return { h, w };
  }
  private waitCache: Map<number, HandoffRow> | null = null;
  /** 当前交接记录（给界面） */
  private waitOf(issueId: number) {
    this.waitCache ??= new Map(this.store.handoffsOpen().map((h) => [h.issueId, h]));
    const h = this.waitCache.get(issueId);
    return h ? { to: h.to, owner: h.owner, code: h.code, reason: h.reason, since: h.at, due: h.due } : null;
  }
  /**
   * 巡检：逐张核对未结束的工作项。到期限还没结果、且记录里写了该怎么接着推的，推一步；
   * 一小时内已经救过两次还卡住，就交给人并写明原因。只看状态，不调模型（交给负责人决定的那一步除外）。
   */
  async watch(act = true): Promise<number> {
    let acted = 0;
    for (const x of this.issues()) {
      if ((x.status === "done" || x.status === "canceled") && !this.waitOf(x.id)) continue;
      const t = this.track(x.id, true);
      if (!act) continue;
      if (!t || !t.h.rescue || t.h.handled || !t.h.due || Date.parse(t.h.due) > Date.now() || !sameWait(t.h, t.w)) continue;
      this.store.handoffPatch(t.h.id, { handled: 1 });
      try { if (await this.rescue(this.getIssue(x.id)!, t.h)) acted++; } catch (e) { this.addComment(x.id, "system", "system", `🧭 自动恢复失败：${(e as Error).message}`); }
    }
    this.waitCache = null;
    return acted;
  }
  private async rescue(i: Issue, h: HandoffRow): Promise<boolean> {
    const key = this.key(i);
    if (h.rescue === "lead") return this.leadDecide(i, h);
    const recent = this.store.handoffList(i.id, 40).filter((r) => r.outcome === "rescued" && Date.now() - Date.parse(r.at) < 60 * 60_000).length;
    if (recent >= 2) {
      i.stuck = { at: now(), reason: h.reason };
      this.save(i);
      this.addComment(i.id, "system", "system", `🧭 一小时内已经自动恢复 ${recent} 次，仍然卡住（${h.reason}）。${this.leadOf(i) ? "交给项目负责人决定" : "交给你"}`);
      this.notify.push("review", `${key} 卡住了，需要你处理`, `${i.title}：${h.reason}。已自动恢复 ${recent} 次仍未解决。`, key);
      this.emit("issue");
      return true;
    }
    // 结束这条记录：推了之后还是没人负责，下一轮巡检会重新记一条，再到期就是第二次恢复（一小时内两次封顶）
    this.store.handoffClose(i.id, "rescued");
    this.waitCache = null;
    if (h.rescue === "retry") return this.retryFailed(key);
    if (h.rescue === "lead-accept") { this.addComment(i.id, "system", "system", `🧭 ${h.reason}，补做一次`); await this.leadAccept(i, "巡检补做"); return true; }
    if (h.rescue === "confirm") {
      // 需求问题停在等人（之前负责人拿不准转给了人）：重新交给负责人，这次它必须全部定下来
      if (!i.blocked?.length || i.leadDeciding) return false;
      const asker = this.runsOf(i.id).at(-1)?.agent ?? i.assignee ?? "";
      void this.leadConfirm(i.id, i.blocked, asker);
      return true;
    }
    if (h.rescue === "page-qa") { this.addComment(i.id, "system", "system", `🧭 ${h.reason}，补做页面验收`); this.postMergeQa(i.id); return true; }
    if (h.rescue === "deliver") { this.addComment(i.id, "system", "system", `🧭 ${h.reason}，重新进行`); await this.afterDeliver(i); return true; }
    if (h.rescue === "start") {
      if (!i.assignee || this.activeRun(i.id)) return false;
      this.addComment(i.id, "system", "system", `🧭 ${h.reason}，接着推进`);
      if (i.lifecycleDone && i.status !== "todo") { i.status = "in_review"; i.phase = null; this.save(i); await this.afterDeliver(i); return true; }
      const act = i.phases.findLast((r) => r.result === "active" || r.result === "blocked");
      if (act?.phase === "test") { act.result = "cancelled"; act.endedAt = now(); act.note = "验收中断，重新提交后重跑"; this.enterPhase(i, "do"); i.retest = true; }
      i.blocked = null;
      i.waitingRestart = false;
      // 显示待审核但生命周期没走完：回到待办接着做（名额满时排队，startQueued 只放行待办）
      if (i.status === "in_review" && !i.lifecycleDone) { i.status = "todo"; i.resumeFrom ??= act?.phase ?? "do"; }
      this.save(i);
      await this.startRun(i, "巡检", { resume: i.status === "in_progress" && !!i.phase });
      return true;
    }
    return false;
  }
  /** 等人超过期限：让项目负责人看一眼，代为决定。每次交接只问一次 */
  /** 每张单最近找负责人代为决定的时间：同一张单一小时内最多问 3 次，防止「重试 → 又卡住 → 再问」空转 */
  private leadAsked = new Map<number, number[]>();
  private async leadDecide(i: Issue, h: HandoffRow): Promise<boolean> {
    const L = this.leadOf(i), p = this.proj(i.projectId);
    if (!L || !p || !this.store.getAgent(L.agent)) return false;
    const asked = (this.leadAsked.get(i.id) ?? []).filter((t) => Date.now() - t < 3600_000);
    if (asked.length >= 3) {
      // 留着这条记录，之后的巡检再看：过了这一小时会再问一次
      this.store.handoffPatch(h.id, { handled: 0 });
      if (asked.length === 3) { asked.push(Date.now()); this.leadAsked.set(i.id, asked); this.addComment(i.id, "system", "system", `🧭 一小时内已经请负责人决定了 3 次，问题还在（${h.reason}）。先停一停，一小时后再交给它`); }
      return false;
    }
    asked.push(Date.now());
    this.leadAsked.set(i.id, asked);
    const key = this.key(i);
    const mins = Math.round((Date.now() - Date.parse(h.at)) / 60000);
    const canMerge = (h.code === "guard-size" || h.code === "guard-other" || h.code === "merge") && i.pr?.state === "open";
    const canReturn = h.code.startsWith("guard-") && !!i.assignee;
    // 3 轮用完：重试会立刻再失败，能选的是「再给一轮」（最多追加 2 轮）
    const roundsOut = h.code === "run-failed" && /轮仍未通过/.test(h.reason);
    const canMore = roundsOut && !!i.assignee && (i.extraCycles ?? 0) < 2;
    const canRetry = ["stuck", "run-failed", "no-pr", "stopped"].includes(h.code) && !!i.assignee && !roundsOut;
    // 全流程无人值守：有可执行的选项就不给「等人」（负责人拿不准时会一律选它，最后还是落到人身上）
    const actionable = [canMerge ? "合并" : "", canReturn ? "退回" : "", canRetry ? "重试" : "", canMore ? "再给一轮" : ""].filter(Boolean);
    if (!actionable.length) return false;
    const choices = actionable;
    this.addComment(i.id, "system", "system", `🧭 ${h.reason.replace(/^交给负责人决定：/, "")}。交给 ${L.agent} 决定`);
    this.emit("issue");
    const dir = this.workspace.enabledFor(p, this.store.getAgent(i.assignee ?? "") ?? undefined) ? this.workspace.dir(p, this.hubKey(i)) : null;
    const recent = this.comments(i.id).slice(-8).map((c) => `[${c.author}] ${c.body.slice(0, 600)}`).join("\n\n");
    const input = [
      `你是项目「${p.name}」的负责人。${key}「${i.title}」停住了：${h.reason.replace(/^交给负责人决定：/, "")}。由你决定下一步。`,
      i.pr ? `PR #${i.pr.number}（分支 ${i.pr.branch}）。${dir ? `代码在 ${dir}，用 \`git -C ${dir} diff origin/${baseOf(p)}...HEAD --stat\` 看改动范围，需要时再看具体文件。` : ""}只读，不要修改、提交或推送。` : "",
      `需求与验收标准：\n${i.description.slice(0, 3000)}`,
      (() => { const dv = deliveryOf(p); const ci = i.pr?.ci; return `这个项目的合并门禁：${dv.ci === "local" ? `只用本地验证（\`${dv.testCmd ?? ""}\`），GitHub CI 不作为门禁` : "GitHub CI（跑不起来时有本地验证命令就改用本地验证）"}。${ci ? `当前结果：${ci.source === "local" ? "本地验证" : "GitHub CI"} ${ci.state === "passing" ? "通过" : ci.state}${ci.sha ? `（提交 ${ci.sha.slice(0, 7)}）` : ""}。` : ""}判断能否合并时以门禁为准；验收标准里另有对 CI 的要求时，单独说明。`; })(),
      `最近的记录：\n${recent}`,
      `可选的决定：${choices.map((c) => `「${c}」`).join("、")}。${choices.includes("再给一轮") ? "\n- 再给一轮：3 轮已用完；离通过已经很近（只差一两条、方向是对的）时追加一轮，从现在的代码接着改，不从头来。写清这一轮只需要解决什么。" : ""}\n- 合并：你确认这次改动符合需求、风险可接受，代替人放行（测试和 CI 仍然必须通过）。\n- 退回：有必须修改的问题，写清楚要改什么，交回开发。\n- 重试：问题是偶发的或已经解除，让智能体从中断处接着做。\n- 等人：这件事确实需要人来判断（拿不准、涉及产品方向或高风险改动），写明需要人看什么。`,
      `没有人会接手，必须在这几个选项里选一个；拿不准时选风险最小的那个（能重试先重试，其次退回，最后才合并）。最后一行必须是「决定：${choices.join(" / ")}」之一，例如「决定：${choices[0]}」。`,
    ].filter(Boolean).join("\n\n");
    const r = await this.op(i.id, "lead-decide", () => this.runtime.callAgent(L.agent, input, { timeoutMs: 20 * 60_000, priority: 1 }).catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message })));
    const text = (r.result ?? "").trim();
    const said = /决定[:：]\s*(合并|退回|重试|再给一轮|等人)/.exec(text.split("\n").filter((l) => l.trim()).at(-1) ?? "")?.[1];
    // 没给出能执行的决定：按保守默认（重试 → 退回），不交给人；只有「合并」可选时不替它合并，下次巡检再问
    const fallback = choices.includes("重试") ? "重试" : choices.includes("再给一轮") ? "再给一轮" : choices.includes("退回") ? "退回" : undefined;
    const pick = said && choices.includes(said) ? said : fallback;
    const cur = this.getIssue(i.id)!;
    // 等负责人的这段时间里人已经处理了（状态变了）：不再动
    const now0 = classify(this.facts(cur));
    if (now0.code !== h.code || now0.rescue !== "lead") { this.addComment(cur.id, "system", "system", "🧭 负责人给出决定前这张单已经有了新进展，决定作废"); return false; }
    if (!pick) {
      // 只剩「合并」可选、负责人又没放行：不替它合并，也不交给人；下次巡检再问一次
      this.addComment(cur.id, L.agent, "lead", `🧭 负责人没有放行合并（${(r as { error?: string }).error ?? "最后一行不是「决定：合并」"}），下次巡检再看\n\n${text.slice(-2000)}`);
      this.leadLog(p, `${key} 负责人没有放行合并，下次巡检再看`);
      return true;
    }
    const byDefault = pick !== said;
    this.leadLog(p, `${key} 等人 ${mins} 分钟无回应，代为决定：${pick}${byDefault ? "（负责人没给出可执行的决定，按默认）" : ""}`);
    this.addComment(cur.id, L.agent, "lead", `🧭 代为决定：${pick}${byDefault ? `（负责人没给出可执行的决定${r.status !== "completed" ? `：${((r as { error?: string }).error ?? "").slice(0, 120)}` : ""}，按默认处理）` : ""}\n\n${text.slice(-4000)}`);
    cur.stuck = null;
    if (pick === "合并") {
      cur.mergeApproved = { by: L.agent, at: now() };
      if (cur.pr) { cur.pr.guard = null; cur.pr.reviewed = false; }
      cur.seniorSkipped = false;
      this.save(cur);
      await this.afterDeliver(cur);
    } else if (pick === "退回") {
      if (cur.pr) cur.pr.guard = null;
      cur.status = "todo"; cur.lifecycleDone = false; cur.resumeFrom = "do";
      this.save(cur);
      await this.syncStatusRemote(cur).catch(() => []);
      await this.startRun(this.getIssue(cur.id)!, L.agent);
    } else if (pick === "再给一轮") {
      cur.extraCycles = (cur.extraCycles ?? 0) + 1;
      cur.status = "todo"; cur.lifecycleDone = false; cur.resumeFrom = null; cur.phase = null;
      this.save(cur);
      this.addComment(cur.id, "system", "system", `🧭 负责人追加一轮（共 ${MAX_CYCLES + cur.extraCycles} 轮），从现在的代码接着改`);
      await this.startRun(this.getIssue(cur.id)!, L.agent);
    } else if (h.code === "no-pr") {
      // 代码没提交成 PR：重新审核没用（审核结论还是「没 PR」），要退回执行让开发重新汇报、由 Hub 提交
      cur.missingPrFixes = 0;
      this.save(cur);
      await this.missingPr(this.getIssue(cur.id)!);
    } else {
      this.save(cur);
      if (cur.status === "in_review" && cur.lifecycleDone) await this.afterDeliver(cur);
      else await this.startRun(this.getIssue(cur.id)!, L.agent);
    }
    return true;
  }
  /**
   * 补验用完仍有用例没验完（没发现缺陷）：交给项目负责人裁定「放行」还是「退回」，不交给人。
   * 常见是这台机器上就验不了的标准（要真实批次数据、要线上环境），补验多少次都一样。
   * 负责人没给出结论时按「放行」：没发现缺陷，后面还有评审和合并后的页面验收。
   */
  private async leadJudgeUnverified(i: Issue, runId: string, note: string, stage: "合并前检查" | "合并后页面验收"): Promise<{ pick: "放行" | "退回"; reason: string; byDefault: boolean }> {
    const L = this.leadOf(i), p = this.proj(i.projectId);
    const key = this.key(i);
    if (!L || !p || !this.store.getAgent(L.agent)) {
      this.addComment(i.id, "system", "system", `◌ ${stage}补验后仍有用例没验完（没发现缺陷），项目没有可用的负责人智能体，按没发现缺陷放行`);
      return { pick: "放行", reason: "项目没有负责人智能体，按没发现缺陷放行", byDefault: true };
    }
    this.addComment(i.id, "system", "system", `◌ ${stage}补验后仍有用例没验完（没发现缺陷）：${note.slice(0, 300)}\n交给 ${L.agent} 裁定放行还是退回`);
    this.emit("issue");
    const dir = this.workspace.enabledFor(p, this.store.getAgent(i.assignee ?? "") ?? undefined) ? this.workspace.dir(p, this.hubKey(i)) : null;
    const input = [
      `你是项目「${p.name}」的负责人。${key}「${i.title}」的${stage}补验了 2 次，没有发现缺陷，但下面这些用例仍然没验完。没有人会接手，由你裁定。`,
      `验收记录：\n${(this.qa?.failureReport?.(runId, this.shotDir) ?? note).slice(0, 6000)}`,
      `需求与验收标准：\n${i.description.slice(0, 3000)}`,
      dir ? `代码在 ${dir}，可以只读查看（不要修改、提交）。` : "",
      `最近的记录：\n${this.comments(i.id).slice(-6).map((c) => `[${c.author}] ${c.body.slice(0, 500)}`).join("\n\n")}`,
      [
        "可选的决定：",
        "- 放行：这几条在当前环境确实验不了（要真实批次数据、线上环境、人工签字等），已有证据（同型回归、单测、代码）足以说明改动是对的。写清放行依据，以及这条标准后面由哪一步验证（合并后页面验收 / 上线后的定时任务 / 下一张单）。",
        "- 退回：开发还能做点什么让它变得可验（补回放夹具、补测试、补证据），或者你从证据里看出了没被报出来的问题。写清楚具体要做什么，开发会照着改。",
        "不要选两次都会卡在同一处的做法：如果退回后开发也拿不到所需的数据，就应该放行并写明后续怎么验。",
        "最后一行必须是「决定：放行」或「决定：退回」。",
      ].join("\n"),
    ].filter(Boolean).join("\n\n");
    const r = await this.op(i.id, "lead-decide", () => this.runtime.callAgent(L.agent, input, { timeoutMs: 20 * 60_000, priority: 1 })
      .catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message })));
    const text = (r.result ?? "").trim();
    const lines = text.split("\n").filter((l) => l.trim());
    const said = /决定[:：]\s*(放行|退回)/.exec(lines.at(-1) ?? "")?.[1] as "放行" | "退回" | undefined;
    const reason = (said ? lines.slice(0, -1) : lines).join("\n").trim().slice(-3000) || (r as { error?: string }).error || "（没有说明）";
    const pick = said ?? "放行";
    this.leadLog(p, `${key} ${stage}没验完的用例：${pick}${said ? "" : "（负责人没给出结论，按没发现缺陷放行）"}`);
    this.addComment(i.id, L.agent, "lead", `🧭 ${stage}没验完的用例：${pick}${said ? "" : "（没给出明确结论，按没发现缺陷放行）"}\n\n${reason}`);
    return { pick, reason, byDefault: !said };
  }
  /**
   * 验收里有标准依赖别的工作项才能验（tester 报了 depends_on）：挂到那张单上。
   * 那张单的智能体在输入里看到这条待办，拿到数据后重跑；它交付后 Hub 回头在这张单上留言（见 releaseDependents）。
   * 同一张单的同一条标准只挂一次
   */
  private linkFollowUps(srcId: number, runId: string, list: { title: string; dependsOn: string; note: string }[]) {
    const src = this.getIssue(srcId);
    if (!src) return;
    const byDep = new Map<number, typeof list>();
    for (const x of list) {
      let dep: Issue | undefined;
      try { dep = this.find(x.dependsOn); } catch { continue; }
      if (dep.id === src.id) continue;
      byDep.set(dep.id, [...(byDep.get(dep.id) ?? []), x]);
    }
    for (const [depId, xs] of byDep) {
      const dep = this.getIssue(depId)!;
      const have = new Set((dep.followUps ?? []).filter((f) => f.fromId === src.id).map((f) => f.title));
      const fresh = xs.filter((x) => !have.has(x.title));
      if (!fresh.length) continue;
      dep.followUps = [...(dep.followUps ?? []), ...fresh.map((x) => ({ fromId: src.id, title: x.title, note: x.note.slice(0, 1500), runId, at: now() }))];
      this.save(dep);
      this.addComment(dep.id, "system", "system", `📌 ${this.key(src)} 有 ${fresh.length} 条验收标准要用这张单取回的数据才能验证，挂到这里：\n${fresh.map((x) => `- 「${x.title}」`).join("\n")}\n这张单拿到数据后，用它重跑 ${this.key(src)} 的这几条，结果写到 ${this.key(src)} 上。`);
      this.addComment(src.id, "system", "system", `📌 ${fresh.length} 条验收标准依赖 ${this.key(dep)} 取回的数据，这次没有验，已挂到 ${this.key(dep)} 上，数据回来后由它重跑：\n${fresh.map((x) => `- 「${x.title}」`).join("\n")}`, null);
    }
  }
  /**
   * 设计复核：同一条验收标准被测试用不同反例打回第 3 次，交给架构师（没有就交给负责人）裁定：
   * - 改法：给出设计层面的改法，开发照着改；
   * - 缩小标准：这条在现有设计下做不到 / 过宽，改写成能做到且有价值的标准（写回描述）；
   * - 拆单：部分反例超出本单范围（历史数据、别的模块），拆成新单，本单标准改写为剩下的部分。
   * 返回给开发的结论；拿不到结论返回 null（照常返工）
   */
  private async designReview(i: Issue, criterion: string, runId: string, times: number): Promise<{ pick: string; text: string } | null> {
    const p = this.proj(i.projectId);
    const who = this.store.getAgent("architect") ? "architect" : this.leadOf(i)?.agent;
    if (!p || !who) return null;
    const key = this.key(i);
    this.addComment(i.id, "system", "system", `🏛 「${criterion}」已被测试打回 ${times} 次（每次反例不同），交给 ${who} 做设计复核`);
    this.emit("issue");
    const dir = this.workspace.enabledFor(p, this.store.getAgent(i.assignee ?? "") ?? undefined) ? this.workspace.dir(p, this.hubKey(i)) : null;
    const input = [
      `你是项目「${p.name}」的架构师。${key}「${i.title}」的验收标准「${criterion}」已经被测试用不同的反例打回 ${times} 次，开发每次只修了那一个复现。没有人会接手，由你裁定。`,
      `需求与验收标准：\n${i.description.slice(0, 4000)}`,
      `这几次打回的记录（最新在前）：\n${this.testFailures(i).reverse().map((x) => x.report).join("\n\n---\n\n").slice(0, 9000)}`,
      dir ? `代码在 ${dir}（分支相对主干的改动：git -C ${dir} diff origin/${baseOf(p)}...HEAD --stat）。只读，不要修改、提交。` : "",
      [
        "三选一：",
        "- 改法：这条能做到，问题在设计。写出它依赖的不变量、设计层面的改法（数据结构 / 聚合口径 / 在哪一层保证），以及应该补的覆盖测试。",
        "- 缩小标准：这条在现有设计下做不到或要求过宽（例如缺价混在同一桶时两种聚合数学上对不上）。给出改写后、能做到且有价值的标准，并说明理由。",
        "- 拆单：部分反例超出本单范围（升级前的历史数据、别的模块的问题）。给出本单保留的标准写法，以及拆出去的新单标题和说明。",
        "输出格式（每项单独一行开头）：",
        "新标准：<缩小标准 / 拆单时必填：替换原来那条的完整写法>",
        "拆出：<拆单时必填：新单标题>",
        "最后一行必须是「决定：改法」「决定：缩小标准」或「决定：拆单」。",
      ].join("\n"),
    ].filter(Boolean).join("\n\n");
    const r = await this.op(i.id, "design-review", () => this.runtime.callAgent(who, input, { timeoutMs: 25 * 60_000, priority: 1 })
      .catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message })));
    const text = (r.result ?? "").trim();
    const lines = text.split("\n").filter((l) => l.trim());
    const pick = /决定[:：]\s*(改法|缩小标准|拆单)/.exec(lines.at(-1) ?? "")?.[1];
    if (!pick) { this.addComment(i.id, "system", "system", `🏛 设计复核没有给出结论（${(r as { error?: string }).error ?? "最后一行不是「决定：…」"}），照常返工`); return null; }
    const body = lines.slice(0, -1).filter((l) => !/^(新标准|拆出)[:：]/.test(l.trim())).join("\n").slice(-5000);
    const newCrit = /^新标准[:：]\s*(.+)$/m.exec(text)?.[1]?.trim();
    const split = /^拆出[:：]\s*(.+)$/m.exec(text)?.[1]?.trim();
    const cur = this.getIssue(i.id)!;
    const notes: string[] = [];
    if ((pick === "缩小标准" || pick === "拆单") && newCrit) {
      // 描述里把原来那条换成新写法（只换验收标准里那一行）
      const ls = cur.description.split("\n");
      const k = ls.findIndex((l) => extractCriteria(l.trim()).length && l.includes(criterion.slice(0, Math.min(30, criterion.length))));
      if (k >= 0) { ls[k] = ls[k].replace(/^(\s*(?:[-*+]|\d+[.)、])\s*(?:\[[ xX]\]\s*)?).*$/, `$1${newCrit}（${who} 设计复核改写，原：${criterion.slice(0, 80)}）`); cur.description = ls.join("\n"); notes.push(`验收标准已改写为：${newCrit}`); }
      cur.criterionFails = { ...(cur.criterionFails ?? {}), [criterion]: 0 };
    }
    this.save(cur);
    if (pick === "拆单" && split) {
      try {
        const v = await this.create({ projectId: cur.projectId, title: split, description: `从 ${key} 拆出（${who} 设计复核）：\n\n${body.slice(0, 3000)}`, assignee: cur.assignee, parent: String(cur.id), status: "todo", priority: cur.priority }, who);
        notes.push(`拆出新单 ${v.key}「${split}」`);
      } catch (e) { notes.push(`拆单失败：${(e as Error).message}`); }
    }
    this.addComment(i.id, who, "lead", `🏛 设计复核：${pick}${notes.length ? `\n\n${notes.map((n) => `- ${n}`).join("\n")}` : ""}\n\n${body}`);
    return { pick, text: `${body}${notes.length ? `\n\n${notes.join("；")}` : ""}` };
  }
  /**
   * 智能体需要别人拍板时（谁来决定、能不能放行、数据从哪来…）：当场交给项目负责人答复，答复回到同一次运行。
   * 全流程无人：负责人必须给出可执行的决定；它自己也拿不准时选最保守、不阻塞的做法并写明假设。
   */
  /**
   * 直通判错了：转回完整流程，从「需求理解」重新开始。不算返工轮次——
   * 问题出在当初的判定，不是开发做得不对，不该占掉它的三轮机会。
   */
  private escalate(i: Issue, why: string, runId: string | null = null): string {
    i.express = false;
    i.escalated = (i.escalated ?? 0) + 1;
    // 还开着的阶段记录先收尾，否则会留下两条 active，单子会被当成「生命周期没走完」
    for (const r of i.phases) if (r.result === "active") { r.result = "cancelled"; r.endedAt = now(); r.note = r.note || "转回完整流程"; }
    this.enterPhase(i, "understand");
    this.save(i);
    this.addComment(i.id, "system", "system", `↑ 转回完整流程：${why}`, runId);
    this.emit("issue");
    return `这张单本来走直通模式（只做执行 + 合并前检查），现在转回完整流程：${why}。\n请从「需求理解」重新开始，按 需求理解 → 计划 → 执行 → 测试 → 评审 的顺序走，每个阶段调用 report_phase 汇报。工作目录里已有的改动都还在，不用推倒重来。`;
  }
  /**
   * 负责人分诊：这张单是不是很小的改动。是就走直通（执行 + 合并前检查），跳过需求理解、计划、评审和页面验收。
   * 每张单只判一次；负责人关闭、没开这项职责、Hotfix、升级过的都不判。判不出来按完整流程走。
   */
  /** 这张单要不要分诊（纯判断，不调模型）：不要时调用方完全不 await，时序和没有这个功能时一样 */
  private needsTriage(i: Issue): boolean {
    if (i.triaged || i.express !== undefined || i.labels.includes("hotfix") || (i.escalated ?? 0) > 0) return false;
    // 只在第一次运行前判：已经走了一半的单不能中途改流程
    if ((i.cycle ?? 0) > 0 || i.phases.length) return false;
    const L = this.leadOf(i);
    // duties.express 缺省为开：这个功能之前建的项目，存库里没有这个键，前端也是按「没写 = 开」显示的
    return !!this.proj(i.projectId) && !!L && L.duties.express !== false && !!this.store.getAgent(L.agent);
  }
  private async triage(i: Issue): Promise<void> {
    if (!this.needsTriage(i)) return;
    const p = this.proj(i.projectId)!;
    const L = this.leadOf(i)!;
    // 只落分诊自己的字段：调用方（startRun）手里的 i 还有没保存的改动，整份存回去会把它们提前写进库
    const mark = (patch: Partial<Issue>) => {
      const cur = this.getIssue(i.id);
      if (!cur) return;
      Object.assign(cur, patch);
      this.save(cur);
      Object.assign(i, patch);
    };
    mark({ triaged: true });
    const key = this.key(i);
    const input = [
      `你是项目「${p.name}」的负责人。${key}「${i.title}」马上要开始做，先判定它走哪条流程。`,
      `## 需求\n${i.description.slice(0, 3000) || "（无描述）"}`,
      [
        "两条流程：",
        "- 直通：开发直接改，改完跑一次合并前检查就交给人验收。没有需求理解、计划和评审。",
        "- 完整：需求理解 → 计划 → 执行 → 测试 → 评审，五个阶段都走。",
        "",
        "判直通的标准（全部满足才算）：",
        "1. 要改什么已经写得很清楚，不需要再问人，也不需要先调研；",
        "2. 预计只动一两个文件、几十行以内，不涉及接口、数据结构、迁移、权限、支付这类改动；",
        "3. 做错了后果很小、容易看出来（文案、样式、配置、日志、常量、补一条校验等）。",
        "拿不准就判完整——完整流程只是慢一点，直通判错了要返工。",
        "最后一行必须是「判定：直通」或「判定：完整」，前面用一句话说明理由。",
      ].join("\n"),
    ].join("\n\n");
    const r = await this.op(i.id, "triage", () => this.runtime.callAgent(L.agent, input, { timeoutMs: 5 * 60_000, priority: 1 })
      .catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message })));
    const text = (r.result ?? "").trim();
    const lines = text.split("\n").filter((l) => l.trim());
    const said = /判定[:：]\s*(直通|完整)/.exec(lines.at(-1) ?? "")?.[1];
    mark({ express: said === "直通" });
    const why = (said ? lines.slice(0, -1) : lines).join(" ").trim().slice(0, 300);
    if (said) {
      this.addComment(i.id, L.agent, "lead", `🧭 分诊：走${said}流程。${why}`);
      this.leadLog(p, `分诊 ${key}「${i.title}」：${said}流程`);
    }
    this.emit("issue");
  }
  async askLead(i: Issue, question: string, asker: string, runId: string | null = null): Promise<string> {
    const p = this.proj(i.projectId);
    const L = this.leadOf(i);
    if (!p || !L || !this.store.getAgent(L.agent))
      return "这个项目没有负责人智能体。按最保守、不阻塞流程的做法自行决定，把假设写进 comment_issue，然后继续。";
    const key = this.key(i);
    this.addComment(i.id, asker, "agent", `❓ 请负责人决定：${question.slice(0, 1500)}`, runId);
    this.emit("issue");
    const recent = this.comments(i.id).filter((c) => c.kind !== "system").slice(-8).map((c) => `[${c.author}] ${c.body.slice(0, 800)}`).join("\n\n");
    const input = [
      `你是项目「${p.name}」的负责人。${asker} 在做 ${key}「${i.title}」（当前阶段：${PHASE_LABEL[i.phase ?? ""] ?? "—"}）时需要你拍板：`,
      question,
      `需求与验收标准：\n${i.description.slice(0, 3000)}`,
      `最近的记录：\n${recent}`,
      i.express ? "这张单走的是直通模式：只有「执行」和一次合并前检查，没有需求理解、计划和评审。如果从这个问题看它其实不小（要改多个模块、要动接口或数据结构、需求本身还没定），把最后一行写成「决定：转完整流程」，Hub 会让它从需求理解重新开始。" : "",
      [
        "全流程没有人参与，你的答复就是最终决定，它会直接交回给开发接着做。要求：",
        "- 给出明确、可执行的决定，覆盖之前任何让它「等」的指示（例如「没有新样本不要送验」这类）。",
        "- 拿不准时选最保守、不阻塞流程的做法，写明假设；需要外部数据 / 账号 / 环境才能验证的，不要让它等——说明先做到哪一步、剩下的怎么交给验收（本机验不了的标准不拦验收）或挂到哪张单上。",
        "- 不要回答「等人」「请人确认」：没有人会回复。",
      ].join("\n"),
    ].join("\n\n");
    const r = await this.op(i.id, "lead-decide", () => this.runtime.callAgent(L.agent, input, { timeoutMs: 15 * 60_000, priority: 1 })
      .catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message })));
    const answerRaw = (r.result ?? "").trim();
    if (i.express && /决定[:：]\s*转完整流程/.test(answerRaw.split("\n").filter((l) => l.trim()).at(-1) ?? "")) {
      const cur = this.getIssue(i.id);
      if (cur) {
        this.addComment(i.id, L.agent, "lead", `🧭 答复 ${asker}：\n\n${answerRaw.slice(0, 4000)}`, runId);
        this.leadLog(p, `${key} 判定为不适合直通，转回完整流程`);
        return this.escalate(cur, `负责人看过 ${asker} 的问题后判定它不是小改动`, runId);
      }
    }
    const answer = answerRaw || `负责人没能给出答复（${(r as { error?: string }).error ?? "空回复"}）：按最保守、不阻塞流程的做法自行决定，把假设写进 comment_issue，然后继续。`;
    this.addComment(i.id, L.agent, "lead", `🧭 答复 ${asker}：\n\n${answer.slice(0, 4000)}`, runId);
    this.leadLog(p, `答复 ${key} 的 ${asker}：${answer.replace(/\s+/g, " ").slice(0, 80)}`);
    return answer;
  }
  /**
   * 规则改了之后，回头处理之前被「本机验不了」卡住的单：最近一次合并前检查只差本机验不了的标准
   * （tester 跑过、至少一条通过、没发现缺陷），按现在的规则改判为通过，直接进入评审接着走，不再重跑验收。
   * 返回处理了哪些单
   */
  async rejudgeUnverified(): Promise<string[]> {
    const done: string[] = [];
    for (const i of this.issues().filter((x) => (x.status === "todo" || x.status === "in_progress") && !this.activeRun(x.id) && !x.lifecycleDone)) {
      const rec = i.phases.findLast((r) => r.phase === "test" && r.qaRun);
      // 这次测试之后没有再交付过新代码、也没有再测过（可以跨轮：新一轮只走了需求理解 / 计划、执行一直没完成也算）
      if (!rec) continue;
      const after = i.phases.slice(i.phases.lastIndexOf(rec) + 1);
      if (after.some((r) => (r.phase === "do" && r.result === "pass") || r.phase === "test" || r.phase === "review")) continue;
      const note = this.qa?.rejudge?.(rec.qaRun!);
      if (!note) continue;
      const cur = this.getIssue(i.id)!;
      const r2 = cur.phases.findLast((r) => r.phase === "test" && r.qaRun === rec.qaRun)!;
      r2.result = "pass"; r2.endedAt ??= now(); r2.note = `${note}（按现在的规则重判）`;
      // 测试之后因为「没验完」退回执行留下的记录作废
      for (const r of cur.phases.filter((r) => r.phase === "do" && cur.phases.indexOf(r) > cur.phases.indexOf(r2) && r.result !== "pass")) { r.result = "cancelled"; r.endedAt ??= now(); }
      cur.status = "in_progress";
      cur.stuck = null; cur.waitingSlot = false; cur.resumeFrom = null; cur.testRetries = 0;
      this.enterPhase(cur, "review");
      if (cur.pr) cur.pr.checks = "passing";
      this.save(cur);
      this.addComment(cur.id, "system", "system", `✓ 按现在的规则重判 ${rec.qaRun}：${note}。本机验不了的标准不拦验收，直接进入「评审」`);
      await this.startRun(this.getIssue(cur.id)!, "规则重判", { resume: true });
      done.push(this.key(cur));
    }
    this.emit("issue");
    return done;
  }
  /** 等你处理的工作项，等得最久的在前 */
  waiting() {
    const its = new Map(this.issues().map((i) => [i.id, i]));
    return this.store.handoffsOpen().filter((h) => h.to === "human" && its.has(h.issueId)).sort((a, b) => a.at.localeCompare(b.at))
      .map((h) => { const i = its.get(h.issueId)!; return { key: this.key(i), title: i.title, projectId: i.projectId, code: h.code, reason: h.reason, since: h.at, due: h.due }; });
  }
  /** 最近 days 天，时间花在等谁上（分钟），按项目和去向汇总 */
  waitStats(days = 7) {
    const its = new Map(this.issues().map((i) => [i.id, i]));
    const out = new Map<string, { projectId: string; to: string; minutes: number; n: number }>();
    for (const r of this.store.handoffMinutes(new Date(Date.now() - days * 86400_000).toISOString())) {
      const i = its.get(r.issueId);
      if (!i || r.to === "none") continue;
      const k = `${i.projectId}|${r.to}`;
      const o = out.get(k) ?? { projectId: i.projectId, to: r.to, minutes: 0, n: 0 };
      o.minutes += r.minutes; o.n += r.n;
      out.set(k, o);
    }
    return [...out.values()].map((o) => ({ ...o, minutes: Math.round(o.minutes) }));
  }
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
  private comments(issueId: number): Comment[] { return this.snapshot().comments.get(issueId) ?? []; }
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
  private runsOf(issueId: number): Task[] { return this.store.listTasks({ issueId, rootsOnly: true, limit: 200 }).reverse(); }
  private activeRun(issueId: number): Task | undefined { return this.runsOf(issueId).find((t) => !TERMINAL.has(t.status)); }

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
  private costCache: { v: number; map: Map<string, number> } | null = null;
  private runCost(t: Task): number {
    // 按写入次数失效，不按时间：刚跑完的运行要立刻看到花销
    if (this.costCache?.v !== this.store.taskVersion) this.costCache = { v: this.store.taskVersion, map: this.store.costByRoot() };
    return this.costCache.map.get(t.id) ?? t.cost;
  }

  // ======================= 项目 =======================
  projects() {
    return this.projectsRaw().map((p) => {
      const its = this.issues().filter((i) => i.projectId === p.id);
      return { ...p, simRemote: undefined, counts: { total: its.length, open: its.filter((i) => !["done", "canceled"].includes(i.status)).length, inProgress: its.filter((i) => i.status === "in_progress").length, review: its.filter((i) => i.status === "in_review").length } };
    });
  }
  saveProject(input: { name: string; key: string; description?: string; sync?: Partial<Project["sync"]>; linear?: Partial<LinearBinding> | null; env?: Partial<Project["env"]>; delivery?: Partial<Delivery>; flow?: { agentPush?: Partial<Flow["agentPush"]>; start?: Partial<Handoff>; deliver?: Partial<Handoff> } }, origId?: string): Project {
    const key = String(input.key ?? "").trim().toUpperCase();
    if (!input.name?.trim()) throw new WorkError("项目名称不能为空");
    if (!/^[A-Z][A-Z0-9]{1,5}$/.test(key)) throw new WorkError("前缀为 2–6 位大写字母或数字，且以字母开头");
    if (this.projectsRaw().some((p) => p.key === key && p.id !== origId)) throw new WorkError(`前缀 ${key} 已被其他项目使用`);
    let p = origId ? this.proj(origId) : undefined;
    if (!p) p = { id: "p_" + Math.random().toString(36).slice(2, 8), name: "", key, description: "", createdAt: now(), nextNumber: 1, repo: null, sync: { mode: "off", importScope: "all", importLabel: "agent", pushNew: true, postDeliverable: true, source: "manual" }, linear: null, lastSyncAt: null, pendingRemote: 0, lead: defaultLead(), env: { baseUrl: "", preview: "", accounts: [] } };
    p.name = input.name.trim();
    p.key = key;
    p.description = input.description ?? p.description;
    if (input.sync) p.sync = { ...p.sync, ...input.sync };
    if (input.env) p.env = { ...p.env, ...input.env };
    if (input.flow) {
      const f = flowOf(p);
      p.flow = { agentPush: { ...f.agentPush, ...(input.flow.agentPush ?? {}) }, start: { ...f.start, ...(input.flow.start ?? {}) }, deliver: { ...f.deliver, ...(input.flow.deliver ?? {}) } };
    }
    if (input.delivery) {
      const d = { ...deliveryOf(p), ...input.delivery };
      d.baseBranch = String(d.baseBranch ?? "").trim();
      if (d.baseBranch && !/^[\w./-]+$/.test(d.baseBranch)) throw new WorkError("基线分支名不合法");
      d.localPath = String(d.localPath ?? "").trim();
      if (d.mode === "local" && !d.localPath) throw new WorkError("本地合并需要填写本机仓库目录");
      p.delivery = d;
    }
    if (input.linear !== undefined) {
      p.linear = input.linear === null ? null : { ...(p.linear ?? defaultLinear({ id: "", key: "", name: "" })), ...input.linear };
      if (p.linear?.autoRun) p.linear.autoRun = normalizeAutoRun(p.linear.autoRun);
      if (p.linear?.teamId) this.linearStates.delete(p.linear.teamId);
    }
    this.saveProj(p);
    this.emit("project");
    // 改了自动执行范围：立即按新范围过一遍已导入的 issue，不必等下次同步
    if (input.linear?.autoRun) void this.linearAutoPass(p.id).catch(() => {});
    return p;
  }
  deleteProject(id: string) {
    for (const i of this.issues().filter((x) => x.projectId === id)) this.remove(i.id);
    this.store.docDelete("projects", id);
    this.emit("project");
  }
  async connectRepo(id: string, fullName: string) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(fullName)) throw new WorkError("仓库格式应为 owner/repo");
    if (this.projectsRaw().some((p) => p.id !== id && p.repo?.fullName === fullName)) throw new WorkError(`${fullName} 已绑定其他项目（一个仓库只能绑定一个项目）`);
    const p = this.proj(id)!;
    if (this.github.available()) {
      const info = await this.github.repo(fullName);
      p.repo = { fullName, defaultBranch: info.default_branch };
    } else if (this.simulate) {
      p.repo = { fullName, defaultBranch: "main" };
      p.simRemote = [{ number: 3, title: "README 补充快速开始", body: "新人反馈不知道如何启动。", labels: ["docs", "agent"] }, { number: 5, title: "CI 偶发超时", body: "e2e 测试偶尔超过 10 分钟。", labels: ["bug"] }];
      p.simGhNext = 6;
    } else throw new WorkError("请先在「设置 → GitHub」配置 Token");
    if (p.sync.mode === "off") p.sync.mode = "two_way";
    // 绑定仓库本身就是"要用这个来源"，所以从「仅手动」自动提升；
    // 已经选了 Linear 的不动——绑仓库是为了推代码，不是把 issue 来源改成 GitHub
    if (!p.sync.source || p.sync.source === "manual") p.sync.source = "github";
    p.pendingRemote = p.simRemote?.length ?? 0;
    this.syncLog(id, "ok", `已绑定仓库 ${fullName}`);
    this.saveProj(p);
    this.emit("project");
    // 第一次绑定仓库：先做一次不调模型、不执行命令的静态检查，给出配置初稿
    if (!this.simulate && !this.onboardOf(id)) void this.inspectRepo(id).catch(() => {});
  }

  // ======================= 新项目自动接入：检查仓库，给出配置初稿 =======================
  onboardOf(projectId: string) { return this.store.docGet<Onboard>("onboard", projectId) ?? null; }
  private putOnboard(o: Onboard) { this.store.docPut("onboard", o.projectId, o); this.emit("project"); }
  /** 静态检查：识别技术栈、候选命令、受保护路径、CI 情况（不调模型、不执行仓库里的命令） */
  async inspectRepo(projectId: string): Promise<Onboard> {
    const p = this.proj(projectId);
    if (!p?.repo) throw new WorkError("项目还没有绑定仓库");
    const dir = await this.workspace.prepare(p, "ONBOARD");
    const r = inspectDir(dir);
    let ci: Onboard["ci"] = null;
    if (this.github.available()) ci = { workflows: await this.github.hasWorkflows(p.repo.fullName).catch(() => false), lastConclusion: await this.github.lastRunConclusion(p.repo.fullName, baseOf(p)).catch(() => null) };
    const old = this.onboardOf(projectId);
    const keep = (it: OnboardItem) => old?.items.find((x) => x.kind === it.kind && x.value === it.value && x.status !== "pending")?.status ?? "pending";
    const items: OnboardItem[] = [];
    const guard = this.settings.guard();
    for (const pp of r.paths) if (!guard.protectedPaths.includes(pp.glob)) items.push({ id: `path:${pp.glob}`, kind: "path", label: `受保护路径 ${pp.glob}`, value: pp.glob, why: pp.why, status: "pending" });
    if (r.files.includes("scripts/preview.sh") && !p.env?.previewCmd) items.push({ id: "previewCmd", kind: "previewCmd", label: "本地预览命令 scripts/preview.sh", value: "scripts/preview.sh", why: "仓库里有 scripts/preview.sh", status: "pending" });
    const o: Onboard = { id: projectId, projectId, at: now(), status: "inspected", stack: r.stack, parts: r.parts, commands: r.commands, items: items.map((x) => ({ ...x, status: keep(x) })), problems: r.problems, ci };
    if (ci && !ci.workflows) o.problems.push("仓库没有配置 GitHub Actions：合并门禁只能用本地验证");
    else if (ci?.lastConclusion && ci.lastConclusion !== "success") o.problems.push(`基线分支上最近一次 CI 的结论是 ${ci.lastConclusion}`);
    this.putOnboard(o);
    return o;
  }
  /** 试跑候选命令：在接入用的工作目录里依次执行（写入隔离下），记录成败和耗时，总时长 15 分钟 */
  async trialOnboard(projectId: string, opts: { budgetMs?: number } = {}): Promise<Onboard> {
    const p = this.proj(projectId);
    const o = this.onboardOf(projectId) ?? await this.inspectRepo(projectId);
    if (!p?.repo) throw new WorkError("项目还没有绑定仓库");
    if (o.status === "trying") throw new WorkError("正在试跑");
    const dir = await this.workspace.prepare(p, "ONBOARD");
    o.status = "trying"; this.putOnboard(o);
    // 仓库里的安装脚本可能执行任意代码：能用沙箱就在写入隔离下跑
    let wrap = (c: string) => c;
    if (sandboxAvailable()) {
      const f = join(this.workspace.root, "tmp", `onboard-${projectId}.sb`);
      mkdirSync(join(f, ".."), { recursive: true });
      writeFileSync(f, sandboxProfile(writablePaths({ cwd: dir, extra: this.settings.guard().writeAllow ?? [] })));
      wrap = (c) => `/usr/bin/sandbox-exec -f ${JSON.stringify(f)} /bin/sh -c ${JSON.stringify(c)}`;
    }
    const budget = opts.budgetMs ?? 15 * 60_000;
    const t0 = Date.now();
    let installFailed = false;
    for (const c of o.commands) {
      const left = budget - (Date.now() - t0);
      if (left < 5000) { c.skipped = "试跑总时长用完"; continue; }
      if (installFailed && c.kind === "check") { c.skipped = "安装依赖失败，没有继续"; continue; }
      const s = Date.now();
      const r = await this.workspace.runIn(dir, wrap(c.cmd), Math.min(left, 10 * 60_000), { CI: "true" });
      Object.assign(c, { ok: r.ok, secs: Math.round((Date.now() - s) / 1000), tail: r.ok ? "" : r.output.slice(-1500), skipped: undefined });
      if (!r.ok && c.kind === "install") installFailed = true;
      this.putOnboard(o);
    }
    const okCmds = o.commands.filter((c) => c.ok).map((c) => c.cmd);
    const hasCheck = o.commands.some((c) => c.ok && c.kind === "check");
    o.items = o.items.filter((x) => x.kind !== "testCmd" && x.kind !== "ci");
    if (hasCheck) {
      const testCmd = okCmds.join(" && ");
      const secs = o.commands.filter((c) => c.ok).reduce((n, c) => n + (c.secs ?? 0), 0);
      o.items.unshift({ id: "testCmd", kind: "testCmd", label: `本地验证命令：${testCmd}`, value: testCmd, why: `试跑全部通过，合计约 ${secs} 秒`, status: deliveryOf(p).testCmd === testCmd ? "applied" : "pending" });
      const ci = o.ci?.workflows && o.ci.lastConclusion === "success" ? "github" : "local";
      o.items.splice(1, 0, { id: "ci", kind: "ci", label: ci === "github" ? "测试门禁：GitHub CI" : "测试门禁：只用本地验证", value: ci, why: ci === "github" ? "仓库有 GitHub Actions，且基线分支最近一次通过" : o.ci?.workflows ? "仓库有 GitHub Actions，但最近一次没有通过（或查不到）" : "仓库没有配置 GitHub Actions", status: (deliveryOf(p).ci ?? "github") === ci && !!deliveryOf(p).testCmd ? "applied" : "pending" });
    }
    const bad = o.commands.filter((c) => c.ok === false);
    o.problems = o.problems.filter((x) => !/^试跑失败/.test(x));
    for (const c of bad) o.problems.push(`试跑失败：\`${c.cmd}\`（${c.secs} 秒）`);
    o.status = "tried";
    this.putOnboard(o);
    return o;
  }
  /** 项目知识初稿：交给负责人（没有就用 architect）读仓库后写 3 到 8 条 */
  async draftKnowledge(projectId: string): Promise<Onboard> {
    const p = this.proj(projectId);
    const o = this.onboardOf(projectId) ?? await this.inspectRepo(projectId);
    if (!p?.repo) throw new WorkError("项目还没有绑定仓库");
    const who = p.lead.mode !== "off" && this.store.getAgent(p.lead.agent) ? p.lead.agent : this.store.getAgent("architect") ? "architect" : null;
    if (!who) throw new WorkError("没有可以撰写项目知识的智能体（需要项目负责人或 architect）");
    const dir = this.workspace.dir(p, "ONBOARD");
    const readme = (() => { for (const f of ["README.md", "readme.md", "README"]) { try { return readFileSync(join(dir, f), "utf8").slice(0, 4000); } catch { /* 没有 */ } } return ""; })();
    const existing = this.settings.knowledge(projectId).map((k) => `- [${k.kind}] ${k.text}`).join("\n");
    const input = [
      `你在帮项目「${p.name}」（仓库 ${p.repo.fullName}）写项目知识：之后每个智能体做这个项目的工作项时都会读到。代码在 ${dir}，可以读文件、列目录，**不要修改任何文件，不要运行安装或构建命令**。`,
      `已识别的技术栈：${o.stack.join("、") || "（未识别）"}`,
      `候选的验证命令：${o.commands.map((c) => c.cmd).join("；") || "（无）"}`,
      readme ? `README 开头：\n${readme}` : "仓库没有 README。",
      existing ? `已有的项目知识（不要重复）：\n${existing}` : "",
      "写 3 到 8 条，每条一两句话，只写读代码能确认的事实和约定：技术栈与版本、目录结构（什么东西放在哪）、命名和代码风格、测试怎么写放在哪怎么跑、本地怎么启动、容易踩的坑。不要写空话（如「代码要清晰」）。",
      '最后输出一个 ```json 代码块：{"items":[{"kind":"约定|架构|测试|坑","text":"……"}]}',
    ].filter(Boolean).join("\n\n");
    const r = await this.runtime.callAgent(who, input, { timeoutMs: 20 * 60_000, priority: 3 }).catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message }));
    const raw = [...(r.result ?? "").matchAll(/```json\s*([\s\S]*?)```/g)].at(-1)?.[1];
    let got: { kind: string; text: string }[] = [];
    try { got = (JSON.parse(raw ?? "{}").items ?? []).filter((x: { text?: string }) => typeof x?.text === "string" && x.text.trim()).slice(0, 8); } catch { /* 解析失败 */ }
    if (!got.length) throw new WorkError(r.status === "completed" ? "没有拿到可用的项目知识初稿" : `撰写失败：${(r as { error?: string }).error ?? r.status}`);
    o.items = [...o.items.filter((x) => x.kind !== "knowledge" || x.status !== "pending"), ...got.map((k, n) => ({ id: `k${Date.now()}-${n}`, kind: "knowledge" as const, label: `项目知识 [${k.kind || "约定"}]`, value: `${k.kind || "约定"}|${k.text.trim()}`, why: `由 ${who} 读仓库后撰写`, status: "pending" as const }))];
    this.putOnboard(o);
    return o;
  }
  /** 采纳或忽略一项建议；采纳时可以带上人改过的值 */
  applyOnboard(projectId: string, itemId: string, apply: boolean, edited?: string) {
    const o = this.onboardOf(projectId);
    const it = o?.items.find((x) => x.id === itemId);
    const p = this.proj(projectId);
    if (!o || !it || !p) throw new WorkError("找不到这项建议");
    if (apply) {
      const v = (edited ?? it.value).trim();
      if (it.kind === "testCmd") { p.delivery = { ...deliveryOf(p), testCmd: v }; this.saveProj(p); }
      if (it.kind === "ci") { p.delivery = { ...deliveryOf(p), ci: v === "local" ? "local" : "github" }; this.saveProj(p); }
      if (it.kind === "previewCmd") { p.env = { ...(p.env ?? { baseUrl: "", preview: "", accounts: [] }), previewCmd: v }; this.saveProj(p); }
      if (it.kind === "path") { const g = this.settings.guard(); if (!g.protectedPaths.includes(v)) this.settings.patch({ guard: { ...g, protectedPaths: [...g.protectedPaths, v] } }); }
      if (it.kind === "knowledge") { const [kind, ...t] = v.split("|"); this.settings.addKnowledge(projectId, kind || "约定", t.join("|") || v, "自动接入"); }
      if (edited) it.value = v;
    }
    it.status = apply ? "applied" : "ignored";
    this.putOnboard(o);
    return o;
  }
  /** 新建仓库时可选的归属：自己的账号 + 所在组织 */
  async githubOwners(): Promise<{ login: string; org: boolean }[]> {
    const gh = this.settings.get().github;
    if (this.simulate && !this.github.available()) return [{ login: gh?.login || "demo", org: false }];
    if (!this.github.available()) throw new WorkError("请先在「设置 → 集成」连接 GitHub");
    const [me, orgs] = await Promise.all([this.github.user(), this.github.orgs().catch(() => [] as string[])]);
    return [{ login: me.login, org: false }, ...orgs.map((login) => ({ login, org: true }))];
  }

  /** 新建 GitHub 仓库（带 README 初始化）并绑定到项目 */
  async createRepo(id: string, input: { owner?: string | null; org?: boolean; name: string; private?: boolean; description?: string }) {
    const p = this.proj(id);
    if (!p) throw new WorkError("项目不存在", 404);
    if (p.repo) throw new WorkError(`项目已绑定 ${p.repo.fullName}，先解绑再新建`);
    const name = (input.name ?? "").trim();
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(name) || /^\.+$/.test(name)) throw new WorkError("仓库名只能包含字母、数字、点、横线和下划线，最长 100 个字符");
    let full: string;
    if (this.simulate && !this.github.available()) {
      full = `${input.owner || this.settings.get().github?.login || "demo"}/${name}`;
    } else {
      if (!this.github.available()) throw new WorkError("请先在「设置 → 集成」连接 GitHub");
      try {
        const r = await this.github.createRepo({ org: input.org ? input.owner : null, name, private: input.private !== false, description: input.description ?? p.description });
        full = r.full_name;
      } catch (e) {
        const m = (e as Error).message;
        if (/→ 422/.test(m) && /already exists/i.test(m)) throw new WorkError(`仓库 ${input.owner ? input.owner + "/" : ""}${name} 已存在，换个名字，或直接选择已有仓库绑定`);
        if (/→ (403|404)/.test(m)) throw new WorkError("令牌没有创建仓库的权限：classic token 需要勾选 repo；细粒度令牌需要「All repositories」并给 Administration 读写权限（建到组织下还要组织允许）");
        throw new WorkError(`新建仓库失败：${m}`);
      }
    }
    this.settings.addGithubRepo(full);
    this.syncLog(id, "ok", `已新建仓库 ${full}${input.private === false ? "（公开）" : "（私有）"}`);
    await this.connectRepo(id, full);
    return this.proj(id)!.repo;
  }
  disconnectRepo(id: string) {
    const p = this.proj(id)!;
    this.syncLog(id, "warn", `已解绑仓库 ${p.repo?.fullName}；已关联的工作项保留 GitHub 编号但不再同步`);
    p.repo = null;
    p.sync.mode = "off";
    this.saveProj(p);
    this.emit("project");
  }
  private syncLog(projectId: string, kind: string, text: string) {
    this.store.docPut("synclog", this.store.nextSeq("synclog"), { id: Date.now(), projectId, at: now(), kind, text });
  }
  syncLogOf(projectId: string) { return this.store.docList("synclog").filter((l) => l.projectId === projectId).reverse().slice(0, 30); }
  /**
   * 工作项的权威来源，三选一，互斥。
   * GitHub 绑定只负责代码与 PR，不等于「issue 从 GitHub 来」——两边都导入会让同一件活在板上出现两次，
   * 也说不清哪边改了算数，所以这里不提供 both。老数据里的 both 折算成有 Linear 就用 Linear。
   */
  private sourceOf(p?: Project): "github" | "linear" | "manual" {
    const v = p?.sync.source as string | undefined;
    if (v === "github" || v === "linear" || v === "manual") return v;
    if (v === "both") return p?.linear ? "linear" : "github";
    if (p?.linear) return "linear";
    if (p?.repo) return "github";
    return "manual";
  }
  private fromGithub = (p?: Project) => this.sourceOf(p) === "github";
  private fromLinear = (p?: Project) => this.sourceOf(p) === "linear";

  private sourceLabel(p?: Project) {
    return { github: "GitHub 仓库", linear: "Linear 团队", manual: "仅手动创建" }[this.sourceOf(p)];
  }
  /** 定时任务挑选项目用：同步开着就要跑（导入或推送至少有一边有事做） */
  githubSyncable(p: Project): boolean { return !!p.repo && p.sync.mode !== "off"; }
  linearSyncable(p: Project): boolean { return !!p.linear && p.linear.mode !== "off"; }

  // 推送与导入解耦：来源决定「issue 从哪来」，推送只看同步方向。
  // 手工建的工作项在 Linear 项目里也应该能推到 GitHub，否则绑定仓库对这类项目没有意义。
  private canPush = (p?: Project) => !!p?.repo && (p.sync.mode === "two_way" || p.sync.mode === "push");
  private canImport = (p?: Project) => !!p?.repo && (p.sync.mode === "two_way" || p.sync.mode === "import") && this.fromGithub(p);

  /** 同步：导入 GitHub 新 issue、推送标记需要同步的工作项、对齐 open/closed 状态 */
  /** incremental：只读上次同步后有更新的 issue（定时同步用）；否则全量 */
  async sync(id: string, opts: { incremental?: boolean } = {}): Promise<string> {
    const p = this.proj(id);
    if (!p?.repo) throw new WorkError("项目尚未绑定 GitHub 仓库");
    if (p.sync.mode === "off") throw new WorkError("同步已关闭，请先在同步设置里开启");
    // 来源不是 GitHub 时不导入 issue，但只要开了推送，已关联的工作项状态照样写回
    if (!this.canImport(p) && !this.canPush(p)) throw new WorkError(`工作项来源是「${this.sourceLabel(p)}」，且未开启推送到 GitHub，没有可同步的内容`);
    let imported = 0, skipped = 0, pushed = 0, states = 0, pulled = 0;
    const mine = this.issues().filter((i) => i.projectId === id);
    const hasLinked = mine.some((i) => i.github);
    // 拉回远端的关闭 / 重新打开（只看上次同步后有更新的 issue；没有关联工作项时不必请求）
    if (hasLinked && (this.canImport(p) || this.canPush(p)) && this.github.available()) {
      const changed = await this.github.listIssues(p.repo.fullName, { state: "all", since: sinceFor(p.lastSyncAt) });
      for (const r of changed) {
        const i = mine.find((x) => x.github?.number === r.number);
        if (!i?.github || r.state === i.github.state) continue;
        const to = r.state === "closed" ? (r.state_reason === "not_planned" ? "canceled" : "done") : ["done", "canceled"].includes(i.status) ? "todo" : null;
        i.github = { ...i.github, state: r.state === "closed" ? "closed" : "open", syncedAt: now() };
        if (to) this.applyRemoteStatus(i, to, `GitHub #${r.number} ${r.state === "closed" ? "已关闭" : "被重新打开"}`);
        else this.save(i);
        pulled++;
      }
    }
    if (this.canImport(p)) {
      const remote = this.github.available()
        ? (await this.github.listIssues(p.repo.fullName, opts.incremental ? { state: "open", since: sinceFor(p.lastSyncAt) } : {})).map((r) => ({ number: r.number, title: r.title, body: r.body ?? "", labels: r.labels.map((l) => (typeof l === "string" ? l : l.name)) }))
        : p.simRemote ?? [];
      const keep: typeof remote = [];
      for (const r of remote) {
        if (mine.some((i) => i.github?.number === r.number)) continue;
        if (p.sync.importScope === "label" && !r.labels.includes(p.sync.importLabel)) { skipped++; keep.push(r); continue; }
        const i = this.newIssue(p, { title: r.title, description: r.body, labels: r.labels, priority: r.labels.includes("bug") ? 2 : 0, createdBy: "GitHub 导入" });
        i.github = { number: r.number, state: "open", syncedAt: now() };
        this.save(i);
        this.addComment(i.id, "system", "system", `从 GitHub #${r.number} 导入`);
        imported++;
      }
      if (!this.github.available()) p.simRemote = keep;
      if (!opts.incremental || !this.github.available()) p.pendingRemote = keep.length;
    }
    if (this.canPush(p)) {
      for (const i of this.issues().filter((x) => x.projectId === id)) {
        try { if (await this.pushState(i)) states++; }
        catch (e) { this.reportSyncError(i, `GitHub ${(e as Error).message}`); }
      }
    }
    const fresh = this.proj(id)!;
    fresh.lastSyncAt = now();
    fresh.pendingRemote = p.pendingRemote;
    if (p.simRemote) fresh.simRemote = p.simRemote;
    this.saveProj(fresh);
    const text = `同步完成：导入 ${imported} 个${skipped ? `（${skipped} 个不在导入范围内，已跳过）` : ""}、拉回远端变更 ${pulled} 个、推送 ${pushed} 个、更新状态 ${states} 个`;
    this.syncLog(id, "ok", text);
    this.emit("sync");
    return text;
  }
  private async pushNew(i: Issue): Promise<number | null> {
    const p = this.proj(i.projectId);
    if (!this.canPush(p) || i.github) return null;
    let n: number;
    if (this.github.available()) n = (await this.github.createIssue(p!.repo!.fullName, i.title, i.description, i.labels)).number;
    else { p!.simGhNext = (p!.simGhNext ?? 100) + 1; n = p!.simGhNext; this.saveProj(p!); }
    i.github = { number: n, state: "open", syncedAt: now() };
    return n;
  }
  /**
   * 把状态写回 GitHub。
   * GitHub 只有 open / closed，表达不了「待审核」，所以额外用一个标签（默认 in-review）承载：
   * 进入待审核时打上、离开时摘掉，让 GitHub 侧也能看出这张卡在等评审。
   */
  private async pushState(i: Issue): Promise<string | null> {
    const p = this.proj(i.projectId);
    if (!i.github || !this.canPush(p) || !p?.repo) return null;
    const notes: string[] = [];
    const want = ["done", "canceled"].includes(i.status) ? "closed" : "open";
    if (i.github.state !== want) {
      // 失败时向上抛：由调用方记录，不能悄悄把本地状态标成已同步
      if (this.github.available()) {
        await this.github.setIssueState(p.repo.fullName, i.github.number, want, i.status === "canceled" ? "not_planned" : "completed");
      }
      i.github = { ...i.github, state: want, syncedAt: now() };
      notes.push(want === "closed" ? `↗ 已关闭 GitHub #${i.github.number}${i.status === "canceled" ? "（not planned）" : ""}` : `↗ 已重新打开 GitHub #${i.github.number}`);
    }
    // 待审核标签
    const label = this.settings.get().github.reviewLabel || "in-review";
    const wantReview = i.status === "in_review";
    const hasReview = !!i.github.reviewed;
    if (wantReview !== hasReview && this.github.available()) {
      if (wantReview) await this.github.addLabels(p.repo.fullName, i.github.number, [label]);
      else await this.github.removeLabel(p.repo.fullName, i.github.number, label).catch(() => {});
      i.github = { ...i.github, reviewed: wantReview, syncedAt: now() };
      notes.push(wantReview ? `↗ GitHub #${i.github.number} 标记待审核（${label}）` : `↗ GitHub #${i.github.number} 移除待审核标记`);
    }
    if (!notes.length) { i.github.syncedAt = now(); this.save(i); return null; }
    this.save(i);
    return notes.join("；");
  }

  /** 已经报过的同步错误（按工作项），避免每次运行失败都刷一条评论 */
  private syncWarned = new Map<number, string>();

  private reportSyncError(i: Issue, msg: string) {
    if (this.syncWarned.get(i.id) === msg) return;
    this.syncWarned.set(i.id, msg);
    this.addComment(i.id, "system", "system", `⚠ 状态没能同步到远端：${msg}\n修好权限或配置后，点「同步」或再次修改状态即可重试。`);
    this.syncLog(i.projectId, "warn", `${this.key(i)} 同步失败：${msg}`);
  }

  /**
   * 工作项状态变化后同步到远端（GitHub issue 的 open/closed、Linear 的工作流状态与优先级）。
   * 返回成功提示（用于写进工作项动态）；失败时留下可见记录，不中断本地流程。
   * 注意：由远端事件驱动的状态变更（applyRemoteStatus）不要调用它，否则会来回覆盖。
   */
  private async syncStatusRemote(i: Issue): Promise<string[]> {
    const ok: string[] = [];
    const errs: string[] = [];
    const gh = await this.pushState(i).catch((e) => { errs.push(`GitHub ${(e as Error).message}`); return null; });
    if (gh) ok.push(gh);
    const ln = await this.pushLinearState(i).catch((e) => { errs.push(`Linear ${(e as Error).message}`); return null; });
    if (ln) ok.push(`↗ Linear → ${ln}`);
    if (errs.length) this.reportSyncError(i, errs.join("；"));
    else this.syncWarned.delete(i.id);
    return ok;
  }

  /**
   * 远端（GitHub / Linear）改了状态时更新工作项：不回推、不触发合并；
   * 离开「进行中」会停止当前运行，回到「待办」且已指派时会重新开始执行。
   */
  /**
   * 待审核但不需要人在 Hub 里处理：等的是人工提测，结果以 Linear 为准（Done = 完成，打回 = 退回智能体）。
   * - 本地交付、已合并到本地开发分支的（页面验收由 Hub 自动排队）
   * - 来源是 Linear、并非经 Hub 交付的单（本来就在 Linear 的 In Review 里）
   */
  private waitsForTesting(i: Issue): boolean {
    const p = this.proj(i.projectId);
    if (!p) return false;
    if (i.pr?.local === "local" && i.pr.state === "merged") return true;
    return this.sourceOf(p) === "linear" && !!i.linear && !i.pr;
  }

  /**
   * 按流转规则在 Linear 上换指派人（开始做 / 做完可提测）。只在配置了指派人时动手，
   * 同一阶段同一轮只交接一次，避免把单反复改来改去、反复给人发通知。
   */
  private async linearHandoff(id: number, stage: "start" | "deliver") {
    const i = this.getIssue(id);
    const p = i && this.proj(i.projectId);
    if (!i?.linear || !p || !this.canPushLinear(p) || !this.linear.available()) return;
    const h = flowOf(p)[stage];
    const mark = `${stage}:${i.cycle}`;
    if (!h.assignee || i.linear.handedOff === mark) return;
    if (i.linear.assignee?.id === h.assignee.id) { i.linear = { ...i.linear, handedOff: mark }; this.save(i); return; }
    try {
      await this.linear.updateIssue(i.linear.id, { assigneeId: h.assignee.id });
      const cur = this.getIssue(id)!;
      cur.linear = { ...cur.linear!, assignee: h.assignee, handedOff: mark };
      this.save(cur);
      this.addComment(cur.id, "system", "system", `↗ Linear ${cur.linear.identifier} 已指派给 ${h.assignee.name}（${stage === "start" ? "开始执行" : "可以提测"}）`);
      this.emit("issue");
    } catch (e) {
      this.addComment(i.id, "system", "system", `⚠ Linear 指派给 ${h.assignee.name} 失败：${(e as Error).message}`);
    }
  }

  /** 已交付但代码没登记的单：重新登记并走一遍交付后的审核 / 合并（兜底修复用） */
  async redeliver(ref: string | number) {
    const i = this.find(ref);
    if (i.status !== "in_review" || !i.lifecycleDone) throw new WorkError("只有已交付、待审核的工作项可以重新登记");
    await this.afterDeliver(i);
    this.emit("issue");
  }

  /** 提测不通过被打回：带上 Linear 上的最新反馈，退回给原智能体在原分支上修，修完照常重新交付 */
  private async bounceBack(id: number, why: string) {
    const i = this.getIssue(id);
    if (!i?.assignee) return;
    let feedback = "";
    if (i.linear && this.linear.available()) {
      const since = i.linear.syncedAt ? Date.parse(i.linear.syncedAt) - 7 * 86400_000 : 0;
      const cs = await this.linear.recentComments(i.linear.id).catch(() => []);
      // 只要人写的反馈：Hub 自己回写的交付评论不算
      const human = cs.filter((c) => Date.parse(c.createdAt) >= since && !/交付：\*\*|^\*\*\S+ 交付/.test(c.body)).slice(-5);
      feedback = human.map((c) => `[${c.user}] ${c.body.slice(0, 1500)}`).join("\n\n");
    }
    const cur = this.getIssue(id)!;
    if (cur.pr?.state === "merged") cur.pr.state = "open"; // 修复的新提交会再合一次
    cur.status = "todo";
    cur.lifecycleDone = false;
    cur.resumeFrom = "do";
    cur.linear = cur.linear ? { ...cur.linear, localStatus: "todo" } : cur.linear;
    this.save(cur);
    this.addComment(cur.id, "lead", "lead", `提测未通过（${why}）。${feedback ? `提测反馈：\n${feedback}` : "Linear 上没有找到文字反馈，请先复查验收标准与截图，必要时在讨论里问清楚。"}\n\n请在原分支上修复，修好后照常提交，会重新测试、合并并做页面验收。`);
    this.emit("issue");
    void this.startRun(this.getIssue(id)!, "提测打回");
  }

  private applyRemoteStatus(i: Issue, to: string, why: string) {
    const before = i.status;
    if (before === to) { this.save(i); return; }
    i.status = to;
    // 离开待审核（提测打回、关单）：负责人那次验收作废
    if (to !== "in_review") i.leadAccepted = null;
    if (["done", "canceled", "backlog"].includes(to)) { i.phase = null; i.blocked = null; }
    this.save(i);
    this.addComment(i.id, "system", "system", `↙ ${why}：状态 ${STATUS_LABEL[before]} → ${STATUS_LABEL[to]}`);
    const ar = this.activeRun(i.id);
    if (ar && before === "in_progress" && to !== "in_progress") this.runtime.cancel(ar.id);
    this.emit("issue");
    // 自动接手的 issue 已经离开自动执行范围（比如 Linear 上改派给了别人）就不再重启，交给 linearAutoPass 取消指派
    if (to === "todo" && !this.linearAutoOut(this.getIssue(i.id)!)) void this.maybeAutoRun(this.getIssue(i.id)!, "远端同步");
    if (to === "done" || to === "canceled") this.recycle(this.getIssue(i.id), "远端已关闭");
    if (to === "done") this.releaseDependents(i.id);
  }

  // ======================= worktree 回收 =======================
  /** 工作项结束（完成 / 取消 / 删除）且没有在跑的运行时，删除它的 worktree 与本地分支 */
  private recycle(i: Issue | undefined, why: string) {
    if (!i) return;
    const p = this.proj(i.projectId);
    if (!p?.repo) return;
    const key = this.key(i);
    void this.workspace.remove(p, this.hubKey(i)).then((done) => {
      if (done && this.getIssue(i.id)) this.addComment(i.id, "system", "system", `🧹 已回收工作目录（${why}）`);
    }).catch((e) => this.syncLog(p.id, "warn", `回收 ${key} 的工作目录失败：${e.message}`));
  }
  /** 磁盘占用：按项目列出 worktree、对应工作项状态与可回收量 */
  async diskUsage() {
    const rows: { id: string; name: string; key: string; total: number; reclaimable: number; items: { key: string; bytes: number; mtime: string | null; status: string | null; reclaimable: boolean }[] }[] = [];
    for (const p of this.projectsRaw().filter((x) => x.repo)) {
      const issues = new Map(this.issues().filter((i) => i.projectId === p.id).map((i) => [this.hubKey(i), i]));
      const items = (await this.workspace.usage(p)).map((u) => {
        const i = issues.get(u.key);
        const done = !i || ["done", "canceled"].includes(i.status);
        return { ...u, status: i ? i.status : null, reclaimable: done && !(i && this.activeRun(i.id)) };
      }).sort((a, b) => b.bytes - a.bytes);
      rows.push({
        id: p.id, name: p.name, key: p.key,
        total: items.reduce((s, x) => s + x.bytes, 0),
        reclaimable: items.filter((x) => x.reclaimable).reduce((s, x) => s + x.bytes, 0),
        items,
      });
    }
    return { projects: rows, lastSweep: this.workspace.lastSweep ?? null };
  }

  /** 手动清理：回收所有可回收的 worktree，返回数量与释放的字节数 */
  async cleanWorkspaces() {
    const before = await this.diskUsage();
    const removable = before.projects.flatMap((p) => p.items.filter((x) => x.reclaimable).map((x) => ({ pid: p.id, key: x.key, bytes: x.bytes })));
    let removed = 0, freed = 0;
    for (const r of removable) {
      const proj = this.proj(r.pid);
      if (!proj) continue;
      if (await this.workspace.remove(proj, r.key).catch(() => false)) { removed++; freed += r.bytes; }
    }
    this.workspace.lastSweep = { at: now(), removed };
    if (removed) this.emit("sync");
    return { removed, freed };
  }

  /** 定期清扫：工作项已结束、已删除，或已不存在的 worktree 一并回收。返回回收的数量 */
  async sweepWorkspaces(): Promise<number> {
    let n = 0;
    for (const p of this.projectsRaw().filter((x) => x.repo)) {
      const byKey = new Map(this.issues().filter((i) => i.projectId === p.id).map((i) => [this.hubKey(i), i]));
      for (const key of this.workspace.keys(p)) {
        const i = byKey.get(key);
        const live = i && !["done", "canceled"].includes(i.status);
        if (live || (i && this.activeRun(i.id)) || this.preparing.has(i?.id ?? -1)) continue;
        if (await this.workspace.remove(p, key).catch(() => false)) n++;
      }
    }
    return n;
  }

  // ======================= Linear 同步 =======================
  private canPushLinear = (p?: Project) => !!p?.linear && (p.linear.mode === "two_way" || p.linear.mode === "push");
  private canImportLinear = (p?: Project) => !!p?.linear && (p.linear.mode === "two_way" || p.linear.mode === "import");

  private async linearStatesFor(teamId: string): Promise<LinearState[]> {
    const hit = this.linearStates.get(teamId);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.states;
    const states = await this.linear.states(teamId);
    this.linearStates.set(teamId, { at: Date.now(), states });
    return states;
  }

  async connectLinear(id: string, teamId: string) {
    const p = this.proj(id);
    if (!p) throw new WorkError("项目不存在", 404);
    const team = this.settings.get().linear.teams?.find((t) => t.id === teamId);
    if (!team) throw new WorkError("Linear 团队不存在，请先在设置里刷新团队列表");
    if (this.projectsRaw().some((x) => x.id !== id && x.linear?.teamId === teamId))
      throw new WorkError(`${team.name} 已绑定其他项目（一个 Linear 团队只能绑定一个项目）`);
    p.linear = defaultLinear(team);
    // 同上：绑定团队就是选定 Linear 作为 issue 来源
    if (!p.sync.source || p.sync.source === "manual") p.sync.source = "linear";
    this.linearStates.delete(teamId);
    this.saveProj(p);
    this.syncLog(id, "ok", `已绑定 Linear 团队 ${team.name}（${team.key}）`);
    this.emit("project");
  }

  // ---------- 自动执行范围 ----------
  private linearAuto(p?: Project): LinearAutoRun { return normalizeAutoRun(p?.linear?.autoRun); }
  /** 这个 issue 的 Linear 指派人是否在自动执行范围内 */
  private linearWhoOk(A: LinearAutoRun, i: Issue): boolean {
    if (A.scope === "all") return true;
    if (A.scope !== "assignees") return false;
    const who = i.linear?.assignee?.id;
    return !!who && A.assignees.some((x) => x.id === who);
  }
  /** 项目是否启用了自动执行范围（来源含 Linear、同步未关闭、范围不是 off） */
  private linearAutoOn(p?: Project): p is Project { return !!p?.linear && this.fromLinear(p) && p.linear.mode !== "off" && this.linearAuto(p).scope !== "off"; }
  /** 是否允许智能体不经人指派就接手这个工作项。非 Linear 工作项、或项目没启用范围时不限制 */
  private linearAutoAllows(i: Issue): boolean {
    const p = this.proj(i.projectId);
    if (!i.linear || !this.linearAutoOn(p)) return true;
    const A = this.linearAuto(p);
    return this.linearWhoOk(A, i) && A.states.includes(i.status);
  }
  /** 曾被自动接手、现在已不在范围内 */
  private linearAutoOut(i: Issue): boolean { return !!i.linear?.auto?.claimed && !this.linearAutoAllows(i); }

  private autoPassing = new Set<string>();
  /** 跑的过程中又被触发（同步完成、设置又改了）：跑完再补一次，不能丢 */
  private autoPassAgain = new Set<string>();
  /**
   * 按自动执行范围过一遍项目里的 Linear 工作项，返回本次开始执行的数量。
   * - 进入范围（指派人命中 + 状态命中）且还没有智能体：按内容选研发角色，指派并开始执行。每次进入范围只触发一次，
   *   所以你在 Hub 里手动取消指派后不会被反复接回去；在 Linear 上拖出再拖回范围才会重新触发。
   * - 离开范围：还没开跑的取消自动指派；正在跑的不打断，只留一条提示。
   */
  async linearAutoPass(id: string): Promise<number> {
    const p = this.proj(id);
    if (!this.linearAutoOn(p)) return 0;
    if (this.autoPassing.has(id)) { this.autoPassAgain.add(id); return 0; }
    this.autoPassing.add(id);
    let started = 0;
    try {
      const A = this.linearAuto(p);
      const ids = this.issues().filter((x) => x.projectId === id && x.linear?.state === "open").sort(byPriority).map((x) => x.id);
      for (const iid of ids) {
        const i = this.getIssue(iid);
        if (!i?.linear || ["done", "canceled"].includes(i.status)) continue;
        const st = i.linear.auto ?? {};
        const whoOk = this.linearWhoOk(A, i);
        const unstarted = ["backlog", "todo"].includes(i.status);
        const out = !whoOk || (unstarted && !A.states.includes(i.status));
        const who = i.linear.assignee?.name ?? "未指派";
        if (out) {
          if (!st.claimed && !st.fired) continue;
          const running = !!this.activeRun(i.id);
          const why = whoOk ? `状态「${STATUS_LABEL[i.status]}」不在自动执行范围内` : `Linear 指派人（${who}）不在自动执行范围内`;
          if (st.claimed && running && !st.warned) {
            this.addComment(i.id, "system", "system", `⚠ ${why}。当前运行不会被打断，如需停止请手动停止。`);
            st.warned = true;
          } else if (st.claimed && !running && unstarted && i.assignee) {
            this.addComment(i.id, "system", "system", `↩ ${why}，已取消自动指派（${i.assignee}）。`);
            i.assignee = null;
            st.claimed = false;
          }
          st.fired = false;
          i.linear.auto = st;
          this.save(i);
          continue;
        }
        if (!A.states.includes(i.status) || i.assignee || st.fired || this.activeRun(i.id)) continue;
        const agent = pickDevRole(this.store, i, null);
        if (!agent) continue;
        i.assignee = agent;
        i.linear.auto = { claimed: true, fired: true, warned: false };
        this.save(i);
        this.addComment(i.id, "system", "system", `⚡ Linear 自动执行：${A.scope === "all" ? "团队 issue" : `${who} 的 issue`}处于「${STATUS_LABEL[i.status]}」，指派给 ${agent} 并开始执行。`);
        await this.startRun(i, "Linear 自动执行");
        started++;
      }
    } finally { this.autoPassing.delete(id); }
    if (started) this.emit("issue");
    if (this.autoPassAgain.delete(id)) started += await this.linearAutoPass(id);
    return started;
  }

  /** 可选的 Linear 成员：团队成员 + 已导入 issue 上出现过的指派人（API 不可用时只返回后者） */
  /** 项目所在 Linear 团队的工作流状态（流转规则里选「改成哪个状态」用） */
  async linearTeamStates(id: string): Promise<{ id: string; name: string; type: string }[]> {
    const p = this.proj(id);
    if (!p?.linear) return [];
    return (await this.linearStatesFor(p.linear.teamId)).slice().sort((a, b) => a.position - b.position).map((x) => ({ id: x.id, name: x.name, type: x.type }));
  }
  /** 当前连接 Linear 用的账号，用于「只导入指派给我的」 */
  async linearMe(): Promise<{ id: string; name: string; email: string } | null> {
    return this.linear.available() ? this.linear.viewer().catch(() => null) : null;
  }
  async linearMembers(id: string): Promise<{ id: string; name: string }[]> {
    const p = this.proj(id);
    if (!p?.linear) return [];
    const seen = new Map<string, string>();
    for (const m of await this.linear.members(p.linear.teamId).catch(() => [])) seen.set(m.id, m.name);
    for (const i of this.issues()) if (i.projectId === id && i.linear?.assignee && !seen.has(i.linear.assignee.id)) seen.set(i.linear.assignee.id, i.linear.assignee.name);
    for (const a of this.linearAuto(p).assignees) if (!seen.has(a.id)) seen.set(a.id, a.name);
    return [...seen].map(([mid, name]) => ({ id: mid, name })).sort((a, b) => a.name.localeCompare(b.name));
  }

  disconnectLinear(id: string) {
    const p = this.proj(id);
    if (!p) throw new WorkError("项目不存在", 404);
    const name = p.linear?.teamName;
    p.linear = null;
    this.saveProj(p);
    this.syncLog(id, "warn", `已解绑 Linear 团队 ${name ?? ""}；已关联的工作项保留 Linear 编号但不再同步`);
    this.emit("project");
  }

  /** 同步：从 Linear 导入 open issue、把已关联工作项的状态/优先级写回、对齐关闭状态 */
  async syncLinear(id: string, opts: { incremental?: boolean } = {}): Promise<string> {
    const p = this.proj(id);
    if (!p) throw new WorkError("项目不存在", 404);
    const cfg = p.linear;
    if (!cfg) throw new WorkError("项目尚未绑定 Linear 团队");
    if (cfg.mode === "off") throw new WorkError("Linear 同步已关闭，请先在项目设置里开启");
    // 来源不是 Linear 时不导入，但只要开了推送，已关联的工作项照样写回
    if (!this.canImportLinear(p) && !this.canPushLinear(p)) throw new WorkError(`工作项来源是「${this.sourceLabel(p)}」，且未开启推送到 Linear，没有可同步的内容`);
    let imported = 0, skipped = 0, pushed = 0, pulled = 0;
    // 创建时没推成的（网络不通等）：先补推，免得一次失败就永远不在 Linear 上
    if (this.canPushLinear(p)) for (const i of this.issues().filter((x) => x.projectId === id && x.linearPending && !x.linear)) {
      const ln = await this.pushLinearNew(i).catch(() => null);
      if (!ln) continue;
      const cur = this.getIssue(i.id)!;
      cur.linearPending = undefined;
      this.save(cur);
      this.addComment(i.id, "system", "system", `↗ 补建了 Linear ${ln}（创建时没推成）`);
      pushed++;
    }
    const mine = this.issues().filter((i) => i.projectId === id);
    const touched = new Set<number>();
    if (this.canImportLinear(p)) {
      const incremental = !!opts.incremental && !!cfg.lastSyncAt;
      const remote = await this.linear.issues(cfg.teamId, incremental ? { updatedAfter: sinceFor(cfg.lastSyncAt) } : {});
      // 已关联的：远端状态或优先级相对上次同步有变化时，以远端为准拉回
      for (const r of remote) {
        const i = mine.find((x) => x.linear?.id === r.id);
        if (!i?.linear) continue;
        // 直接比较「远端状态映射后」与本地状态：只看 stateId 会漏掉
        // stateId 已对齐、但本地 status 落后的历史数据（导入时被写成待规划的那批）
        const remoteStatus = remoteStatusOf(r.state);
        const stateChanged = !!remoteStatus && remoteStatus !== i.status;
        const prioChanged = (r.priority ?? 0) !== (i.linear.priority ?? i.priority);
        // 创建人/指派人只做镜像：以远端为准刷新，缺席（null）就记为 null，
        // 绝不反过来写 Linear——Hub 的 assignee 是智能体，写过去就是把别人的单改成陌生人
        const remoteCreator = r.creator ? { id: r.creator.id, name: r.creator.name } : null;
        const remoteAssignee = r.assignee ? { id: r.assignee.id, name: r.assignee.name } : null;
        const sameWho = (a: { id: string; name: string } | null | undefined, b: { id: string; name: string } | null) =>
          (a?.id ?? null) === (b?.id ?? null) && (a?.name ?? null) === (b?.name ?? null);
        const whoChanged = !sameWho(i.linear.creator, remoteCreator) || !sameWho(i.linear.assignee, remoteAssignee);
        if (!stateChanged && !prioChanged && !whoChanged) continue;
        const notes: string[] = [];
        if (prioChanged && r.priority !== i.priority) { notes.push(`优先级 ${PRIORITY_LABEL[i.priority]} → ${PRIORITY_LABEL[r.priority ?? 0]}`); i.priority = r.priority ?? 0; }
        const closed = r.state?.type === "completed" || r.state?.type === "canceled";
        i.linear = { ...i.linear, stateId: r.state?.id, priority: r.priority ?? 0, state: closed ? "closed" : "open", localStatus: i.status, syncedAt: now(), creator: remoteCreator, assignee: remoteAssignee };
        let to = stateChanged ? remoteStatus : null;
        // 提测打回：Hub 交付过（有智能体、走完了生命周期）的单在待审核，Linear 上被改回 Todo / In Progress
        // → 按提测反馈退回给原智能体修，而不是只改个状态
        if (to && ["todo", "in_progress"].includes(to) && i.status === "in_review" && i.assignee && i.lifecycleDone) {
          this.save(i);
          void this.bounceBack(i.id, `Linear ${r.identifier} 被改回「${r.state.name}」`);
          touched.add(i.id);
          pulled++;
          continue;
        }
        // 远端回到未开始，但本地正在执行 / 待审核：保留本地进度，不打断
        if (to && ["backlog", "todo"].includes(to) && ["in_progress", "in_review"].includes(i.status)) to = null;
        if (to && to !== i.status) this.applyRemoteStatus(i, to, `Linear ${r.identifier} 变为「${r.state.name}」${notes.length ? `，${notes.join("，")}` : ""}`);
        else {
          this.save(i);
          if (notes.length) this.addComment(i.id, "system", "system", `↙ Linear ${r.identifier}：${notes.join("，")}`);
        }
        touched.add(i.id);
        pulled++;
      }
      for (const r of remote) {
        if (r.state?.type === "completed" || r.state?.type === "canceled") continue;
        if (mine.some((i) => i.linear?.id === r.id)) continue;
        if (cfg.importScope === "label" && !r.labels.includes(cfg.importLabel)) { skipped++; continue; }
        if (cfg.importScope === "assignee" && !(cfg.importAssignees ?? []).some((a) => a.id === r.assignee?.id)) { skipped++; continue; }
        // 导入时必须按远端状态映射本地状态：否则本地默认「待规划」，
        // 紧接着的回推会把 Linear 上原本 Todo / In Progress 的 issue 覆盖成 Backlog。
        const mapped = remoteStatusOf(r.state) ?? "backlog";
        const i = this.newIssue(p, { title: r.title || "(无标题)", description: r.description ?? "", labels: r.labels, priority: r.priority ?? 0, status: mapped, createdBy: "Linear 导入" });
        i.linear = {
          id: r.id, identifier: r.identifier, url: r.url, state: "open", stateId: r.state?.id,
          priority: r.priority ?? 0, localStatus: mapped, syncedAt: now(),
          // 只读镜像：记下 Linear 上的真名，供展示。不写进 i.assignee（那是智能体名），也不回推
          creator: r.creator ? { id: r.creator.id, name: r.creator.name } : null,
          assignee: r.assignee ? { id: r.assignee.id, name: r.assignee.name } : null,
        };
        this.save(i);
        this.addComment(i.id, "system", "system", `从 Linear ${r.identifier} 导入`);
        touched.add(i.id); // 本轮回推跳过，避免把刚导入的状态写回去
        imported++;
      }
    }
    if (this.canPushLinear(p)) {
      for (const i of mine) {
        if (touched.has(i.id)) continue; // 本次刚从远端拉回，不回推
        const cur = this.getIssue(i.id);
        if (cur && await this.pushLinearState(cur).catch(() => null)) pushed++;
      }
    }
    const fresh = this.proj(id)!;
    if (fresh.linear) {
      fresh.linear.lastSyncAt = now();
      if (!opts.incremental) fresh.linear.pendingRemote = skipped;
      this.saveProj(fresh);
    }
    const auto = await this.linearAutoPass(id).catch(() => 0);
    const text = `Linear 同步完成：导入 ${imported} 个${skipped ? `（${skipped} 个不在导入范围内，已跳过）` : ""}、拉回远端变更 ${pulled} 个、写回 ${pushed} 个${auto ? `、自动开始执行 ${auto} 个` : ""}`;
    this.syncLog(id, "ok", text);
    this.emit("sync");
    return text;
  }

  private async pushLinearNew(i: Issue): Promise<string | null> {
    const p = this.proj(i.projectId);
    const cfg = p?.linear;
    if (!cfg || i.linear || !this.canPushLinear(p)) return null;
    // 子单：挂到父单的 Linear issue 下，指派人跟父单一致（团队在父单下面就能看到拆分和进度）
    const parent = i.parentId != null ? this.getIssue(i.parentId) : undefined;
    const parentLin = parent?.linear;
    const state = pickState(await this.linearStatesFor(cfg.teamId).catch(() => []), i.status);
    const origin = i.createdBy !== ME && parent ? `\n\n---\n由 Hub 智能体 ${i.createdBy} 从 ${this.key(parent)}${parentLin ? `（${parentLin.identifier}）` : ""} 拆分。` : "";
    const created = await this.linear.createIssue({
      teamId: cfg.teamId, title: i.title, description: `${i.description}${origin}`, priority: i.priority,
      ...(state ? { stateId: state.id } : {}),
      ...(parentLin ? { parentId: parentLin.id } : {}),
      ...(parentLin?.assignee?.id ? { assigneeId: parentLin.assignee.id } : {}),
    });
    i.linear = { id: created.id, identifier: created.identifier, url: created.url, state: "open", stateId: created.state?.id, priority: i.priority, localStatus: i.status, syncedAt: now(), assignee: parentLin?.assignee ?? null };
    this.save(i);
    this.addComment(i.id, "system", "system", `↗ 已创建 Linear ${created.identifier}${parentLin ? `（挂在 ${parentLin.identifier} 下）` : ""}`);
    return created.identifier;
  }

  /** 把工作项的状态与优先级写回 Linear；没有变化时返回 null */
  private async pushLinearState(i: Issue): Promise<string | null> {
    const p = this.proj(i.projectId);
    const cfg = p?.linear;
    if (!cfg || !i.linear || !this.canPushLinear(p)) return null;
    const states = await this.linearStatesFor(cfg.teamId);
    // 流转规则里指定了「开始做 / 做完」时用的状态，就用它；否则按工作项状态自动对应
    const fl = flowOf(p!);
    const want = i.status === "in_progress" ? fl.start.stateId : i.status === "in_review" ? fl.deliver.stateId : null;
    const target = (want && states.find((x) => x.id === want)) || pickState(states, i.status);
    if (!target) return null;
    // 以「上次对齐时的本地状态」为准：本地没变就不推，避免把远端状态改回去
    const statusDirty = i.linear.localStatus !== i.status;
    const prioDirty = i.linear.priority !== i.priority;
    if (!statusDirty && !prioDirty) return null;
    if (statusDirty && i.linear.stateId === target.id) {
      // 本地状态变了但目标状态与远端一致：只需记下已对齐，不必请求
      i.linear = { ...i.linear, localStatus: i.status, priority: i.priority, syncedAt: now() };
      this.save(i);
      if (!prioDirty) return null;
    }
    await this.linear.updateIssue(i.linear.id, { stateId: target.id, priority: i.priority });
    const closed = ["done", "canceled"].includes(i.status);
    i.linear = { ...i.linear, stateId: target.id, priority: i.priority, localStatus: i.status, state: closed ? "closed" : "open", syncedAt: now() };
    this.save(i);
    return target.name;
  }

  async pushToLinear(ref: string | number) {
    const i = this.find(ref);
    const p = this.proj(i.projectId);
    if (!p?.linear) throw new WorkError("项目尚未绑定 Linear 团队");
    if (!this.canPushLinear(p)) throw new WorkError("当前同步方向不允许推送到 Linear");
    const id = await this.pushLinearNew(i);
    if (!id) throw new WorkError("这个工作项已经关联了 Linear issue");
    this.emit("issue");
  }

  // ======================= 项目负责人 =======================
  setLead(id: string, patch: Partial<Omit<Lead, "duties">> & { duties?: Partial<Lead["duties"]> }) {
    const p = this.proj(id)!;
    const before = p.lead.mode;
    const beforeMerge = p.lead.mergePolicy;
    const beforeAccept = p.lead.acceptance ?? "human";
    p.lead = { ...p.lead, ...patch, duties: { ...p.lead.duties, ...(patch.duties ?? {}) } };
    if (patch.mode && patch.mode !== before) this.leadLog(p, `工作模式：${{ off: "关闭", on_demand: "按需", autopilot: "持续迭代" }[patch.mode]}`);
    // 合并方式决定改动会不会不经人确认就进开发分支，改动必须留痕
    if (patch.mergePolicy && patch.mergePolicy !== beforeMerge) this.leadLog(p, `合并方式：${patch.mergePolicy === "manual" ? "手动" : "自动"}`);
    if (patch.acceptance && patch.acceptance !== beforeAccept) this.leadLog(p, `最终验收：${patch.acceptance === "lead" ? "负责人验收（人事后抽查）" : "由人验收"}`);
    if (patch.humanWaitMin !== undefined) this.leadLog(p, patch.humanWaitMin > 0 ? `等人超过 ${patch.humanWaitMin} 分钟交给负责人代为决定` : "等人不设期限，只等人处理");
    this.saveProj(p);
    this.emit("project");
    // 改为负责人验收：已经合并、在等人验收的工作项按新规则处理
    if (patch.acceptance === "lead" && beforeAccept !== "lead") for (const i of this.issues().filter((x) => x.projectId === id && this.leadAccepts(x))) void this.leadAccept(i, "设置改为负责人验收").catch(() => {});
  }
  /** 记录负责人动态并保存项目（p 须是调用方刚读取并修改过的最新对象） */
  private leadLog(p: Project, text: string) {
    p.lead.activity.push({ at: now(), text });
    p.lead.activity.splice(0, Math.max(0, p.lead.activity.length - 50));
    this.saveProj(p);
  }
  leadActivity(id: string) { return (this.proj(id)?.lead.activity ?? []).slice().reverse(); }
  /** 负责人可以代人做最终验收：设置开启、PR 已由 AI 合并（不是人手工合并的分支 / 本地交付）、测试与 CI 没有失败、不在阻塞中 */
  private leadAccepts(i: Issue): boolean {
    const L = this.leadOf(i);
    return !!L && L.acceptance === "lead" && i.status === "in_review" && i.pr?.state === "merged" && !i.blocked && !i.leadAccepted
      && i.pr.checks !== "failing" && i.pr.ci?.state !== "failing"
      // 本地交付：合并后的页面验收通过了才算（没有 CI 可看，页面验收就是合并后的门禁）
      && (!i.pr.local || this.lastPageQa(i) === "passed");
  }
  /** 最近一次合并后页面验收的结果 */
  private lastPageQa(i: Issue): string | null {
    return this.qa?.runsFor(this.hubKey(i)).find((r) => r.trigger === "post-merge" && r.status !== "cancelled")?.status ?? null;
  }
  private leadAccept(i: Issue, why: string) { return this.op(i.id, "lead-accept", () => this.leadAcceptInner(i, why)); }
  private async leadAcceptInner(i: Issue, why: string) {
    const cur = this.getIssue(i.id);
    if (!cur || !this.leadAccepts(cur)) return;
    const L = this.leadOf(cur)!;
    const key = this.key(cur);
    // 关联了 Linear 的：Linear 上留在 In Review、指派给测试同学提测（流转规则），Hub 这边记为负责人已验收、不再等人。
    // 测试同学在 Linear 上改 Done 时同步过来关单；改回 In Progress 就是提测打回，照常退回开发
    if (cur.linear) {
      cur.leadAccepted = { by: L.agent, at: now() };
      this.save(cur);
      this.addComment(cur.id, L.agent, "lead", `✅ 负责人验收完成：测试、评审均已通过，代码已合并${cur.pr!.local ? "本地 dev，合并后页面验收通过" : ` PR #${cur.pr!.number}`}（${why}）。Hub 这边结束；Linear 上留在 In Review 等测试同学提测，打回会自动退回开发。`);
      if (this.linear.available()) await this.linear.comment(cur.linear.id, `**✅ 已由项目负责人（${L.agent}）自动验收**\n\n测试、评审均已通过，代码已合并${cur.pr!.local ? "到 dev，合并后的页面验收也已通过（截图见上一条测试报告）" : `（PR #${cur.pr!.number}）`}。请提测抽查：通过改为 Done；有问题改回 In Progress 并写明原因，会自动退回开发。`).catch(() => {});
      void this.linearHandoff(cur.id, "deliver");
      const p = this.proj(cur.projectId);
      if (p) this.leadLog(p, `✅ ${key} 已由负责人验收完成，等测试同学在 Linear 上提测`);
      this.emit("issue");
      return;
    }
    cur.status = "done";
    this.save(cur);
    await this.syncStatusRemote(cur).catch(() => []);
    this.addComment(cur.id, L.agent, "lead", `✅ 最终验收：测试、CI 与评审均已通过，PR #${cur.pr!.number} 已合并，按设置由负责人验收完成（${why}）。如有问题，在 Hub 里把它改回进行中，或在 GitHub 上重开 issue。`);
    this.recycle(cur, "负责人验收完成");
    const p = this.proj(cur.projectId);
    if (p) this.leadLog(p, `✅ ${key} 已由负责人验收完成（PR #${cur.pr!.number}）`);
    this.notify.push("review", `${key} 已由负责人验收完成`, `${cur.title}：PR #${cur.pr!.number} 已合并。可事后抽查。`, key);
    this.emit("issue");
  }
  /**
   * 从一次失败的经历里学习（参考 Hindsight 的 retain → observation）：
   * 不把这次的原文塞进项目知识（只对这张单有用，还会让之后每个任务的提示越来越长），
   * 而是让负责人归纳成「下次同类工作该怎么做」的一条经验：与已有经验同一类就合并、记下证据；
   * 只和这张单的具体需求有关、没有可推广的做法时不记。
   */
  // ======================= 每周复盘：返工原因 → 技能修改（人批准后生效） =======================
  retros(projectId?: string): Retro[] { return this.store.docList<Retro>("retros").filter((r) => !projectId || r.projectId === projectId).sort((a, b) => b.at.localeCompare(a.at)); }
  /** since 以来这个项目的返工记录：测试 / 评审未通过、资深评审退回、视觉评审退回、CI 或本地验证未通过 */
  reworkEvents(projectId: string, since: string): ReworkEvent[] {
    const out: ReworkEvent[] = [];
    for (const i of this.issues().filter((x) => x.projectId === projectId)) {
      const key = this.key(i);
      const runs = this.runsOf(i.id);
      const modelAt = (at: string) => { const t = runs.filter((r) => r.createdAt <= at).at(-1); return t ? modelLabel(t) : null; };
      const agentAt = (at: string) => runs.filter((r) => r.createdAt <= at).at(-1)?.agent ?? i.assignee;
      for (const r of i.phases) {
        if (r.result !== "fail" || !r.endedAt || r.endedAt < since || (r.phase !== "test" && r.phase !== "review")) continue;
        if (r.note === "验收前的本地验证未通过") continue; // 由下面的留言计入，留言里有失败输出
        const tf = r.qaRun ? this.qa?.failureReport?.(r.qaRun) : "";
        out.push({ key, kind: r.phase === "test" ? "测试未通过" : "评审未通过", agent: agentAt(r.endedAt), model: modelAt(r.endedAt), at: r.endedAt, reason: (tf || r.note).slice(0, 1500) });
      }
      for (const c of this.comments(i.id)) {
        if (c.createdAt < since) continue;
        const kind = /^🔍 资深评审：需要修改/.test(c.body) ? "资深评审退回" : /^🎨 视觉评审：需要修改/.test(c.body) ? "视觉评审退回"
          : /❌ 本地验证未通过/.test(c.body) ? "本地验证未通过" : /❌ CI 未通过/.test(c.body) ? "CI 未通过" : null;
        if (kind) out.push({ key, kind, agent: agentAt(c.createdAt), model: modelAt(c.createdAt), at: c.createdAt, reason: c.body.slice(0, 1500) });
      }
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  }
  /** 对一个项目做一次复盘：没有返工就跳过（不调模型）；否则交给负责人归类并起草技能修改 */
  async runRetro(projectId: string, opts: { days?: number } = {}): Promise<Retro> {
    const p = this.proj(projectId);
    if (!p) throw new WorkError("项目不存在");
    const L = p.lead.mode !== "off" ? p.lead : null;
    const last = this.retros(projectId).find((r) => r.status === "done" || r.status === "skipped");
    const since = opts.days ? new Date(Date.now() - opts.days * 86400_000).toISOString() : last?.at ?? new Date(Date.now() - 7 * 86400_000).toISOString();
    const events = this.reworkEvents(projectId, since);
    const r: Retro = { id: "rt_" + this.store.nextSeq("retro"), projectId, at: now(), since, events: events.length, status: "running", summary: "", categories: [], proposals: [], followUp: [] };
    const put = () => { this.store.docPut("retros", r.id, r); this.emit("retro"); };
    if (!events.length) { r.status = "skipped"; r.summary = `${since.slice(0, 10)} 以来没有返工，跳过`; put(); return r; }
    if (!L || !this.store.getAgent(L.agent)) { r.status = "failed"; r.error = "项目没有启用负责人，无法复盘"; put(); return r; }
    put();
    const agents = [...new Set(events.map((e) => e.agent).filter((x): x is string => !!x))];
    const skillIds = [...new Set(agents.flatMap((a) => this.store.getAgent(a)?.skills ?? []))];
    const skills = skillIds.map((id) => this.settings.skill(id)).filter((s): s is NonNullable<typeof s> => !!s)
      .map((s) => ({ id: s.id, name: s.name, instructions: s.instructions, agents: agents.filter((a) => this.store.getAgent(a)?.skills?.includes(s.id)) }));
    const previous = this.retros(projectId).filter((x) => x.id !== r.id).flatMap((x) => x.proposals.filter((pp) => pp.status === "approved").map((pp) => ({ category: pp.category, skill: pp.skill, at: pp.decidedAt ?? x.at }))).slice(0, 10);
    const input = retroPrompt({ project: p.name, since, events, skills, previous });
    const res = await this.runtime.callAgent(L.agent, input, { timeoutMs: 30 * 60_000, priority: 4 }).catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message }));
    const parsed = res.status === "completed" ? parseRetro(res.result ?? "") : null;
    if (!parsed) { r.status = "failed"; r.error = res.status !== "completed" ? `负责人运行失败：${(res as { error?: string }).error ?? res.status}` : "负责人的回复里没有可解析的 json 结果"; put(); return r; }
    Object.assign(r, parsed, { status: "done" });
    // 改动前的原文以当前技能为准（模型抄的可能不完整）；不存在的技能只能是新建
    for (const pp of r.proposals) {
      const cur = this.settings.skill(pp.skill);
      if (!cur) pp.isNew = true;
      if (cur && !pp.isNew) pp.before = cur.instructions;
    }
    put();
    if (r.proposals.length) this.notify.push("review", `${p.name} 复盘：${r.proposals.length} 条技能修改待你批准`, r.summary.slice(0, 200), null);
    this.leadLog(p, `复盘：${events.length} 条返工，归为 ${r.categories.length} 类，起草了 ${r.proposals.length} 条技能修改`);
    return r;
  }
  /** 批准或驳回一条技能修改；批准时可以带上人改过的正文 */
  decideProposal(retroId: string, proposalId: string, approve: boolean, edited?: string) {
    const r = this.store.docGet<Retro>("retros", retroId);
    const pp = r?.proposals.find((x) => x.id === proposalId);
    if (!r || !pp) throw new WorkError("找不到这条修改");
    if (pp.status !== "pending") throw new WorkError("这条修改已经处理过了");
    if (approve) {
      const text = (edited ?? pp.after).trim();
      if (!text) throw new WorkError("技能正文不能为空");
      if (text.length > SKILL_MAX + 1000) throw new WorkError(`技能正文 ${text.length} 字，超过上限，请先精简`);
      const cur = this.settings.skill(pp.skill);
      const by = `复盘 ${r.at.slice(0, 10)}（${pp.category}）`;
      // 不再标记为「内置」：之后内置技能升级时不会覆盖复盘改过的内容
      this.settings.saveSkill(cur ? { ...cur, instructions: text, createdBy: by } : { id: pp.skill, name: pp.name || pp.skill, description: pp.category, instructions: text, createdBy: by, updatedAt: now() }, cur ? pp.skill : null);
      if (edited) pp.after = text;
    }
    pp.status = approve ? "approved" : "rejected";
    pp.decidedAt = now();
    pp.decidedBy = ME;
    this.store.docPut("retros", r.id, r);
    const p = this.proj(r.projectId);
    if (p) this.leadLog(p, `${approve ? "批准" : "驳回"}复盘修改：技能 ${pp.skill}（${pp.category}）`);
    this.emit("retro");
    return r;
  }

  learning = new Set<Promise<unknown>>();
  learn(i: Issue, what: string, detail: string) {
    const L = this.leadOf(i);
    if (!detail.trim()) return;
    const key = this.key(i);
    // 没有负责人可以归纳：评审未通过的原因照旧原样记下（总比什么都不记好），其余不记
    if (!L || !this.store.getAgent(L.agent)) {
      if (what === "评审未通过") this.settings.addKnowledge(i.projectId, "教训", `${key}：${detail}（评审未通过的原因，后续同类工作需避免）`, "自动沉淀");
      return;
    }
    const known = this.settings.knowledge(i.projectId).filter((k) => k.kind === "教训" || k.kind === "约定");
    const prompt = [
      `你是项目负责人，负责沉淀团队经验。${key}「${i.title}」刚出现一次「${what}」，经过如下：`,
      detail.slice(0, 6000),
      known.length ? `## 已有经验（编号：内容）\n${known.map((k) => `${k.id}：${k.text}`).join("\n")}` : "## 已有经验\n（无）",
      [
        "判断这次经历能不能归纳成对之后其他工作项也有用的做法：",
        "- 和已有某条经验是同一类问题：merge，给出那条的编号；如果这次让它可以说得更准确，在 text 里给出改写后的完整表述，否则 text 留空。",
        "- 是新的、可推广的问题：new，text 写一条经验：一两句话，说清在什么情况下要怎么做（例：并行开发时新增数据库迁移，交付前先 fetch 主干，编号接在主干最新迁移之后，确认 alembic heads 只有一个）。不写这张单的具体字段、文件名。",
        "- 只和这张单的具体需求有关、或是偶发的环境问题：skip。",
        '只输出一个 JSON：{"action":"merge"|"new"|"skip","id":编号或null,"text":"…"}',
      ].join("\n"),
    ].join("\n\n");
    const job = this.runtime.callAgent(L.agent, prompt, { timeoutMs: 5 * 60_000, priority: 2 }).then((r) => {
      const m = (r.result ?? "").match(/\{[\s\S]*\}/);
      const out = m ? JSON.parse(m[0]) as { action?: string; id?: number | null; text?: string } : null;
      const p = this.proj(i.projectId);
      if (out?.action === "merge" && out.id != null && known.some((k) => k.id === Number(out.id))) {
        const v = this.settings.reinforceKnowledge(Number(out.id), key, out.text);
        if (v && p) this.leadLog(p, `经验又一次被印证（${key}，共 ${v.hits} 次）：${v.text.slice(0, 80)}`);
      } else if (out?.action === "new" && out.text?.trim()) {
        const v = this.settings.addLearned(i.projectId, "教训", out.text, key);
        if (v && p) this.leadLog(p, `从 ${key} 沉淀了一条经验：${v.text.slice(0, 80)}`);
      }
      this.emit("project");
    }).catch(() => {});
    this.learning.add(job);
    void job.finally(() => this.learning.delete(job));
  }
  /**
   * 智能体取消工作项：只用于收拾重复或已不需要的单。只能取消自己建的单（负责人可以取消本项目任何一张），
   * 且必须还没开工（待规划 / 待办、没有在跑、没有 PR），并写明原因。
   */
  private checkAgentCancel(i: Issue, actor: string, reason?: string) {
    const lead = this.leadOf(i)?.agent;
    if (i.createdBy !== actor && lead !== actor) throw new WorkError(`只能取消自己建的工作项（${this.key(i)} 由 ${i.createdBy ?? "人"} 创建）；需要取消请留言说明，交给负责人或人处理`);
    if (!["backlog", "todo"].includes(i.status) || this.activeRun(i.id) || i.pr) throw new WorkError(`${this.key(i)} 已经开工，不能由智能体取消；请留言说明，交给人处理`);
    if (!reason?.trim()) throw new WorkError("取消工作项需要写明原因（reason），比如「与 S2T-52 重复」");
  }

  /** 同项目其他未完成的工作项（给验收用来划清范围）：依赖本单的排前面，最多 15 条 */
  private openSiblings(i: Issue): string[] {
    const list = this.issues().filter((x) => x.projectId === i.projectId && x.id !== i.id && !["done", "canceled"].includes(x.status));
    const dep = (x: Issue) => (x.dependsOn ?? []).includes(i.id);
    return list.sort((a, b) => Number(dep(b)) - Number(dep(a))).slice(0, 15).map((x) => `${this.key(x)} ${x.title}${dep(x) ? "（依赖本单）" : ""}`);
  }

  private leadOf(i: Issue): Lead | null { const l = this.proj(i.projectId)?.lead; return l && l.mode !== "off" ? l : null; }

  /** 负责人巡检：分诊 bug；持续迭代模式下提出改进项 */
  /** 两次例行巡检的最短间隔（测试里调小） */
  patrolGapMs = 30 * 60_000;
  async leadTick() {
    const day = new Date().toDateString();
    for (const p of this.projectsRaw()) {
      const L = p.lead;
      if (L.mode === "off") continue;
      if (L.runsDay !== day) { L.runsDay = day; L.runsToday = 0; this.saveProj(p); }
      if (L.runsToday >= L.dailyRuns) continue;
      const its = this.issues().filter((i) => i.projectId === p.id);
      const bug = L.duties.bugs && its.filter((i) => i.labels.includes("bug") && !i.assignee && ["backlog", "todo"].includes(i.status) && this.linearAutoAllows(i)).sort(byPriority)[0];
      if (bug) {
        bug.assignee = pickDevRole(this.store, bug, L.agent);
        this.addComment(bug.id, L.agent, "lead", `分诊：判定为 bug，指派给 ${bug.assignee} 修复。`);
        bug.status = "todo";
        this.save(bug);
        await this.syncStatusRemote(bug).catch(() => []);
        this.leadLog(p, `分诊 ${this.key(bug)}「${bug.title}」：bug，指派给 ${bug.assignee} 修复`);
        p.lead.runsToday++;
        this.saveProj(p);
        await this.startRun(bug, L.agent);
        this.emit("lead");
        continue;
      }
      if (L.mode !== "autopilot" || its.filter((i) => i.status === "in_progress").length >= 2) continue;
      if (this.simulate) {
        const pool = [["优化首屏加载", "首屏 LCP 偏高，压缩图片并延迟加载非关键资源。\n\n验收标准：\n- LCP 低于 2.5s\n- 页面功能不受影响"], ["补充关键流程的端到端测试", "为核心流程补充浏览器验收用例。\n\n验收标准：\n- 覆盖登录、创建、删除三条主流程\n- CI 中可重复运行"]]
          .filter(([t]) => !its.some((i) => i.title === t));
        if (!pool.length || Math.random() > 0.35) continue;
        const [title, description] = pool[0];
        const i = this.newIssue(p, { title, description, labels: ["负责人提议"], priority: 3, assignee: pickDevRole(this.store, { title, description }, L.agent), createdBy: L.agent, status: "todo" });
        this.addComment(i.id, L.agent, "lead", `持续迭代：发现改进点，创建本工作项。\n${description}`);
        this.leadLog(p, `持续迭代：提出并开始 ${this.key(i)}「${title}」`);
        await this.startRun(i, L.agent);
      } else {
        // 真实模式：让负责人智能体巡检项目，必要时用 create_issue 提出改进项
        if (!this.store.getAgent(L.agent)) continue;
        const open = its.filter((i) => !["done", "canceled"].includes(i.status)).map((i) => `- ${this.key(i)} [${STATUS_LABEL[i.status]}] ${i.title}`).join("\n");
        // 巡检要花一次完整的模型调用（负责人通常用最贵的模型）：上次巡检还没结束、距上次不到 30 分钟、
        // 或者工作项状态和上次巡检时完全一样（例如夜里都在等额度），就跳过
        const sig = createHash("sha1").update(open).digest("hex").slice(0, 16);
        const prev = L.patrol;
        const prevTask = prev?.taskId ? this.store.getTask(prev.taskId) : null;
        if (prevTask && !TERMINAL.has(prevTask.status)) continue;
        if (prev && (Date.now() - Date.parse(prev.at) < this.patrolGapMs || prev.sig === sig)) continue;
        const patrolTask = this.runtime.submit(L.agent, `你是项目「${p.name}」的负责人，正在做例行巡检。\n\n未完成的工作项：\n${open || "（无）"}\n\n如果发现明确、有价值且不与现有工作项重复的改进点，用 create_issue 提出至多 1 个（写清验收标准，指派给合适的智能体并设为 todo）；没有就直接回复「无需新增」。另外，未完成列表里如果有明确与其他工作项重复、或已经不再需要的待规划 / 待办单，用 update_issue 设为 canceled 并在 reason 里写明原因（比如「与 S2T-52 重复」）。`, { source: "issue" });
        p.lead.patrol = { at: now(), sig, taskId: patrolTask.id };
        this.leadLog(p, "持续迭代：开始例行巡检");
      }
      p.lead.runsToday++;
      this.saveProj(p);
      this.emit("lead");
    }
  }

  // ======================= 工作项 =======================
  private newIssue(p: Project, o: Partial<Issue> & { title: string }): Issue {
    const fresh = this.proj(p.id)!;
    const i: Issue = {
      id: this.store.nextSeq("issue"), projectId: p.id, number: fresh.nextNumber++, title: o.title, description: o.description ?? "",
      status: o.status ?? (o.assignee ? "todo" : "backlog"), priority: o.priority ?? 0, assignee: o.assignee ?? null, labels: o.labels ?? [],
      parentId: o.parentId ?? null, createdBy: o.createdBy ?? ME, createdAt: now(), updatedAt: now(), github: null, linear: null, pr: null, phases: [], cycle: 0, phase: null, blocked: null,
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
  private checkAssignee(name: string | null | undefined): string | null {
    if (!name) return null;
    if (!this.store.getAgent(name)) throw new WorkError(`智能体 ${name} 不存在`);
    return name;
  }

  async create(input: { projectId: string; title: string; description?: string; status?: string; priority?: number; assignee?: string | null; labels?: string[]; parent?: string | null; github?: boolean; linear?: boolean; hotfix?: boolean; dependsOn?: (string | number)[] }, actor = ME): Promise<ReturnType<Work["view"]>> {
    const p = this.proj(input.projectId);
    if (!p) throw new WorkError("请先选择项目");
    if (!input.title?.trim()) throw new WorkError("标题不能为空");
    const i = this.newIssue(p, {
      title: input.title.trim(), description: input.description ?? "", priority: input.priority ?? 0, labels: input.labels ?? [],
      assignee: this.checkAssignee(input.assignee), parentId: input.parent ? this.find(input.parent).id : null, createdBy: actor,
      status: input.status || undefined,
    });
    if (input.dependsOn?.length) i.dependsOn = this.resolveDeps(i, input.dependsOn);
    if (input.hotfix) {
      i.labels = [...new Set(["hotfix", ...i.labels])];
      i.priority = 1;
      i.assignee ||= pickDevRole(this.store, i);
      i.status = "todo";
    }
    this.save(i);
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

  async update(ref: string | number, patch: { title?: string; description?: string; status?: string; priority?: number; assignee?: string | null; labels?: string[]; parent?: string | null; dependsOn?: (string | number)[]; reason?: string; express?: boolean }, actor = ME) {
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
    if (patch.express !== undefined && actor === ME) { i.express = patch.express; i.triaged = true; }
    const depsBefore = (before.dependsOn ?? []).join(",");
    if (patch.dependsOn !== undefined) i.dependsOn = this.resolveDeps(i, patch.dependsOn);
    const ch: string[] = [];
    if ((i.dependsOn ?? []).join(",") !== depsBefore) ch.push(`依赖 → ${i.dependsOn?.length ? i.dependsOn.map((d) => this.key(this.getIssue(d)!)).join("、") : "无"}`);
    if (i.status !== before.status) ch.push(`状态 ${STATUS_LABEL[before.status]} → ${STATUS_LABEL[i.status]}`);
    if (i.assignee !== before.assignee) ch.push(`负责人 ${before.assignee ?? "无"} → ${i.assignee ?? "无"}`);
    if (i.priority !== before.priority) ch.push(`优先级 ${PRIORITY_LABEL[before.priority]} → ${PRIORITY_LABEL[i.priority]}`);
    if (!!i.express !== !!before.express) ch.push(i.express ? "流程 → 直通（只走执行 + 合并前检查）" : "流程 → 完整（需求理解 → 计划 → 执行 → 测试 → 评审）");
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

  /** 需要人处理的事项：只有需求待确认与最终验收（负责人关闭时，失败也需要人处理） */
  attention(projectId?: string) {
    const out: { kind: string; issue: ReturnType<Work["view"]>; text: string }[] = [];
    for (const i of this.issues().filter((x) => !projectId || x.projectId === projectId)) {
      const v = this.view(i);
      const leadOff = this.proj(i.projectId)?.lead.mode === "off";
      if (i.blocked && i.leadDeciding) continue; // 项目负责人正在代为确认
      if (i.blocked) out.push({ kind: "confirm", issue: v, text: `需求待确认：${i.blocked.length} 个问题` });
      // 自动恢复两次仍然卡住、已交给人的：不管状态如何都要人看（负责人正在代为决定时除外）。
      // 放在「等提测」判断之前——已合并到本地的单卡住了，不能当成在等测试同学
      else if (i.stuck && v.wait?.code === "stuck" && v.wait.to === "human") out.push({ kind: "stuck", issue: v, text: `卡住了：${i.stuck.reason}` });
      else if (this.waitingCi.has(i.id)) continue; // Hub 在等 CI，结果出来后自动审核、合并或拦下，不需要人操作
      else if (i.status === "in_review" && this.waitsForTesting(i)) continue;
      else if (i.status === "in_review" && this.seniorRunning.has(i.id)) continue;
      else if (i.status === "in_review") out.push({ kind: "review", issue: v, text: i.pr?.local === "local" ? (i.pr.state === "merged" ? "已合并到本地，等你提测" : "验收后合并到本地") : i.pr?.local === "branch" ? `分支 ${i.pr.branch} 已推送，最终验收` : i.pr?.guard && i.pr.state === "open" ? `安全护栏拦截：${i.pr.guard}` : i.pr?.state === "merged" ? `最终验收（PR #${i.pr.number} 已由 AI 合并）` : i.pr?.state === "open" ? `验收并合并 PR #${i.pr.number}` : "最终验收" });
      else if (leadOff && i.status === "todo" && v.lastRun?.status === "failed") out.push({ kind: "failed", issue: v, text: "运行失败（项目负责人已关闭，需要你处理）" });
    }
    return out.sort((a, b) => priorityRank(a.issue.priority) - priorityRank(b.issue.priority));
  }

  /**
   * 需求待确认时先问项目负责人：给它需求描述、项目知识、已有讨论，让它逐条回答。
   * 有把握的直接代为确认、开发继续；拿不准的整理成更具体的问题再交给人。负责人关闭或调用失败时直接交给人。
   */
  private async leadConfirm(id: number, questions: string[], asker: string) {
    const i = this.getIssue(id);
    if (!i) return;
    const p = this.proj(i.projectId)!;
    const L = p.lead;
    const key = this.key(i);
    const toHuman = (qs: string[], why?: string) => {
      const cur = this.getIssue(id);
      if (!cur?.blocked) return;
      cur.blocked = qs;
      cur.leadDeciding = false;
      this.save(cur);
      if (why) this.addComment(cur.id, L.agent, "lead", why);
      this.notify.push("confirm", `${key} 需求待确认`, `${cur.title}：${qs.length} 个问题需要你回答，回答后才会继续。`, key);
      this.emit("issue");
    };
    if (L.mode === "off" || !this.store.getAgent(L.agent)) return toHuman(questions);
    i.leadDeciding = true;
    this.save(i);
    this.addComment(i.id, L.agent, "lead", "项目负责人正在根据需求描述和项目知识回答这些问题，替需求方定下来。");
    this.emit("issue");
    const knowledge = this.settings.knowledge(p.id).filter((k) => k.on).map((k) => `- [${k.kind}] ${k.text}`).join("\n");
    const talk = this.comments(i.id).filter((c) => c.kind === "user" || c.kind === "lead").slice(-10).map((c) => `[${c.author}] ${c.body.slice(0, 1500)}`).join("\n\n");
    const prompt = [
      `你是项目「${p.name}」的负责人。开发智能体 ${asker} 在开始做 ${key} 之前，认为需求不够具体，提了几个问题。`,
      "请你代替需求方回答，每个问题都要给出明确的决定：没有人会再来回答，全流程由 AI 推进。能根据需求描述、项目知识、已有讨论和项目常识定的，直接定；涉及业务取舍、产品口径拿不准的，选最保守、改动最小、事后最容易调整的做法，并把这个假设写清楚（写成「假设：…，如需调整另开单」）；需要外部系统账号或真实数据才能做的部分，写明先用什么替代（夹具 / 模拟数据 / 只做到哪一步），剩下的拆成依赖项写在补充需求里。",
      "不要编造需求方没表达过的业务规则：拿不准的不是去猜，而是选保守做法并写明假设，让人事后能一眼看出、要改另开单。",
      `## 工作项\n${key}：${i.title}\n\n${i.description.slice(0, 6000)}`,
      knowledge ? `## 项目知识（必须遵守）\n${knowledge}` : "",
      talk ? `## 已有讨论\n${talk}` : "",
      `## 开发提的问题\n${questions.map((x, n) => `${n + 1}. ${x}`).join("\n")}`,
      '最后只输出一个 JSON（不要别的文字）：{"answer":"写成补充需求：每个问题的决定、做的假设、可验证的验收标准"}。',
    ].filter(Boolean).join("\n\n");
    let out: { answer?: string; ask?: string[] } | null = null;
    try {
      const r = await this.runtime.callAgent(L.agent, prompt, { timeoutMs: 6 * 60_000, priority: 1 });
      const m = (r.result ?? "").match(/\{[\s\S]*\}/);
      out = m ? JSON.parse(m[0]) : null;
    } catch { out = null; }
    const cur = this.getIssue(id);
    if (cur && !cur.blocked) { cur.leadDeciding = false; this.save(cur); }
    if (!cur?.blocked) return; // 期间人已经回答了
    // 全流程无人：负责人没给出结论，或者还留了问题，也不转给人——按需求描述 + 保守假设继续，问题记在补充需求里
    const answer0 = String(out?.answer ?? "").trim();
    const ask = (Array.isArray(out?.ask) ? out!.ask : []).map((x) => String(x).trim()).filter(Boolean);
    const answer = [answer0 || "负责人没能给出结论：按现有需求描述实现，下面的问题按最保守、改动最小的做法处理。",
      ...(ask.length || !answer0 ? [`\n未定的问题（按保守做法处理，写明假设；需要调整的另开单）：\n${(ask.length ? ask : questions).map((x) => `- ${x}`).join("\n")}`] : [])].join("\n");
    if (cur) {
      this.leadLog(p, `代为确认 ${key} 的需求，开发继续${ask.length || !answer0 ? "（有问题按保守假设处理）" : ""}`);
      this.confirmRequirement(cur.id, answer, L.agent);
      return;
    }
  }

  confirmRequirement(ref: string | number, answer: string, by: string = ME) {
    const i = this.find(ref);
    if (!i.blocked) return;
    this.addComment(i.id, by, by === ME ? "user" : "lead", by === ME ? answer : `项目负责人代为确认需求：\n${answer}`);
    if (by === ME && i.leadDraft) answer = `${i.leadDraft}\n\n${answer}`;
    i.leadDraft = null;
    i.leadDeciding = false;
    i.description = `${i.description}\n\n## 需求确认（补充）\n${answer}`.trim();
    i.blocked = null;
    i.reqConfirmed = true;
    const rec = i.phases.findLast((p) => p.result === "blocked");
    if (rec) { rec.result = "pass"; rec.endedAt = now(); rec.note = `需求已确认：${answer.slice(0, 40)}`; }
    this.enterPhase(i, "plan");
    this.save(i);
    const w = this.confirmWaiters.get(i.id);
    this.confirmWaiters.delete(i.id);
    if (w) w(answer);
    else if (i.assignee && !this.activeRun(i.id)) void this.startRun(i, by, { resume: true });
    this.emit("issue");
  }

  // ======================= 执行与生命周期 =======================
  private async maybeAutoRun(i: Issue, by: string) {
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
    if (free <= 0) return 0;
    let n = 0;
    // 先收尾、再开新：越接近做完的越先放行（已过的阶段越多、代码已经交付过的优先），同一档再按优先级。
    // 只按优先级排时，代码早就做完、只差一次验收的单会被一串还没开工的新单挡在后面（12-01 OPS-386）
    const progress = (x: Issue) => (x.pr ? 100 : 0) + (x.phases ?? []).filter((r) => r.cycle === x.cycle && r.result === "pass").length * 10 + (x.cycle ?? 0);
    for (const i of this.issues().filter((x) => x.waitingSlot && x.status === "todo" && x.assignee).sort((a, b) => progress(b) - progress(a) || priorityRank(a.priority) - priorityRank(b.priority))) {
      if (free <= 0) break;
      if (await this.startRun(i, "名额空出")) { n++; free--; }
    }
    return n;
  }
  /** 正在处理运行结束后的收尾（交付、审核、合并）的数量 */
  private finishing = 0;
  /** 重启后（或取消重启时）放行被挂起的工作项 */
  resumeParked(): number {
    const list = this.issues().filter((i) => i.waitingRestart);
    for (const i of list) {
      i.waitingRestart = false;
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
    for (const i of this.issues().filter((x) => x.budgetHold && x.status !== "todo")) { i.budgetHold = false; this.save(i); }
    for (const i of this.issues().filter((x) => x.budgetHold && x.status === "todo" && x.assignee && !this.activeRun(x.id))) {
      if (await this.startRun(i, "预算恢复")) n++;
    }
    return n;
  }

  /**
   * 最近连续失败了几次（自动重试的上限按它算，而不是按总运行次数——跑过几轮正常交付的工作项也该能重试）。
   * 因服务重启中断的不算；遇到正常完成的运行就停；最近一次「完成但没走完生命周期」算一次。
   */
  private failStreak(i: Issue, runs = this.runsOf(i.id)): number {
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
  private liveOf(i: Issue, runs: Task[], deps: { key: string; met: boolean }[]): { text: string; tone: "run" | "wait" | "need" | "fail"; title?: string } | null {
    const active = runs.filter((r) => !TERMINAL.has(r.status));
    const qa = this.qa?.runsFor(this.hubKey(i)).find((r) => r.status === "queued" || r.status === "running");
    if (active.length) {
      const queued = active.every((r) => r.status === "pending");
      if (queued) return { text: "排队中", tone: "wait", title: "并发已满，按优先级等待" };
      return { text: i.phase ? `${PHASE_LABEL[i.phase]}中` : "执行中", tone: "run" };
    }
    if (qa) return qa.status === "running" ? { text: "验收中", tone: "run" } : { text: "验收排队", tone: "wait", title: "共用测试环境，一次只跑一个" };
    if (i.budgetHold && i.status === "todo") return { text: "预算熔断", tone: "need", title: "预算已用完，暂不执行；在「设置 → 预算与安全」调整后自动继续" };
    if (i.blocked && i.leadDeciding) return { text: "负责人确认需求", tone: "run" };
    if (i.blocked) return { text: "等你确认需求", tone: "need" };
    if ((i.netRetries ?? 0) > 0 && i.status === "in_progress") return { text: "网络重试中", tone: "wait", title: "网络异常，稍后从中断的阶段继续" };
    const waiting = deps.filter((d) => !d.met);
    if (waiting.length && ["todo", "backlog"].includes(i.status)) return { text: "等依赖", tone: "wait", title: `等 ${waiting.map((d) => d.key).join("、")} 完成` };
    if (this.pauseStarts && i.assignee && i.status === "todo") return { text: "重启后开始", tone: "wait" };
    if (i.waitingSlot && i.status === "todo") return { text: "等名额", tone: "wait", title: `同时进行中的工作项已满（${this.settings.get().concurrency.issues} 个），有单结束就自动开始` };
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
  private liveDetail(i: Issue, runs: Task[]): { who: string; action: string; since: string; step?: string } | null {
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
  private depMet(d: Issue) {
    if (d.status === "done" || d.pr?.state === "merged") return true;
    // 已交付、确实没有代码改动的（只出方案 / 结论）：下游能用了，不必等人工提测
    return d.status === "in_review" && !!d.lifecycleDone && !d.pr && !this.hasUnregisteredCode(d);
  }
  /** 工作目录里有提交但没登记交付（兜底登记之前），这类不能当「没代码」放行 */
  private hasUnregisteredCode(d: Issue): boolean {
    const p = this.proj(d.projectId);
    return !!p?.repo && !!d.assignee && this.workspace.enabledFor(p, this.store.getAgent(d.assignee)) && existsSync(this.workspace.dir(p, this.hubKey(d)));
  }
  /** 还没满足的依赖（被删掉的依赖忽略） */
  private depsPending(i: Issue): Issue[] {
    return (i.dependsOn ?? []).map((id) => this.getIssue(id)).filter((d): d is Issue => !!d && !this.depMet(d));
  }
  /** 把编号 / id 解析成同项目的工作项 id；拒绝依赖自己、跨项目和循环依赖 */
  private resolveDeps(i: Issue, refs: (string | number)[]): number[] {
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
  /** 某个工作项完成 / 合并后，唤醒依赖它、且依赖已全部满足的待办工作项 */
  private releaseDependents(depId: number) {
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
      for (const x of this.issues().filter((x) => x.dependsOn?.includes(depId))) {
        if (x.status !== "todo" || !x.assignee || this.activeRun(x.id) || this.depsPending(x).length) continue;
        this.addComment(x.id, "system", "system", `▶ 依赖已全部完成（最后一个：${this.key(this.getIssue(depId)!)}），自动开始执行`);
        void this.startRun(x, "依赖完成");
      }
    });
  }
  private enterPhase(i: Issue, phase: Phase) {
    i.phases.push({ cycle: i.cycle, phase, result: "active", note: "", startedAt: now(), endedAt: null });
    i.phase = phase;
  }
  /** 开始一次运行。resume = 从当前阶段继续（哨兵重启、需求确认后恢复） */
  async startRun(i: Issue, by: string, opts: { resume?: boolean; hops?: number } = {}): Promise<Task | null> {
    // 即将空闲重启：新的运行先挂起，重启后自动开始（继续中的生命周期不受影响）
    if (this.pauseStarts && !opts.resume) {
      if (!i.waitingRestart) {
        i.waitingRestart = true;
        this.save(i);
        this.addComment(i.id, "system", "system", "⏸ 服务即将重启（等运行中的工作项结束），重启后自动开始");
        this.emit("issue");
      }
      return null;
    }
    // 依赖没满足就不开始（指派、负责人分诊、Linear 自动执行都走这里）；继续中的生命周期不受影响
    const pending = opts.resume ? [] : this.depsPending(i);
    if (pending.length) {
      if (!i.waitingDeps) {
        i.waitingDeps = true;
        this.save(i);
        this.addComment(i.id, "system", "system", `⏸ 等待依赖 ${pending.map((d) => `${this.key(d)}「${d.title}」`).join("、")} 完成（或 PR 合并）后自动开始`);
        this.emit("issue");
      }
      return null;
    }
    if (i.waitingDeps) { i.waitingDeps = false; this.save(i); }
    // 同时进行中的工作项上限：每张单都要起开发服务、跑测试，开太多会把机器拖到换页、全都变慢。
    // 续跑（重启恢复、网络重试、哨兵）不占新名额，否则做到一半的单会被卡在外面
    const limit = this.settings.get().concurrency.issues;
    if (!opts.resume && limit > 0 && this.activeIssues().length >= limit && !this.activeRun(i.id)) {
      if (!i.waitingSlot) {
        i.waitingSlot = true;
        this.save(i);
        this.addComment(i.id, "system", "system", `⏸ 同时进行中的工作项已满（${limit} 个），排队等名额，有单结束就自动开始`);
        this.emit("issue");
      }
      return null;
    }
    if (i.waitingSlot) { i.waitingSlot = false; this.save(i); }
    const why = this.budgetBlockedFor(i);
    if (why) {
      if (!i.budgetHold) {
        i.budgetHold = true;
        // 停在哪就等在哪：记下当前阶段，预算恢复后从这里接着做，不从「需求理解」重来
        i.resumeFrom ??= (opts.resume ? i.phase : null) ?? i.phases.findLast((r) => r.result === "active" || r.result === "blocked")?.phase ?? i.phase ?? null;
        this.save(i);
        this.addComment(i.id, "system", "system", `⛔ 预算熔断：${why}，暂不执行`);
        this.notify.push("budget", `${this.key(i)} 因预算熔断暂停`, `${i.title}：${why}。调整预算后可继续。`, this.key(i));
        this.emit("issue");
      }
      return null;
    }
    // 分诊要调模型（几十秒），放在所有提前返回之后：等依赖、等名额、预算熔断的单根本跑不起来，不值得花这一次。
    // 判完必须重新读一份——这段时间里别的流程（交回开发、提测打回…）可能改了它，下面的 save 会把那些改动盖掉
    if (!opts.resume && this.needsTriage(i)) {
      await this.triage(i).catch(() => {});
      i = this.getIssue(i.id) ?? i;
    }
    i.budgetHold = false;
    i.stuck = null;
    // 上次因基础设施原因中断：从中断的阶段继续，不新开一轮（轮次只留给「评审不通过、重来」）
    let resume = !!opts.resume;
    if (!resume && i.resumeFrom && i.cycle > 0) {
      this.enterPhase(i, i.resumeFrom);
      resume = true;
    }
    i.resumeFrom = null;
    if (!resume || !i.phase) {
      i.cycle = (i.cycle ?? 0) + 1;
      i.lifecycleDone = false;
      this.enterPhase(i, i.express ? "do" : "understand");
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
  private testFailures(i: Issue): { cycle: number; run: string; report: string }[] {
    return i.phases.filter((r) => r.phase === "test" && r.result === "fail" && r.qaRun)
      .map((r) => ({ cycle: r.cycle, run: r.qaRun!, report: this.qa?.failureReport?.(r.qaRun!, this.shotDir) || r.note }));
  }

  /** 带着原对话续跑时发的那一句：不重复整份需求，提醒它接着做、别重来 */
  /** 新的一轮、接着原会话：说清上一轮为什么没通过，要求先指出错在哪再动手（会话可能被压缩过，原因要随消息带上） */
  private newRoundInput(i: Issue): string {
    const prevCycle = i.cycle - 1;
    const fail = i.phases.filter((r) => r.cycle === prevCycle && r.result === "fail").at(-1);
    const tf = this.testFailures(i).filter((x) => x.cycle === prevCycle).at(-1);
    const notes = this.comments(i.id).filter((c) => (c.kind === "user" || c.kind === "lead") && c.createdAt >= (i.phases.find((r) => r.cycle === prevCycle)?.startedAt ?? "")).slice(-3);
    return [
      `${this.key(i)} 开始第 ${i.cycle} 轮。上一轮（第 ${prevCycle} 轮）没有通过${fail ? `，卡在「${PHASE_LABEL[fail.phase]}」：${fail.note}` : "。"}`,
      tf ? `\n上一轮最后一次验收的完整记录：\n${tf.report.slice(0, 6000)}` : "",
      notes.length ? `\n这期间的意见：\n${notes.map((c) => `[${c.author}] ${c.body.slice(0, 1500)}`).join("\n\n")}` : "",
      "\n先用两三句话说明：上一轮错在哪、这一轮打算怎么改（不要重复上一轮已经证明不行的做法）。然后从「需求理解」开始重新走生命周期，每个阶段完成后照常调用 report_phase。工作目录里上一轮的改动都还在，按需要保留或修改。",
    ].filter(Boolean).join("\n");
  }
  private continueInput(i: Issue): string {
    if (i.retest && (i.phase ?? i.resumeFrom) === "do") return [
      `（上次运行在等 Hub 对 ${this.key(i)} 的验收结果时中断了（服务重启或工具调用超时），不是你的问题。上面是你之前的完整过程，工作目录里的改动都还在。）`,
      "测试阶段由 Hub 执行（验收队列），不由你汇报。请确认改动都已提交、工作区干净后，直接再调用一次 report_phase(phase=\"do\")，Hub 会重新跑验收并告诉你结果；单独调用它、超时设 1 小时（如 // @options: {\"timeout_ms\":3600000}）；验收还在进行的话 Hub 会直接接上，不会重测。不要重做执行阶段，也不要自己测试或汇报测试阶段。",
    ].join("\n");
    return [
      `（运行被中断了——网络异常或服务重启，不是你的问题。上面是你之前的完整过程，工作目录里的改动都还在。）`,
      `请接着做 ${this.key(i)} 的「${PHASE_LABEL[i.phase ?? "understand"]}」阶段：先看一眼工作目录现状确认做到哪了，然后从中断的地方继续，不要重做已经完成的步骤。`,
      "阶段完成后照常调用 report_phase 汇报。",
      // 正在返工：把最近一次测试失败的完整记录再给一遍（之前可能只拿到了一句总结）
      ...(i.phase === "do" ? (() => { const f = this.testFailures(i).filter((x) => x.cycle === i.cycle).at(-1); return f ? ["", "这次返工要解决的测试失败（完整记录）：", f.report] : []; })() : []),
    ].join("\n");
  }
  /** 每个运行已经转交到哪条留言（时间） */
  private notesSeen = new Map<string, string>();
  /**
   * 运行期间新来的人工 / 负责人留言：智能体每次调用 Hub 工具时附在结果后面。
   * 否则留言只在下次运行开始时才看得到——正在跑的智能体会按过时的指示一路做完。
   */
  private newNotes(task: Task): string {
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
  private rtOf(agent: string, i?: Issue): string {
    const a = this.store.getAgent(agent);
    const b = i?.boost ? this.boostTarget(agent) : null;
    return b ? `${b.runtime} ${b.model}`.trim() : a ? `${a.runtime ?? ""} ${a.cliModel ?? ""}`.trim() : "";
  }

  // ---------- 按质量信号升级模型 ----------
  /** 升级后用的底座和模型；没开、底座没配置、或智能体本来就在用它时返回 null */
  private boostTarget(agent: string | null | undefined): { runtime: string; model: string } | null {
    const S = this.settings.get(), E = S.escalation, a = agent ? this.store.getAgent(agent) : null;
    if (!a || !E?.on || !E.runtime || !S.runtimes[E.runtime]?.template) return null;
    if ((a.runtime ?? "builtin") === E.runtime && (a.cliModel ?? "") === (E.model ?? "")) return null;
    return { runtime: E.runtime, model: E.model ?? "" };
  }
  /** 运行开始时：已升级的工作项，负责它的智能体换用升级模型（只换底座和模型，角色、提示词、技能不变） */
  private agentFor(task: Task, agent: Agent): Agent | null {
    if (task.issueId == null || task.parentId !== null || task.source !== "issue") return null;
    if (!this.getIssue(task.issueId)?.boost) return null;
    const b = this.boostTarget(agent.name);
    return b ? { ...agent, runtime: b.runtime, cliModel: b.model } : null;
  }
  /** 测试 / 评审未通过、CI 修复、资深评审退回，合计返工了几次 */
  private reworks(i: Issue) {
    const tests = i.phases.filter((r) => r.result === "fail" && (r.phase === "test" || r.phase === "review")).length;
    const visual = i.visualFixes ?? 0;
    return { tests, ci: i.ciFixes ?? 0, senior: i.seniorReviews ?? 0, visual, total: tests + (i.ciFixes ?? 0) + (i.seniorReviews ?? 0) + visual };
  }
  /** 还能不能升级（没升级过，且设置里有可用的升级模型） */
  canBoost(i: Issue) { return !i.boost && !!this.boostTarget(i.assignee); }
  /** 标记升级并留言；调用方负责保存。返回是否真的升级了 */
  private boost(i: Issue, reason: string): boolean {
    const b = this.boostTarget(i.assignee);
    if (i.boost || !b) return false;
    const to = `${b.runtime}${b.model ? ` ${b.model}` : ""}`;
    i.boost = { at: now(), reason, to };
    this.addComment(i.id, "system", "system", `⬆ ${reason}，这张单之后改由 ${to} 接手（仍是 ${i.assignee} 的角色和技能，只换模型）`);
    return true;
  }
  /** 每次开始运行前看一眼质量信号：返工次数到了、或连续没跑完，就升级 */
  private maybeBoost(i: Issue) {
    if (!this.canBoost(i)) return;
    const r = this.reworks(i), need = Math.max(1, this.settings.get().escalation.reworks || 2);
    if (r.total >= need) {
      const parts = [r.tests ? `测试 / 评审未通过 ${r.tests} 次` : "", r.ci ? `CI 修复 ${r.ci} 次` : "", r.senior ? `资深评审退回 ${r.senior} 次` : "", r.visual ? `视觉评审退回 ${r.visual} 次` : ""].filter(Boolean);
      this.boost(i, `已经返工 ${r.total} 次（${parts.join("、")}）`);
    } else if (this.failStreak(i) >= 2) this.boost(i, `连续 ${this.failStreak(i)} 次运行没有跑完`);
  }
  /** 写入隔离拦下了越界写入：在工作项里留一条记录（哪次运行、想写哪里） */
  sandboxDenied(task: Task, paths: string[]) {
    const root = task.parentId ? this.store.getTask(task.rootId) ?? task : task;
    if (root.issueId == null) return;
    this.addComment(root.issueId, "system", "system", `🔒 写入隔离拦下了 ${task.agent} 对工作目录之外的写入（运行 ${task.id.slice(0, 8)}）：\n${paths.map((p) => `- \`${p}\``).join("\n")}\n智能体只能修改这个工作项的目录。确实需要写的目录，可以在 设置 → 安全护栏 → 额外允许写入的目录 里加上。`, root.id);
  }
  sessionStarted(task: Task, id: string) {
    const i = task.issueId != null ? this.getIssue(task.issueId) : undefined;
    if (i?.session?.id === id && !i.session.started) { i.session = { ...i.session, started: true }; this.save(i); }
    const alt = i && Object.entries(i.altSessions ?? {}).find(([, a]) => a.id === id && !a.started);
    if (i && alt) { i.altSessions = { ...i.altSessions, [alt[0]]: { ...alt[1], started: true } }; this.save(i); }
  }
  /** 内置底座续跑：把被中断那次运行的对话装回去（去掉末尾没有结果的工具调用），再接上新的一句 */
  resumeMessagesFor(task: Task): BetaMessageParam[] | null {
    if (task.issueId == null || task.parentId !== null || task.source !== "issue") return null;
    const s = this.getIssue(task.issueId)?.session;
    if (!s?.prevTask || s.agent !== task.agent) return null;
    const msgs = this.store.getMessages(s.prevTask);
    if (msgs.length < 2) return null;
    const out = msgs.slice();
    // 末尾是带工具调用的助手消息（结果没回来就被打断了）：去掉，不然接口会报缺少 tool_result
    while (out.length && out.at(-1)!.role === "assistant") out.pop();
    // 末尾是工具结果：后面要接新的用户消息，合并成同一条用户消息
    const tail = out.at(-1);
    const add = { type: "text" as const, text: task.input };
    if (tail?.role === "user") out[out.length - 1] = { role: "user", content: [...(Array.isArray(tail.content) ? tail.content : [{ type: "text" as const, text: String(tail.content) }]), add] as never };
    else out.push({ role: "user", content: task.input });
    return out;
  }
  private builtinHasHistory(taskId?: string | null): boolean {
    return !!taskId && this.store.getMessages(taskId).length > 1;
  }

  private buildInput(i: Issue, resume = false): string {
    const p = this.proj(i.projectId)!;
    const parts = [`你被分配了工作项 ${this.key(i)}：${i.title}`, `项目：${p.name}　优先级：${PRIORITY_LABEL[i.priority]}${i.labels.length ? `　标签：${i.labels.join("、")}` : ""}`];
    if (i.parentId) { const par = this.getIssue(i.parentId); if (par) parts.push(`父工作项：${this.key(par)} ${par.title}\n${par.description.slice(0, 1500)}`); }
    parts.push(`## 描述\n${i.description.trim() || "（无）"}`);
    // 被越多次经历印证的经验越靠前
    const knowledge = this.settings.knowledge(p.id).filter((k) => k.on).sort((a, b) => (b.hits ?? 1) - (a.hits ?? 1));
    if (knowledge.length) parts.push(`## 项目知识（务必遵守）\n${knowledge.map((k) => `- [${k.kind}] ${k.text}${(k.hits ?? 1) > 1 ? `（已发生 ${k.hits} 次）` : ""}`).join("\n")}`);
    const comments = this.comments(i.id).filter((c) => c.kind === "user" || c.kind === "lead").slice(-10);
    if (comments.length) parts.push(`## 讨论记录（较早 → 较新）\n${comments.map((c) => `[${c.author}] ${c.body.slice(0, 1500)}`).join("\n\n")}`);
    if (resume && i.phase) parts.push(`## 进度\n这是第 ${i.cycle} 轮，此前阶段的结论：\n${i.phases.filter((r) => r.cycle === i.cycle && r.result === "pass").map((r) => `- ${PHASE_LABEL[r.phase]}：${r.note}`).join("\n") || "（无）"}\n请从「${PHASE_LABEL[i.phase]}」阶段继续（工作目录里保留着之前的改动，先查看现状再接着做，不要从头重来）。`);
    const owed = (i.followUps ?? []).filter((f) => !f.done);
    if (owed.length) parts.push(`## 别的工作项在等你的数据\n下面这些验收标准要用这张单取回的数据 / 环境才能验证。这张单拿到数据后，在执行阶段里顺带用它重跑这几条，把结论（通过 / 仍然出现，附证据）用 comment_issue 写到对应的工作项上：\n${owed.map((f) => { const s = this.getIssue(f.fromId); return `- ${s ? this.key(s) : "?"}「${f.title}」：${f.note.slice(0, 600)}`; }).join("\n")}`);
    const fails = this.testFailures(i);
    if (fails.length) parts.push(`## 之前测试未通过的记录（返工时务必逐条对照，不要重复之前的改法）\n${fails.map((x) => `第 ${x.cycle} 轮：\n${x.report}`).join("\n\n").slice(0, 12000)}`);
    // 受保护路径的改动要人放行：让智能体知道边界，别把格式化、顺手重构带进这些文件，整张单因此卡在人这里
    const G = this.settings.guard();
    if (G.protectedPaths.length) parts.push(`## 受保护路径
${G.protectedPaths.map((g) => `\`${g}\``).join("、")} 下的改动要人确认后才能合并。只有需求确实需要时才改这些文件；不要对它们跑格式化、调整缩进或换行、做与需求无关的整理。确实需要改时，在汇报里说明改了什么、为什么。`);
    parts.push(i.express ? EXPRESS_GUIDE : LIFECYCLE_GUIDE);
    return parts.join("\n\n");
  }

  private async continuation(task: Task, finalText = ""): Promise<string | null> {
    if (task.issueId == null || task.parentId !== null) return null;
    const i = this.getIssue(task.issueId);
    // 正在等人回答（需求确认等）时不催
    if (!i || i.lifecycleDone || !i.phase || i.blocked?.length) return null;
    const n = (this.nudges.get(task.id) ?? 0) + 1;
    this.nudges.set(task.id, n);
    if (n > 3) return null;
    this.addComment(i.id, "system", "system", `↻ ${task.agent} 在「${PHASE_LABEL[i.phase]}」阶段停下了，生命周期还没走完，提醒它接着做（第 ${n} 次）`, task.id);
    // 测试阶段：智能体是在等 Hub 的验收结果时停下的（多半是 report_phase(do) 被工具超时打断）。
    // 催它「完成当前阶段」会让它自己去测、去汇报测试（12-01 OPS-379 起了 3.4G 的开发服务手工测，汇报 4 次被拒）
    if (i.phase === "test") return `测试由 Hub 执行，正在进行${(() => { const q = i.phases.findLast((r) => r.phase === "test" && r.result === "active")?.qaRun; return q ? `（验收 ${q}）` : ""; })()}。你上一次 report_phase(phase="do") 多半是被工具超时打断了：现在再单独调用一次 report_phase(phase="do")（超时设 1 小时，如 \`// @options: {"timeout_ms":3600000}\`），Hub 会接上同一次验收并把结果返回给你。不要自己测，不要汇报测试或评审，也不要起开发服务。`;
    // 停下来是在等人（请谁决定 / 批准 / 提供数据）：没有人会回复，Hub 替它问负责人，把答复交回同一个会话接着做
    if (WAITING_FOR_SOMEONE.test(finalText) && this.leadOf(i)) {
      const answer = await this.askLead(i, finalText.slice(-3000), task.agent, task.id).catch(() => null);
      if (answer) return `你在等的决定，项目负责人已经答复（以这条为准，覆盖之前的指示）：\n\n${answer}\n\n按这个答复继续完成「${PHASE_LABEL[i.phase]}」阶段，然后调用 report_phase(phase="${i.phase}") 汇报。不要再结束运行去等人：没有人会回复；之后再需要别人拍板，调用 ask_lead 当场拿答复。`;
    }
    return `你还在「${PHASE_LABEL[i.phase]}」阶段，生命周期没有走完，这次运行不能就此结束。需要别人拍板就调用 ask_lead 当场拿答复，不要停下来等人（没有人会回复）。不要只描述打算怎么做：直接动手完成当前阶段剩下的工作，然后调用 report_phase(phase="${i.phase}") 汇报结论。确实需要人来决定时，用 comment_issue 写清楚问题再结束。`;
  }
  private systemExtra(task: Task, agent: { skills?: string[] }): string {
    const all = (agent.skills ?? []).map((id) => this.settings.skill(id)).filter(Boolean) as { id: string; name: string; description: string; instructions: string; always?: boolean }[];
    // 常驻技能直接给正文：实测只挂目录时，智能体三次里有两次不会去加载
    const pinned = all.filter((s) => s.always);
    const rest = all.filter((s) => !s.always);
    return (pinned.length ? `\n\n## 必须遵守的技能规范\n${pinned.map((s) => `### 技能：${s.name}（${s.id}）\n${s.instructions.replace(/^## .*\n+/, "")}`).join("\n\n")}` : "")
      + (rest.length ? `\n\n## 可用技能\n需要时用 load_skill 加载完整指令：\n${rest.map((s) => `- ${s.id}（${s.name}）：${s.description}`).join("\n")}` : "");
  }

  /** 等测试结果并据此推进：通过进入评审，不通过带着完整失败记录退回执行 */
  private async awaitTest(task: Task, issueId: number, qaRun: string, prMsg: string, key: string, signal: AbortSignal): Promise<string> {
    const t = { qaRun };
      let res = await this.runtime.waiting(task.id, () => this.qa!.wait(t.qaRun!, signal));
      let cur = this.getIssue(issueId)!;
      const trec = cur.phases.findLast((r) => r.phase === "test" && r.result === "active")!;
      trec.result = res.passed ? "pass" : "fail";
      trec.endedAt = now();
      trec.note = res.note;
      if (cur.pr) { cur.pr.checks = res.passed ? "passing" : "failing"; cur.pr.tests = res.note.match(/\d+\/\d+/)?.[0] ?? null; }
      // 补验用完仍没验完（没发现缺陷）：交给项目负责人裁定，不当成「测试没过」退回开发，也不交给人
      if (!res.passed && res.onlyUnverified && (cur.testRetries ?? 0) >= 2) {
        cur.testRetries = 0;
        trec.result = "active"; trec.endedAt = null;
        this.save(cur);
        const j = await this.runtime.waiting(task.id, () => this.leadJudgeUnverified(this.getIssue(issueId)!, t.qaRun!, res.note, "合并前检查"));
        cur = this.getIssue(issueId)!;
        const tr = cur.phases.findLast((r) => r.phase === "test" && r.qaRun === t.qaRun) ?? cur.phases.findLast((r) => r.phase === "test")!;
        tr.endedAt = now();
        if (j.pick === "放行") {
          tr.result = "pass";
          tr.note = `${res.note}；负责人放行${j.byDefault ? "（默认）" : ""}`;
          if (cur.pr) cur.pr.checks = "passing";
          res = { ...res, passed: true, note: tr.note };
        } else {
          tr.result = "fail";
          tr.note = `${res.note}；负责人退回`;
          const n = cur.phases.filter((r) => r.cycle === cur.cycle && r.phase === "test" && r.result === "fail").length;
          if (n >= MAX_FIXES) return this.newRound(cur, task, `测试连续 ${n} 次未通过（最后一次是负责人退回没验完的用例）`);
          this.enterPhase(cur, "do");
          this.save(cur);
          this.emit("phase", { key, result: "fail", phase: "test" });
          return [
            `测试没发现缺陷，但有用例补验 2 次仍没验完，项目负责人看过后要求你先做下面这些，让它变得可验（本轮第 ${n} 次返工）：`,
            j.reason,
            `验收记录：\n${(this.qa!.failureReport?.(t.qaRun!, this.shotDir) ?? res.note).slice(0, 6000)}`,
            `做完后在本地自己确认一遍，再调用 report_phase(phase="do")。`,
          ].join("\n\n");
        }
      }
      if (res.passed) {
        this.save(cur);
        if (res.deferredTo?.length) this.linkFollowUps(cur.id, t.qaRun!, res.deferredTo);
        // 本地交付合并前只做代码层验收（没有截图），合并后还有页面验收：到那时一起回填一条，不发两次
        if (deliveryOf(this.proj(cur.projectId)!).mode !== "local") void this.postTestReport(issueId, [{ id: t.qaRun!, label: "测试验收" }]);
        // 前端工作项：功能验收过了，再让视觉评审看一眼成品（截图）；要改就带着具体改法回到执行阶段
        const fix = await this.runtime.waiting(task.id, () => this.visualReview(cur.id, t.qaRun!, task.id).catch(() => null));
        const c2 = this.getIssue(issueId)!;
        if (fix) {
          this.enterPhase(c2, "do");
          this.save(c2);
          this.emit("phase", { key, result: "fail", phase: "test" });
          return `功能验收通过（${res.note}），但视觉评审要求修改（第 ${c2.visualFixes} 次）。下面是评审意见，逐条改掉；截图是本地文件，可以直接打开看。只改意见里提到的界面问题，不要动功能逻辑。\n\n${fix}\n\n改完自己截图对照确认，再调用 report_phase(phase="do")，Hub 会重新验收。`;
        }
        // 直通：合并前检查过了就算走完，不再走评审
        if (c2.express) {
          c2.phase = null;
          c2.lifecycleDone = true;
          this.save(c2);
          this.emit("issue");
          return `${prMsg}合并前检查通过：${res.note}。\n这张单走的是直通模式，不走评审。请输出最终交付内容（说明改了什么、怎么验证的），它会作为评论写回工作项，然后结束。`;
        }
        this.enterPhase(c2, "review"); this.save(c2); this.emit("issue");
        return `${prMsg}测试通过：${res.note}。\n已进入「评审」阶段。${PHASE_HINT.review}`;
      }
      // 没发现缺陷、只是有几条没验完：补验一次（最多两次），不算返工——没东西可改，重跑一轮开发是白花钱
      if (res.onlyUnverified && (cur.testRetries ?? 0) < 2) {
        cur.testRetries = (cur.testRetries ?? 0) + 1;
        trec.result = "active";
        trec.endedAt = null;
        trec.note = `${res.note}（补验第 ${cur.testRetries} 次）`;
        const again = this.qa!.enqueue(this.view(cur), "lifecycle", deliveryOf(this.proj(cur.projectId)!).mode === "local" ? { web: false, stage: "check" } : {});
        trec.qaRun = again;
        this.save(cur);
        this.addComment(cur.id, "system", "system", `◌ 测试没发现缺陷，但有 ${res.unverified?.length ?? 0} 条没验完：${res.note}\n不退回开发，重新验收这几条（第 ${cur.testRetries} 次补验）`, task.id);
        this.emit("issue");
        return this.awaitTest(task, issueId, again, prMsg, key, signal);
      }
      cur.testRetries = 0;
      // 同一条标准被打回几次了（只数真发现缺陷的，没跑起来的不算）
      const failedTitles = (this.qa!.run?.(t.qaRun!)?.cases ?? []).filter((c) => c.status === "failed" && !/没有汇报这条用例|测试运行(失败|已取消)/.test(c.note ?? "")).map((c) => c.title);
      cur.criterionFails ??= {};
      for (const ti of failedTitles) cur.criterionFails[ti] = (cur.criterionFails[ti] ?? 0) + 1;
      const worst = failedTitles.map((ti) => [ti, cur.criterionFails![ti]] as const).sort((a, b) => b[1] - a[1])[0];
      this.save(cur);
      // 同一条第 3 次打回：开发在逐个补洞、或者这条在现有设计下做不到——交给架构师复核（不算一次返工、不开新一轮）
      let design: { pick: string; text: string } | null = null;
      if (worst && worst[1] >= 3) design = await this.runtime.waiting(task.id, () => this.designReview(this.getIssue(issueId)!, worst[0], t.qaRun!, worst[1]).catch(() => null));
      if (design) {
        const c3 = this.getIssue(issueId)!;
        const tr = c3.phases.findLast((r) => r.phase === "test" && r.qaRun === t.qaRun);
        if (tr) tr.note = `${tr.note}；同一条第 ${worst![1]} 次打回，架构师复核：${design.pick}`;
        this.enterPhase(c3, "do");
        this.save(c3);
        this.emit("phase", { key, result: "fail", phase: "test" });
        return [
          `「${worst![0]}」已经被测试用不同的反例打回 ${worst![1]} 次。架构师做了设计复核，结论是「${design.pick}」：`,
          design.text,
          design.pick === "改法" ? "按架构师给的改法从设计上改，不要再只修这一次的复现。写一个覆盖这一类输入的测试（参数化 / 性质测试：枚举各种组合，断言不变量始终成立），在本地跑过再汇报。"
            : "验收标准已按复核结论更新（见工作项描述），按新的标准完成并在本地确认后再汇报。",
          `本次验收记录：\n${(this.qa!.failureReport?.(t.qaRun!, this.shotDir) ?? res.note).slice(0, 5000)}`,
          `做完后调用 report_phase(phase="do")。`,
        ].join("\n\n");
      }
      const fixes = cur.phases.filter((r) => r.cycle === cur.cycle && r.phase === "test" && r.result === "fail").length;
      // 直通的单连着两次检查没过：当初判定它简单多半是判错了，转回完整流程重新理解需求
      if (cur.express && fixes >= 2) {
        return `${this.escalate(cur, `合并前检查连续 ${fixes} 次没通过`, task.id)}\n\n最近一次的失败记录：\n${(this.qa!.failureReport?.(t.qaRun!, this.shotDir) ?? res.note).slice(0, 5000)}`;
      }
      if (fixes < MAX_FIXES) {
        const report = this.qa!.failureReport?.(t.qaRun!, this.shotDir) ?? res.note;
        const earlier = this.testFailures(cur).filter((x) => x.run !== t.qaRun);
        const patching = worst && worst[1] >= 2 ? [
          `\n## 注意：「${worst[0]}」已经第 ${worst[1]} 次被打回，每次的反例都不一样`,
          "这说明你在逐个补洞：修好一个复现，测试换个组合又能打回来。这次先停下来：",
          "1. 写清这条标准成立依赖的不变量（例如「无论怎么分组、筛选、有没有缺价，两表合计相等，差额只在未归属行」）；",
          "2. 从设计 / 数据结构上保证它，而不是对这次的输入打补丁；",
          "3. 写一个覆盖这一类输入的测试：参数化或性质测试，枚举各种组合（空、混合、缺价、跨维度、边界时间……），断言不变量始终成立；",
          "4. 如果你判断这条在现有设计下做不到（比如缺价混在同一个桶里时两种聚合在数学上就对不上），用 comment_issue 写明理由和建议的标准写法，再照常汇报——下次再被打回会交给架构师裁定。",
        ].join("\n") : "";
        // 活动里只留结论（完整报告、复现步骤和截图在「验收」板块的这次验收里，不往这边抄一遍）
        this.addComment(cur.id, "system", "system", `✕ 测试未通过，回到「执行」修复（本轮第 ${fixes} 次返工）：${res.note}\n完整记录与截图见「验收」板块的 ${t.qaRun}`, task.id);
        this.enterPhase(cur, "do");
        this.save(cur);
        this.emit("phase", { key, result: "fail", phase: "test" });
        return [
          `测试未通过（本轮第 ${fixes} 次返工）。下面是这次验收的完整记录，先对照每条失败用例的复现步骤和报错找到原因，再改。截图是本地文件，可以直接打开看。`,
          report,
          earlier.length ? `\n## 之前几次也没通过（说明之前的修复没有解决这些，不要重复同样的改法）\n${earlier.map((x) => x.report).join("\n\n").slice(0, 8000)}` : "",
          patching,
          `\n修好后在本地把失败用例对应的场景自己跑一遍确认，再调用 report_phase(phase="do")。`,
        ].filter(Boolean).join("\n\n");
      }
      return this.newRound(cur, task, `测试连续 ${fixes} 次未通过`);
  }

  /** report_phase 的处理：校验顺序、门禁、测试、轮次 */
  private async reportPhase(task: Task, input: { phase: Phase; result: "pass" | "fail"; note: string }, signal: AbortSignal): Promise<string> {
    const i = this.getIssue(task.issueId!);
    if (!i) throw new WorkError("工作项不存在");
    let rec = i.phases.findLast((r) => r.result === "active");
    // 阶段记录丢了（运行在两个阶段的交界处被打断：测试已过、评审还没建起来）：智能体汇报的正好是
    // 本轮上一个已完成阶段的下一步，就补上这条记录再登记。拒绝的话结论丢失、单子会被当成没走完、平白多开一轮。
    // 测试阶段由 Hub 跑，不能这样补
    if (!rec && i.status === "in_progress" && input.phase !== "test") {
      const last = i.phases.findLast((r) => r.cycle === i.cycle && r.result === "pass");
      const next = last ? PHASES[PHASES.indexOf(last.phase) + 1] : "understand";
      if (next === input.phase || i.resumeFrom === input.phase) {
        this.enterPhase(i, input.phase);
        i.resumeFrom = null;
        this.save(i);
        this.addComment(i.id, "system", "system", `⟳ 「${PHASE_LABEL[input.phase]}」阶段的记录在运行被打断时丢了，按这次汇报补上`, task.id);
        rec = i.phases.at(-1)!;
      }
    }
    if (!rec || !i.phase) throw new WorkError("当前没有进行中的阶段");
    // 上次运行在等验收时结束、验收还在跑或刚跑完：这次汇报执行完成，接上那次验收的结果，不重新排队
    if (input.phase === "do" && rec.phase === "do" && i.pendingQa && (this.qa?.run?.(i.pendingQa)?.status ?? "cancelled") !== "cancelled") {
      const qaRun = i.pendingQa;
      i.pendingQa = null;
      i.retest = false;
      rec.result = "pass"; rec.endedAt = now(); rec.note = input.note;
      this.enterPhase(i, "test");
      i.phases.at(-1)!.qaRun = qaRun;
      this.save(i);
      this.addComment(i.id, "system", "system", `⟳ 接上运行中断前的验收 ${qaRun}，不重新排队`, task.id);
      return this.awaitTest(task, i.id, qaRun, "", this.key(i), signal);
    }
    // Hub 重启时智能体正挂在 report_phase(do) 上等测试：桥重连后会重发这次汇报，接着等原来那次测试，不重新排
    if (input.phase === "do" && rec.phase === "test") {
      if (rec.qaRun && (this.qa?.run?.(rec.qaRun)?.status ?? "cancelled") !== "cancelled") return this.awaitTest(task, i.id, rec.qaRun, "", this.key(i), signal);
      // 还没排上验收就被打断了（重启时正在跑验收前的本地验证）：没有可以接着等的验收。
      // 不能拒绝这次汇报——测试阶段是 Hub 的事，智能体完成不了，会一直卡在「测试中」、测试板块里却没有它。
      // 作废这次测试，按刚交付重新走一遍（本地验证 → 排验收）
      rec.result = "cancelled";
      rec.endedAt = now();
      rec.note = "验收前被中断（服务重启等），重新开始测试";
      this.enterPhase(i, "do");
      this.save(i);
      return this.reportPhase(task, input, signal);
    }
    if (input.phase !== rec.phase && rec.phase === "test") throw new WorkError(`测试由 Hub 执行，你不需要也不能汇报它。验收结果会作为你上一次 report_phase(phase="do") 的返回值给你；如果那次调用已经超时或被取消，再调用一次 report_phase(phase="do")（单独调用、超时设 1 小时），Hub 会接上正在进行的验收。不要自己测，也不要汇报评审`);
    if (input.phase !== rec.phase) throw new WorkError(`当前阶段是「${PHASE_LABEL[rec.phase]}」，请先完成它再汇报（phase="${rec.phase}"）`);
    if (input.result === "fail" && rec.phase !== "review") throw new WorkError("只有评审阶段可以报告不通过；其他阶段请完成后再汇报");
    const key = this.key(i);

    // 需求门禁
    if (rec.phase === "understand" && i.cycle === 1 && !i.reqConfirmed && !i.labels.includes("hotfix")) {
      const q = assessRequirement(i);
      if (q.score < 60) {
        rec.result = "blocked";
        rec.note = `需求评分 ${q.score}，缺少：${q.dims.filter((d) => !d.ok).map((d) => d.name).join("、")}`;
        i.blocked = q.questions;
        this.save(i);
        this.addComment(i.id, task.agent, "agent", `⏸ 需求还不够具体（${q.score} 分），先确认几个问题：\n${q.questions.map((x, n) => `${n + 1}. ${x}`).join("\n")}`, task.id);
        this.emit("issue");
        // 先交给项目负责人：它能定的直接定，拿不准的才问人
        void this.leadConfirm(i.id, q.questions, task.agent);
        const answer = await this.runtime.waiting(task.id, () => new Promise<string>((resolve, reject) => {
          this.confirmWaiters.set(i.id, resolve);
          signal.addEventListener("abort", () => { this.confirmWaiters.delete(i.id); reject(new Error("已取消")); }, { once: true });
        }));
        return `需求已由人确认，补充信息：\n${answer}\n\n已进入「计划」阶段。${PHASE_HINT.plan}`;
      }
    }
    // 需求里没写验收标准：把智能体在需求理解阶段列出的标准写回描述，后面的测试 / 页面验收按它逐条验，
    // 不然 tester 只能拿三条通用标准去验，等于没对着需求验
    if (rec.phase === "understand" && assessRequirement(i).aiCriteria) {
      const picked = pickCriteria(input.note);
      if (picked.length >= 2) {
        i.description = `${i.description.trim()}\n\n## 验收标准\n（需求里没有写明，由 ${task.agent} 在需求理解阶段整理，可直接修改）\n${picked.map((c) => `- ${c}`).join("\n")}`.trim();
        this.addComment(i.id, "system", "system", `需求里没有验收标准，已把 ${task.agent} 整理的 ${picked.length} 条写入描述，测试与验收按这些逐条进行（可在描述里修改）`);
      }
    }
    rec.result = input.result;
    rec.endedAt = now();
    rec.note = input.note.slice(0, 500);

    if (rec.phase === "do" && i.ciFixSha) {
      // 交回修 CI 后汇报完成：代码必须比失败的那个提交新，否则就是没修
      const p = this.proj(i.projectId);
      const head = p ? await this.workspace.head(p, this.hubKey(i)) : null;
      // 那次失败已经不算数时不拦：项目改成了本地验证、或那次其实是 GitHub 没启动 job（账户原因）。
      // 退回过 2 次还是同一个提交，也放行：交付后门禁会重新验证，真失败照样交回修复（有次数上限），不在这里来回打转
      const stale = !!p && ((deliveryOf(p).ci === "local" && !!deliveryOf(p).testCmd && i.pr?.ci?.source !== "local") || !!i.pr?.ci?.infra);
      if (head && head === i.ciFixSha && !stale && (i.ciFixRejects ?? 0) < 2) {
        i.ciFixRejects = (i.ciFixRejects ?? 0) + 1;
        rec.result = "active";
        rec.endedAt = null;
        this.save(i);
        this.addComment(i.id, "system", "system", `⚠ ${task.agent} 汇报执行完成，但代码还停在 CI 失败的提交 ${head.slice(0, 7)}，没有新的修复。已退回，要求先修复 CI`, task.id);
        return `CI 失败的提交是 ${head.slice(0, 7)}，你的工作目录还停在这个提交上，没有任何修复。CI 的失败是真实的（日志见工作项里负责人的留言），不是重启或环境问题。请复现并修复，提交后再调用 report_phase(phase="do")。确实无法修复时，用 comment_issue 写明原因，等人处理。`;
      }
      if (head && head === i.ciFixSha) this.addComment(i.id, "system", "system", stale ? `代码还停在 ${head.slice(0, 7)}，但那次 CI 失败已经不算数（${i.pr?.ci?.infra ? "GitHub 没有启动 job" : "项目改为本地验证"}），交付时重新验证` : `代码还停在 ${head.slice(0, 7)}，已经退回过 ${i.ciFixRejects} 次，交付时重新验证一次再判断`, task.id);
      i.ciFixSha = null;
      i.ciFixRejects = 0;
    }
    if (rec.phase === "do") {
      // 有代码改动：提交并创建 / 更新 PR
      const out = await this.afterDo(i, task).catch((e) => {
        this.addComment(i.id, "system", "system", `⚠ 提交代码失败：${(e as Error).message}（交付时会再试一次）`);
        return `（提交代码失败：${(e as Error).message}；交付时 Hub 会再试一次，你照常往下推进即可）`;
      });
      if (out && typeof out === "object") {
        // 和主干冲突：留在「执行」阶段，让智能体合并主干、解决冲突后再汇报
        rec.result = "active";
        rec.endedAt = null;
        rec.note = `与主干冲突：${out.conflict.join("、")}`;
        this.save(i);
        this.addComment(i.id, "system", "system", `⚠ 提交前合并最新主干时有冲突（${out.conflict.join("、")}），已退回执行阶段，由 ${task.agent} 解决`, task.id);
        this.learn(i, "与主干冲突", `提交前合并最新主干时这些文件冲突（期间其他工作项合进了主干）：\n${out.conflict.map((f) => `- ${f}`).join("\n")}`);
        this.emit("issue");
        const base = baseOf(this.proj(i.projectId));
        return `你的改动已提交到本地分支，但主干（origin/${base}）在你开发期间有了新提交，合并时这些文件冲突：\n${out.conflict.map((f) => `- ${f}`).join("\n")}\n\n请在当前工作目录执行 \`git fetch origin ${base} && git merge origin/${base}\`，逐个解决冲突（保留双方都需要的改动），提交合并结果，确认测试仍然通过后，再调用 report_phase(phase="do") 重新汇报。不要用 rebase 或强推改写主干历史。`;
      }
      const prMsg = out;
      this.enterPhase(i, "test");
      i.retest = false;
      this.save(i);
      this.emit("issue");
      if (!this.qa) { const t = i.phases.at(-1)!; t.result = "pass"; t.endedAt = now(); t.note = "未配置测试队列，跳过"; this.enterPhase(i, "review"); this.save(i); return `${prMsg ?? ""}测试队列未启用，直接进入「评审」。${PHASE_HINT.review}`; }
      const t = i.phases.at(-1)!;
      // 先跑不花钱的本地验证：过不了就不必让 tester 用模型从头验一遍，直接带着输出退回执行
      const pre = await this.runtime.waiting(task.id, () => this.precheck(i));
      if (pre && !pre.ok) {
        const cur = this.getIssue(i.id)!;
        const trec = cur.phases.findLast((r) => r.phase === "test" && r.result === "active")!;
        trec.result = "fail"; trec.endedAt = now(); trec.note = "验收前的本地验证未通过";
        if (cur.pr) cur.pr.checks = "failing";
        const fixes = cur.phases.filter((r) => r.cycle === cur.cycle && r.phase === "test" && r.result === "fail").length;
        if (fixes >= MAX_FIXES) return this.newRound(cur, task, `测试连续 ${fixes} 次未通过（最后一次是本地验证）`);
        this.enterPhase(cur, "do");
        this.save(cur);
        this.emit("phase", { key, result: "fail", phase: "test" });
        return [
          `${prMsg ?? ""}验收前的本地验证没有通过（本轮第 ${fixes} 次返工），还没有启动验收。下面是命令 \`${pre.cmd}\` 的输出（截取失败部分）：`,
          "```\n" + pre.log + "\n```",
          `先在工作目录里自己跑一遍这条命令，确认全部通过后再调用 report_phase(phase="do")。`,
        ].join("\n\n");
      }
      // 本地交付：测试环境就是本机开发服务，合并前它跑的还是旧代码，所以合并前只做代码层验收，页面验收放到合并之后
      const localDelivery = deliveryOf(this.proj(i.projectId)!).mode === "local";
      t.qaRun = this.qa.enqueue(this.view(i), i.labels.includes("hotfix") ? "hotfix" : "lifecycle", { ...(localDelivery ? { web: false, stage: "check" as const } : {}), others: this.openSiblings(i) });
      this.save(i);
      this.emit("issue");
      return this.awaitTest(task, i.id, t.qaRun!, prMsg ?? "", key, signal);
    }
    if (rec.phase === "review") {
      if (input.result === "fail") {
        this.learn(i, "评审未通过", input.note);
        return this.newRound(i, task, `评审未通过：${input.note}`);
      }
      i.phase = null;
      i.lifecycleDone = true;
      this.save(i);
      this.emit("issue");
      return "生命周期完成。请输出最终交付内容（结论先行，说明做了什么、如何验证），它会作为评论写回工作项。然后结束。";
    }
    const next = PHASES[PHASES.indexOf(rec.phase) + 1];
    this.enterPhase(i, next);
    this.save(i);
    this.emit("issue");
    return `已记录「${PHASE_LABEL[rec.phase]}」。进入「${PHASE_LABEL[next]}」阶段。${PHASE_HINT[next]}`;
  }
  private newRound(i: Issue, task: Task, why: string): string {
    if (i.cycle >= MAX_CYCLES + (i.extraCycles ?? 0)) {
      i.phase = null;
      this.save(i);
      this.runtime.fail(task.id, `已进行 ${MAX_CYCLES} 轮仍未通过（${why}）`);
      return "已达到最大轮次，本次运行结束。";
    }
    this.addComment(i.id, "system", "system", `✕ ${why}。重新理解需求，开始第 ${i.cycle + 1} 轮`, task.id);
    i.cycle += 1;
    this.enterPhase(i, "understand");
    this.save(i);
    this.emit("phase", { key: this.key(i), result: "fail", phase: "review" });
    return `${why}\n开始第 ${i.cycle} 轮：请重新理解需求（结合上面的原因），然后依次推进，先调用 report_phase(phase="understand")。`;
  }

  /** 执行阶段结束：CLI 底座在工作目录里有改动时提交并创建 PR；演示模式下模拟 PR */
  private async afterDo(i: Issue, task: Task): Promise<string | null | { conflict: string[] }> {
    const p = this.proj(i.projectId)!;
    const agent = this.store.getAgent(task.agent);
    if (this.workspace.enabledFor(p, agent)) {
      const res = await this.workspace.commitAndPush(p, this.hubKey(i), `${this.key(i)}: ${i.title}`);
      if (!res) return null;
      if ("conflict" in res && res.conflict) return { conflict: res.conflict };
      const dv = deliveryOf(p);
      const gen = res.generated.lines ? `（其中 ${res.generated.files} 个锁文件 / 生成文件共 ${res.generated.lines} 行，不计入改动行数）` : "";
      if (dv.mode !== "pr") {
        // 不开 PR：本地合并或只推分支。用 number=0 的占位记录，后续测试、评审、合并照常走
        i.pr = { number: 0, branch: res.branch, state: "open", checks: "pending", tests: null, additions: res.additions, deletions: res.deletions, files: res.files, generated: res.generated, testLines: res.tests, local: dv.mode };
        this.save(i);
        this.addComment(i.id, "system", "system", dv.mode === "local"
          ? `✓ 已提交到本地分支 ${res.branch}，+${res.additions} −${res.deletions}，${res.files} 个文件${gen}。评审通过后合并进 ${dv.localPath} 的 ${baseOf(p)}，不推远端`
          : `↗ 已推送分支 ${res.branch}（未开 PR），+${res.additions} −${res.deletions}，${res.files} 个文件${gen}`);
        return dv.mode === "local" ? `改动已提交到本地分支 ${res.branch}。` : `已推送分支 ${res.branch}。`;
      }
      const pr = i.pr?.state === "open" && !i.pr.local ? i.pr : await this.github.createPR(p.repo!.fullName, { title: `${this.key(i)}: ${i.title}`, head: res.branch, base: baseOf(p), body: `${i.description}\n\n${i.github ? `Refs #${i.github.number}（由 Agent Hub 在最终验收后关闭，不随 PR 合并自动关闭）` : ""}` }).then((r) => ({ number: r.number, adopted: r.adopted, branch: res.branch, state: "open" as const, checks: "pending" as const, tests: null, additions: res.additions, deletions: res.deletions, files: res.files }));
      const { adopted, ...prRec } = pr as typeof pr & { adopted?: boolean };
      i.pr = { ...prRec, additions: res.additions, deletions: res.deletions, files: res.files, generated: res.generated, testLines: res.tests };
      this.save(i);
      this.addComment(i.id, "system", "system", `↗ ${adopted ? `分支上已经有打开的 PR #${i.pr.number}，已接管并推送最新代码` : `已提交 PR #${i.pr.number}`}（${res.branch} → ${baseOf(p)}），+${res.additions} −${res.deletions}，${res.files} 个文件${gen}${res.tests.lines ? `，其中测试 ${res.tests.lines} 行` : ""}`);
      return `已提交 PR #${i.pr.number}。`;
    }
    if (this.simulate && p.repo && (["developer", "frontend-dev", "backend-dev", "devops"].includes(task.agent) || i.labels.includes("bug")) && !i.pr) {
      const add = 20 + Math.floor(Math.random() * 180);
      p.simGhNext = (p.simGhNext ?? 100) + 1;
      this.saveProj(p);
      i.pr = { number: p.simGhNext, branch: `agent/${this.hubKey(i).toLowerCase()}`, state: "open", checks: "pending", tests: null, additions: add, deletions: Math.floor(add / 5), files: 1 + Math.floor(Math.random() * 6), simulated: true };
      this.save(i);
      this.addComment(i.id, "system", "system", `↗ 已提交 PR #${i.pr.number}（${i.pr.branch}），+${i.pr.additions} −${i.pr.deletions}，${i.pr.files} 个文件`);
      return `已提交 PR #${i.pr.number}。`;
    }
    return null;
  }

  private async onRunFinished(task: Task) {
    const i = this.getIssue(task.issueId!);
    if (!i) return;
    this.nudges.delete(task.id);
    this.confirmWaiters.delete(i.id);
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
      const act = i.phases.findLast((r) => r.result === "active" || r.result === "blocked");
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
      const act = i.phases.findLast((r) => r.result === "active" || r.result === "blocked");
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
      i.blocked = null;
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

  /** 交付后：项目负责人审核、护栏检查、按合并策略处理 PR、通知 */
  private afterDeliver(i: Issue) { return this.op(i.id, "deliver", () => this.afterDeliverInner(i)); }
  private async afterDeliverInner(i: Issue) {
    // 兜底：执行阶段那次提交可能因为 git 锁等原因失败（错误只回给了智能体），
    // 导致工作目录里有提交却没登记为交付物 —— 不会合并、依赖它的单也永远等不到。这里再登记一次
    if (!i.pr) {
      const out = await this.afterDo(i, { agent: i.assignee ?? "" } as Task).catch((e) => {
        this.addComment(i.id, "system", "system", `⚠ 登记交付代码失败：${(e as Error).message}`);
        return null;
      });
      if (out && typeof out === "object") this.addComment(i.id, "system", "system", `⚠ 交付代码与本地开发分支冲突：${out.conflict.join("、")}，需要处理后才能合并`);
      i = this.getIssue(i.id) ?? i;
    }
    // 再登记也没拿到 PR：退回执行阶段，让智能体检查 git 状态后重新提交（只兜一次）
    if (await this.missingPr(i)) return;
    const key = this.key(i);
    const lead = this.leadOf(i);
    const hot = i.labels.includes("hotfix");
    const lines: string[] = [];
    if (i.pr && i.pr.checks !== "failing") i.pr.checks = "passing";
    // 以 GitHub 上真实的 CI 为准：还在跑就等一会儿（最多 15 分钟），结果写进 PR，护栏据此判断
    if (i.pr && !i.pr.simulated && i.pr.state === "open") {
      i.pr.ci = await this.waitCi(i);
      this.save(i);
    }
    if (!lead && !hot && !i.mergeApproved) {
      this.save(i);
      this.notify.push("review", `${key} 等你最终验收`, i.title, key);
      this.emit("issue");
      return;
    }
    const L = lead ?? defaultLead("on_demand");
    const p = this.proj(i.projectId)!;
    const lastQa = this.qa?.runsFor(this.hubKey(i)).find((r) => r.status === "passed");
    if (L.duties.testing && lastQa) lines.push(`🧪 测试：验收 ${lastQa.cases.length}/${lastQa.cases.length} 通过（见验收板块）。`);
    const ci = i.pr?.ci;
    if (ci?.state === "passing") lines.push("✅ CI：全部通过。");
    else if (ci?.state === "unknown") lines.push(`⚠ CI：无法读取（${ci.error}），请自行到 GitHub 确认。`);
    // PR 已经与主干冲突：先解决冲突，再评审 / 合并（否则评审完合并也会失败，评审白做）
    const conflicted = !!i.pr?.ci?.conflict || (!!i.pr && i.pr.state === "open" && !i.pr.simulated && !i.pr.local && !!p.repo && this.github.available()
      && await this.github.pr(p.repo.fullName, i.pr.number).then((r) => r.mergeable === false, () => false));
    if (i.pr && conflicted && await this.fixMergeConflict(i, L.agent)) {
      lines.push(`PR #${i.pr.number} 与主干冲突${i.pr.ci?.conflict ? "，GitHub 不会在冲突的 PR 上运行 CI" : ""}，已安排 ${i.assignee} 合并主干、解决冲突后重新提交（第 ${i.mergeFixes} 次）。`);
      this.addComment(i.id, L.agent, "lead", lines.join("\n"));
      this.save(i);
      this.emit("lead");
      return;
    }
    let gv = i.pr ? await this.guardCheck(i) : null;
    if (i.pr) i.pr.reviewed = true;
    // 人已批准过合并、这次只是解决了冲突：改动大小 / 受保护路径人已看过，不再拦；测试或 CI 失败仍然拦
    const approved = i.mergeApproved && gv && !/测试未通过|CI /.test(gv) ? i.mergeApproved : null;
    if (approved) gv = null;
    // 本地交付：合进的是本地开发分支，合并后还有页面验收和人工提测，出问题撤掉一个合并提交即可。
    // 护栏的发现（改动大、涉及迁移 / 鉴权等路径）只做提醒，不拦合并；测试没过仍然拦
    if (gv && i.pr?.local === "local" && !/测试未通过|CI /.test(gv)) {
      lines.push(`⚠ 提醒：${gv}。本地交付不拦合并，合并后会做页面验收，提测时请留意这一点。`);
      gv = null;
    }
    // 资深评审代替人：只因改动大 / 涉及允许的受保护路径被拦时，交给资深评审看整个 PR
    const R = this.settings.guard().reviewer;
    if (gv && R?.agent && i.pr && !/测试未通过|CI /.test(gv)) {
      const waive = { size: R.size, paths: R.paths };
      const rest = await this.guardCheck(i, waive);
      // 还有资深评审不能代替的原因：提示里把要人确认的那条放前面
      if (rest && rest !== gv) gv = `${rest}（另：${gv}）`;
      if (!rest) {
        const verdict = await this.seniorReview(i, gv);
        if (verdict === "pass") { lines.push(`🔍 ${gv}：已由 ${R.agent} 对整个 PR 做资深评审，结论通过，代替人工放行。`); gv = null; }
        else if (verdict === "returned") { this.save(i); this.emit("lead"); return; }
      }
    }
    // CI 没过多半是代码问题：交回开发智能体看日志修复（最多 2 次），而不是停在人这里
    if (i.pr?.ci?.state === "failing" && await this.fixCiFailure(i, L.agent)) {
      lines.push(`❌ CI 未通过（${i.pr.ci.failed.join("、")}），已交回 ${i.assignee} 查看日志并修复（第 ${i.ciFixes} 次），修好后重新走测试和评审。`);
      this.addComment(i.id, L.agent, "lead", lines.join("\n"));
      this.save(i);
      this.emit("lead");
      return;
    }
    if (gv) {
      i.pr!.guard = gv;
      lines.push(`🛡 安全护栏：${gv}。未自动合并，需要你确认后合并${i.pr!.local ? `（${i.pr!.local === "local" ? "合并到本地开发分支" : `分支 ${i.pr!.branch}`}）` : ` PR #${i.pr!.number}`}。`);
      this.leadLog(p, `${key} 被安全护栏拦截（${gv}），等待你确认合并`);
      this.notify.push("guard", `${key} 被安全护栏拦截`, `${i.title}：${gv}。需要你确认后合并${i.pr!.local ? `（${i.pr!.local === "local" ? "合并到本地开发分支" : `分支 ${i.pr!.branch}`}）` : ` PR #${i.pr!.number}`}。`, key);
    } else if ((L.mergePolicy === "auto" || hot || approved) && i.pr && i.pr.state === "open") {
      if (approved) lines.push(`${approved.by}已于 ${approved.at.slice(0, 16).replace("T", " ")} 批准合并，这次只是解决了与主干的冲突，测试与 CI 通过后直接合并。`);
      try {
        await this.merge(i, L.agent);
        if (hot) {
          lines.push(`AI 验收通过，已合并 PR #${i.pr.number} 并上线。你可以事后查看，如有问题可回滚。`);
          i.status = "done";
          await this.syncStatusRemote(i);
          this.recycle(i, "Hotfix 已合并上线");
          this.leadLog(p, `⚡ Hotfix ${key}：AI 验收通过，已合并 PR #${i.pr.number} 并完成`);
          this.notify.push("hotfix", `⚡ ${key} 已上线`, `${i.title}：测试通过，AI 验收后已合并 PR #${i.pr.number}。`, key);
        } else {
          if (L.acceptance === "lead") {
            lines.push(`审核通过，已合并 PR #${i.pr.number}。`);
            setImmediate(() => void this.leadAccept(i, "合并后自动验收").catch(() => {}));
          } else {
            lines.push(`审核通过，已合并 PR #${i.pr.number}。等待你最终验收。`);
            this.leadLog(p, `审核 ${key} 通过，已合并 PR #${i.pr.number}，等待你最终验收`);
            this.notify.push("review", `${key} 等你最终验收`, `${i.title}：测试与 AI 审核已通过，PR #${i.pr.number} 已合并。`, key);
          }
        }
      } catch (e) {
        if (e instanceof CiAfterSync && await this.fixCiFailure(i, L.agent)) lines.push(`${e.message}：和期间合入主干的改动合在一起出了问题，已交回 ${i.assignee} 查看日志并修复（第 ${i.ciFixes} 次）。`);
        else if (isMergeConflict(e) && await this.fixMergeConflict(i, L.agent)) lines.push(`合并 PR #${i.pr.number} 时与主干冲突（评审期间主干有新提交），已安排 ${i.assignee} 合并主干、解决冲突后重新走测试和评审。`);
        else {
          lines.push(`合并 PR #${i.pr.number} 失败：${(e as Error).message}。请手动处理。`);
          this.notify.push("review", `${key} 合并失败，需要你处理`, (e as Error).message, key);
        }
      }
    } else {
      const noPr = !i.pr && !this.simulate && !!this.proj(i.projectId)?.repo && !!i.assignee && this.workspace.enabledFor(this.proj(i.projectId)!, this.store.getAgent(i.assignee));
      lines.push(`审核：交付符合验收标准。${i.pr?.state === "open" ? `等待你验收并合并 PR #${i.pr.number}。` : noPr ? "但代码一直没能提交成 PR（重新提交也失败了，见上方报错），需要你检查分支后处理。" : "等待你最终验收。"}`);
      this.leadLog(p, `审核 ${key}：通过，等待你验收`);
      this.notify.push("review", `${key} 等你最终验收`, `${i.title}：测试与 AI 审核已通过。`, key);
    }
    this.addComment(i.id, L.agent, "lead", lines.join("\n"));
    this.save(i);
    this.emit("lead");
  }

  /**
   * 兜底：项目关联了仓库、开发智能体在工作目录里干活，生命周期却走完了还没有 PR（比如提交失败被吞掉）。
   * 退回「执行」阶段续跑一次，重新提交并创建 PR，再走测试和评审。只自动处理 1 次，再缺就交给人。返回是否已安排。
   */
  private async missingPr(i: Issue): Promise<boolean> {
    if (i.pr || this.simulate || !i.assignee || (i.missingPrFixes ?? 0) >= 1) return false;
    const p = this.proj(i.projectId);
    if (!p?.repo || !this.workspace.enabledFor(p, this.store.getAgent(i.assignee))) return false;
    i.missingPrFixes = (i.missingPrFixes ?? 0) + 1;
    i.status = "todo";
    i.lifecycleDone = false;
    i.resumeFrom = "do";
    this.save(i);
    this.addComment(i.id, "system", "system", `⚠ 生命周期已走完，但代码还没有提交成 PR（可能是之前提交失败了）。退回「执行」阶段，由 ${i.assignee} 检查工作目录的 git 状态后重新提交，提交成功后会重新测试和评审。`);
    await this.syncStatusRemote(i).catch(() => []);
    this.emit("issue");
    void this.startRun(this.getIssue(i.id)!, "system");
    return true;
  }

  /**
   * PR 与主干冲突：交回开发智能体，新一轮执行时提交前会先合并主干，冲突由它解决。
   * 最多自动处理 2 次，再冲突就交给人。返回是否已安排。
   */
  private async fixMergeConflict(i: Issue, by: string): Promise<boolean> {
    // 上限只约束自动合并（防止负责人自动合并陷入循环）；人点了合并就是明确要合，总是交回开发去解决
    if (!i.assignee || (by !== ME && (i.mergeFixes ?? 0) >= 2)) return false;
    i.mergeFixes = (i.mergeFixes ?? 0) + 1;
    i.status = "todo";
    i.lifecycleDone = false;
    i.resumeFrom = "do"; // 只需合并主干、解决冲突后重新提交，不必重新理解需求
    if (by === ME) i.mergeApproved = { by, at: now() };
    if (i.pr) i.pr.guard = null; // 旧的护栏结论作废，重新交付时重新判断
    this.save(i);
    const base = baseOf(this.proj(i.projectId));
    this.addComment(i.id, by, "lead", `PR #${i.pr?.number} 与主干冲突，无法合并。请先 git merge origin/${base} 并解决冲突（保留双方需要的改动），确认测试通过后照常提交；其余工作已完成，不必重做。`);
    await this.syncStatusRemote(i).catch(() => []);
    this.emit("issue");
    void this.startRun(this.getIssue(i.id)!, by);
    return true;
  }

  /** 正在等 CI 结果的工作项（交付后由 Hub 自动处理，不需要人操作） */
  private waitingCi = new Set<number>();
  /** 正在做资深评审的工作项（不需要人处理） */
  private seniorRunning = new Set<number>();
  /** 等 PR 最新提交的 CI 跑完（最多 timeoutMs），返回最终 / 最新的结果；查不到时返回 null（不阻塞流程） */
  private waitCi(i: Issue, timeoutMs = 15 * 60_000, everyMs = 30_000): Promise<CiStatus | null> { return this.op(i.id, "ci", () => this.waitCiInner(i, timeoutMs, everyMs)); }
  private async waitCiInner(i: Issue, timeoutMs: number, everyMs: number): Promise<CiStatus | null> {
    const p = this.proj(i.projectId);
    const dv = p ? deliveryOf(p) : null;
    const cmd = dv?.testCmd?.trim();
    if (i.pr && cmd && dv?.ci === "local") return this.localCi(i, "按项目设置只做本地验证");
    const r = await this.waitGithubCi(i, timeoutMs, everyMs);
    if (r?.infra && cmd) return this.localCi(i, `GitHub CI 没能启动（${r.infra.slice(0, 90)}），改为本地验证`);
    return r;
  }
  /**
   * 验收前的本地验证：在工作项的 worktree 里跑项目的验证命令。
   * 返回 null 表示不适用（没配命令、关掉了、没有工作目录）；结果记在工作项上，合并门禁在同一提交上不再重跑。
   */
  private async precheck(i: Issue): Promise<{ ok: boolean; cmd: string; log: string } | null> {
    const p = this.proj(i.projectId);
    const dv = p ? deliveryOf(p) : null;
    const cmd = dv?.testCmd?.trim();
    if (!p?.repo || !cmd || dv?.precheck === false || this.simulate) return null;
    const dir = this.workspace.dir(p, this.hubKey(i));
    if (!existsSync(dir)) return null;
    const key = this.key(i);
    const head = await this.workspace.runIn(dir, "git rev-parse HEAD", 30_000);
    const sha = head.ok ? head.output.trim() : "";
    this.addComment(i.id, "system", "system", `🧪 验收前先跑本地验证：\`${cmd}\``);
    this.emit("issue");
    const t0 = Date.now();
    const r = await this.workspace.runIn(dir, cmd, 30 * 60_000, { HUB_ISSUE_KEY: this.hubKey(i), HUB_ISSUE_SLUG: this.hubKey(i).toLowerCase().replace(/[^a-z0-9]+/g, "_"), CI: "true" });
    const secs = Math.round((Date.now() - t0) / 1000);
    const log = r.ok ? "" : failureExcerpt(r.output).slice(-6000);
    const cur = this.getIssue(i.id)!;
    cur.precheck = { sha, ok: r.ok, at: now() };
    this.save(cur);
    // 调用方手里的工作项对象随后还会被保存：一起记上，免得旧对象把结果覆盖掉（合并门禁就沿用不了）
    i.precheck = cur.precheck;
    this.addComment(i.id, "system", "system", r.ok ? `✅ 本地验证通过（${secs} 秒，提交 ${sha.slice(0, 7)}），开始验收` : `❌ 本地验证未通过（${secs} 秒，提交 ${sha.slice(0, 7)}），不启动验收，退回执行：\n\`\`\`\n${log.slice(-2500)}\n\`\`\``);
    return { ok: r.ok, cmd, log };
  }
  /** 本地验证：在工作项的 worktree 里（先同步远端分支的最新提交）执行项目的验证命令，结果当作 CI 结果 */
  private async localCi(i: Issue, why: string): Promise<CiStatus> {
    const p = this.proj(i.projectId)!;
    const cmd = deliveryOf(p).testCmd!.trim();
    const dir = p.repo ? this.workspace.dir(p, this.hubKey(i)) : "";
    const fail = (error: string): CiStatus => ({ state: "unknown", sha: "", failed: [], pending: [], checkedAt: now(), error, source: "local" });
    if (!dir || !existsSync(dir)) return this.setCi(i, fail("本地验证找不到这个工作项的工作目录"));
    this.waitingCi.add(i.id);
    try {
      // 远端分支可能多了提交（比如 GitHub 上把主干合进了 PR）：先快进到远端最新，再验证
      if (i.pr && !i.pr.local) await this.workspace.runIn(dir, `git fetch -q origin ${i.pr.branch} && git merge -q --ff-only FETCH_HEAD`, 2 * 60_000);
      const head = await this.workspace.runIn(dir, "git rev-parse HEAD", 30_000);
      const sha = head.ok ? head.output.trim() : "";
      // 验收前已经在同一个提交上验证通过：不再跑一遍
      const pre = this.getIssue(i.id)?.precheck;
      if (sha && pre?.ok && pre.sha === sha) {
        this.addComment(i.id, "system", "system", `✅ 本地验证：验收前已在提交 ${sha.slice(0, 7)} 上通过，沿用结果`);
        return this.setCi(i, { state: "passing", sha, failed: [], pending: [], checkedAt: now(), source: "local" });
      }
      this.addComment(i.id, "system", "system", `🧪 ${why}：在工作目录执行 \`${cmd}\``);
      const t0 = Date.now();
      const key = this.key(i);
      // 和预览一样传工作项标识：项目可以据此隔离测试库，几张单同时验证互不干扰
      const r = await this.workspace.runIn(dir, cmd, 30 * 60_000, { HUB_ISSUE_KEY: this.hubKey(i), HUB_ISSUE_SLUG: this.hubKey(i).toLowerCase().replace(/[^a-z0-9]+/g, "_"), CI: "true" });
      const secs = Math.round((Date.now() - t0) / 1000);
      const st: CiStatus = r.ok
        ? { state: "passing", sha, failed: [], pending: [], checkedAt: now(), source: "local" }
        : { state: "failing", sha, failed: ["本地验证"], pending: [], checkedAt: now(), source: "local", log: failureExcerpt(r.output) };
      this.addComment(i.id, "system", "system", r.ok ? `✅ 本地验证通过（${secs} 秒，提交 ${sha.slice(0, 7)}）` : `❌ 本地验证未通过（${secs} 秒，提交 ${sha.slice(0, 7)}）：\n\`\`\`\n${st.log!.slice(-2500)}\n\`\`\``);
      return this.setCi(i, st);
    } finally { this.waitingCi.delete(i.id); }
  }
  private setCi(i: Issue, st: CiStatus): CiStatus {
    const cur = this.getIssue(i.id);
    if (cur?.pr) { cur.pr.ci = st; this.save(cur); this.emit("issue"); }
    if (i.pr) i.pr.ci = st;
    return st;
  }
  private async waitGithubCi(i: Issue, timeoutMs: number, everyMs: number): Promise<CiStatus | null> {
    const p = this.proj(i.projectId);
    // 没有 GitHub PR（本地合并 / 只推分支）就没有 PR 维度的 CI 可等
    if (!i.pr || i.pr.local || !p?.repo || !this.github.available()) return null;
    const t0 = Date.now();
    let last: CiStatus | null = null;
    // 刚推送 / 刚同步主干时，GitHub 要过几秒到几十秒才在新提交上建出检查。这段时间查到的「没有任何检查」不等于仓库没有 CI：
    // 仓库以前出现过 CI、或者配了 GitHub Actions 工作流，就把「没有检查」当成还没开始，继续等（最多 noneWaitMs）
    let expectCi: boolean | null = null;
    // 等待期间：不进「需要你处理」（Hub 会自己处理），每次查到的进度写进 PR 给界面看
    this.waitingCi.add(i.id);
    try {
      for (;;) {
        // 读不到 CI 时不再静默当作「没有 CI」：记为 unknown 并写明原因（常见是令牌缺 Actions 读权限）
        last = await this.github.ciStatus(p.repo.fullName, i.pr.number).catch((e) => ({ state: "unknown" as const, sha: "", failed: [], pending: [], checkedAt: now(), error: ciReadError(e) }));
        const cur = this.getIssue(i.id);
        if (cur?.pr) { cur.pr.ci = last; this.save(cur); this.emit("issue"); }
        if (i.pr) i.pr.ci = last;
        if (["passing", "failing", "pending"].includes(last.state) && !p.ciSeen) { const fresh = this.proj(p.id); if (fresh) { fresh.ciSeen = true; this.saveProj(fresh); } p.ciSeen = true; }
        if (last.state === "none") {
          expectCi ??= !!p.ciSeen || (await this.github.hasWorkflows(p.repo.fullName).catch(() => false));
          // PR 与主干冲突时 GitHub 不会为 pull_request 事件跑 CI：不必干等，按冲突处理
          if (expectCi && await this.github.pr(p.repo.fullName, i.pr.number).then((r) => r.mergeable === false, () => false)) {
            last = { ...last, state: "unknown", error: "PR 与主干冲突，GitHub 不会在冲突的 PR 上运行 CI", conflict: true };
            const c2 = this.getIssue(i.id);
            if (c2?.pr) { c2.pr.ci = last; this.save(c2); }
            if (i.pr) i.pr.ci = last;
            return last;
          }
          if (expectCi && Date.now() - t0 < this.noneWaitMs) { await new Promise((r) => setTimeout(r, Math.min(everyMs, 10_000))); continue; }
          if (expectCi) last = { ...last, state: "unknown", error: `仓库配置了 CI，但 ${Math.round(this.noneWaitMs / 60_000)} 分钟内这次提交上没有出现任何检查` };
          return last;
        }
        if (last.state !== "pending" || Date.now() - t0 >= timeoutMs) return last;
        await new Promise((r) => setTimeout(r, everyMs));
      }
    } finally { this.waitingCi.delete(i.id); }
  }

  /** CI 未通过：交回开发智能体修复（从执行阶段继续），最多 2 次，再失败交给人。返回是否已安排 */
  private async fixCiFailure(i: Issue, by: string): Promise<boolean> {
    // job 根本没启动（账户额度 / 付款）：改代码修不了，交给人，不浪费一次返工
    if (!i.assignee || !i.pr?.ci || i.pr.ci.infra || (i.ciFixes ?? 0) >= 2) return false;
    const ci = i.pr.ci;
    i.ciFixes = (i.ciFixes ?? 0) + 1;
    const learnCi = () => this.learn(i, "CI 未通过", `失败的检查：${ci.failed.join("、")}\n${logs.join("\n").slice(0, 4000)}`);
    i.status = "todo";
    i.lifecycleDone = false;
    i.resumeFrom = "do";
    this.save(i);
    i.ciFixSha = ci.sha;
    this.save(i);
    const links = (ci.failedUrls ?? []).map((u) => `- ${u}`).join("\n");
    // 把失败日志的关键行直接给智能体：只给链接时它可能不去看，凭印象判断「是环境问题」就交差
    const p = this.proj(i.projectId);
    const logs: string[] = [];
    for (const u of (ci.failedUrls ?? []).slice(0, 2)) {
      const job = /\/job\/(\d+)/.exec(u)?.[1];
      if (!job || !p?.repo) continue;
      const text = await this.github.jobLog(p.repo.fullName, job).then((l) => failureExcerpt(l), () => "");
      if (text) logs.push(`\`\`\`\n${text}\n\`\`\``);
    }
    if (ci.source === "local" && ci.log) logs.push(`\`\`\`\n${ci.log.slice(-4000)}\n\`\`\``);
    this.addComment(i.id, by, "lead", `PR #${i.pr.number} 的${ci.source === "local" ? "本地验证" : " CI "}没有通过：${ci.failed.join("、")}（提交 ${ci.sha.slice(0, 7)}）。\n${links ? `${links}\n` : ""}${logs.length ? `\n失败日志的关键部分：\n${logs.join("\n")}\n\n` : ""}${ci.source === "local" ? `这是在你的工作目录里执行项目验证命令 \`${deliveryOf(p!).testCmd}\` 的真实结果，可以直接复现。` : "这是 GitHub 上 CI 的真实结果，不是重启或环境造成的。完整日志可用 \`gh run view --log-failed\` 或打开上面的链接查看。"}请在工作目录里复现并修复（本地通过但 CI 失败时，重点看 CI 与本地环境的差异，例如时序、无头浏览器、依赖版本），确认相关测试通过后提交新的修复；没有新提交就汇报完成会被退回。其余工作已完成，不必重做。`);
    learnCi();
    await this.syncStatusRemote(i).catch(() => []);
    this.emit("issue");
    void this.startRun(this.getIssue(i.id)!, by);
    return true;
  }

  private async guardCheck(i: Issue, waive: { size?: boolean; paths?: string[] } = {}): Promise<string | null> {
    const G = this.settings.guard();
    if (!i.pr) return null;
    if (G.requireTests && i.pr.checks === "failing") return "测试未通过";
    if (G.requireTests && i.pr.ci?.state === "failing" && i.pr.ci.infra) return `CI 没能启动（GitHub：${i.pr.ci.infra}）。这不是代码问题，请在 GitHub 的 Billing & plans 里处理后点「重跑 CI」，或在交付策略里配置本地验证命令`;
    if (G.requireTests && i.pr.ci?.state === "failing") return `CI 未通过（${i.pr.ci.failed.join("、")}）`;
    if (G.requireTests && i.pr.ci?.state === "unknown" && (i.pr.ci.conflict || /没有出现任何检查/.test(i.pr.ci.error ?? ""))) return `CI 没有运行（${i.pr.ci.error}）`;
    if (G.requireTests && i.pr.ci?.state === "pending") return `CI 还没跑完（${i.pr.ci.pending.join("、")}），等它结束后再合并`;
    // 行数上限只算要人评审的业务代码：锁文件 / 生成文件本来就不在 additions 里，测试代码在这里扣掉
    const tests = i.pr.testLines?.lines ?? 0;
    const n = i.pr.additions + i.pr.deletions - tests;
    if (G.maxDiff && n > G.maxDiff && !waive.size) return `改动 ${n} 行${tests ? `（另有测试代码 ${tests} 行，不计入）` : ""}，超过自动合并上限 ${G.maxDiff} 行`;
    const p = this.proj(i.projectId)!;
    let files: string[] = [];
    if (!i.pr.simulated && !i.pr.local && this.github.available() && p.repo) files = await this.github.prFiles(p.repo.fullName, i.pr.number).catch(() => []);
    const hit = files.length ? G.protectedPaths.filter((g) => !waive.paths?.includes(g)).find((g) => files.some((f) => globMatch(g, f))) : null;
    if (hit) return `改动涉及受保护路径 ${hit}`;
    if (!files.length) {
      // 拿不到文件列表（演示模式）时按标题和描述的关键词判断
      const RISK: [RegExp, string][] = [[/支付|订单|payment/i, "**/payment/**"], [/登录|认证|权限|auth/i, "**/auth/**"], [/迁移|migration|数据库结构/i, "**/migrations/**"], [/部署|CI|workflow/i, ".github/**"]];
      const r = RISK.find(([re, path]) => G.protectedPaths.includes(path) && re.test(`${i.title} ${i.description}`));
      if (r) return `改动可能涉及受保护路径 ${r[1]}`;
    }
    return null;
  }
  /**
   * 合并前确认 PR 包含最新主干：多个 PR 并行开发时，各自的 CI 都是对着旧主干跑的，
   * 先合进去一个，另一个的 CI 结果就过时了（例如两边各加了一个同号的数据库迁移，单独都能过、合在一起就坏）。
   * 落后时先让 GitHub 把主干合进分支（Update branch），等 CI 对新提交重新跑完；失败则抛 CiAfterSync，由调用方交回开发修。
   * 有冲突时抛「merge conflict」，走原来的冲突处理。读不到比较结果时不拦（不比原来差）。
   */
  /**
   * 资深评审：对整个 PR 做一次全面评审（被护栏拦下的大改动 / 受保护路径）。
   * pass：放行；returned：带着意见交回开发（已安排续跑）；skip：评审没给出结论或次数用完，交给人。
   */
  private seniorReview(i: Issue, why: string) { return this.op(i.id, "senior-review", () => this.seniorReviewInner(i, why)); }
  private async seniorReviewInner(i: Issue, why: string): Promise<"pass" | "returned" | "skip"> {
    const R = this.settings.guard().reviewer;
    const p = this.proj(i.projectId);
    if (!R?.agent || !i.pr || !p || !this.store.getAgent(R.agent)) return "skip";
    // 次数只算「需要修改」交回的轮次；通过后因冲突 / CI 被交回、修好再交付时照常评审
    if ((i.seniorReviews ?? 0) >= 2) {
      this.addComment(i.id, "system", "system", `🔍 资深评审已经 ${i.seniorReviews} 次要求修改，这次不再自动评审，交给你决定`);
      i.seniorSkipped = true;
      this.save(i);
      return "skip";
    }
    const key = this.key(i);
    const dir = this.workspace.enabledFor(p, this.store.getAgent(i.assignee ?? "") ?? undefined) ? this.workspace.dir(p, this.hubKey(i)) : null;
    this.addComment(i.id, "system", "system", `🔍 ${why}。按设置交给 ${R.agent} 对整个 PR 做资深评审（第 ${(i.seniorReviews ?? 0) + 1} 次），通过后自动合并`);
    this.emit("issue");
    const input = [
      `请对 ${key}「${i.title}」的 PR #${i.pr.number}（分支 ${i.pr.branch} → ${baseOf(p)}）做一次全面的资深评审。它被安全护栏拦下：${why}。你的结论将代替人工决定是否合并。`,
      dir ? `代码在本机目录 ${dir}，用 \`git -C ${dir} diff origin/${baseOf(p)}...HEAD\` 查看全部改动。` : `用 \`gh pr diff ${i.pr.number} -R ${p.repo?.fullName}\` 查看全部改动。`,
      `需求与验收标准：\n${i.description.slice(0, 4000)}`,
      "重点：是否满足需求、正确性与边界、数据库迁移是否可升级 / 回滚且与主干上已有迁移不冲突、鉴权与数据安全、并发与幂等、是否有与需求无关的改动、测试是否覆盖关键路径。只读代码，不要修改、提交或推送。",
      "最后一行必须是「结论：通过」或「结论：需要修改」。需要修改时，在前面逐条列出必须修改的问题（位置、原因、改法）；建议性的问题不要阻塞。",
    ].join("\n\n");
    const call = (q: string) => this.runtime.callAgent(R.agent, q, { timeoutMs: 40 * 60_000, priority: 1 }).catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message as string | undefined }));
    this.seniorRunning.add(i.id);
    let r: Awaited<ReturnType<typeof call>>;
    try { r = await this.seniorCall(call, input); } finally { this.seniorRunning.delete(i.id); }
    const lastLine = (t: string) => t.split("\n").filter((l) => l.trim()).at(-1) ?? "";
    const text = (r.result ?? "").trim();
    const last = lastLine(text);
    i.seniorSkipped = false;
    if (r.status === "completed" && /结论[:：]\s*通过/.test(last)) {
      this.addComment(i.id, R.agent, "lead", `🔍 资深评审通过\n\n${text.slice(-3000)}`);
      return "pass";
    }
    if (r.status === "completed" && /结论[:：]\s*需要修改/.test(last) && i.assignee) {
      i.seniorReviews = (i.seniorReviews ?? 0) + 1;
      this.addComment(i.id, R.agent, "lead", `🔍 资深评审：需要修改，已交回 ${i.assignee}\n\n${text.slice(-6000)}`);
      this.learn(i, "资深评审要求修改", text.slice(-6000));
      i.status = "todo";
      i.lifecycleDone = false;
      i.resumeFrom = "do";
      this.save(i);
      await this.syncStatusRemote(i).catch(() => []);
      void this.startRun(this.getIssue(i.id)!, "资深评审");
      return "returned";
    }
    this.addComment(i.id, "system", "system", `🔍 资深评审没有给出明确结论（${r.error ?? "最后一行不是「结论：…」"}），交给你决定`);
    i.seniorSkipped = true;
    this.save(i);
    return "skip";
  }

  /**
   * 视觉评审：前端工作项的页面验收通过后，把验收截图交给能看图的智能体看成品。
   * 返回评审意见（需要修改）或 null（通过 / 不适用 / 没给出结论——都不拦）。
   */
  private visualReview(issueId: number, qaRun: string, runId: string) { return this.op(issueId, "visual-review", () => this.visualReviewInner(issueId, qaRun, runId)); }
  private async visualReviewInner(issueId: number, qaRun: string, runId: string): Promise<string | null> {
    const V = this.settings.get().qa.visual;
    const i = this.getIssue(issueId);
    if (!V?.on || !V.agent || !i || !this.store.getAgent(V.agent) || V.agent === i.assignee) return null;
    if (i.assignee !== "frontend-dev" && pickDevRole(this.store, i) !== "frontend-dev") return null;
    const shots = (this.qa?.shots?.(qaRun) ?? []).slice(0, 12);
    if (!shots.length) return null;
    const max = Math.max(1, V.max || 2);
    if ((i.visualFixes ?? 0) >= max) {
      this.addComment(i.id, "system", "system", `🎨 视觉评审已经 ${i.visualFixes} 次要求修改，这次不再拦，继续评审`, runId);
      return null;
    }
    const p = this.proj(i.projectId);
    const dir = p && this.workspace.enabledFor(p, this.store.getAgent(i.assignee ?? "") ?? undefined) ? this.workspace.dir(p, this.hubKey(i)) : null;
    this.addComment(i.id, "system", "system", `🎨 页面验收通过，交给 ${V.agent} 看成品（${shots.length} 张截图，第 ${(i.visualFixes ?? 0) + 1} 次视觉评审）`, runId);
    this.emit("issue");
    const input = [
      `请对 ${this.key(i)}「${i.title}」做视觉评审：功能验收已经通过，现在只看成品好不好看、像不像一个完成的产品。`,
      `截图（视口 1440×900，逐张打开看）：\n${shots.map((f) => `- ${this.shotDir ? `${this.shotDir}/${f}` : f}`).join("\n")}`,
      `这个工作项要做的事：\n${i.description.slice(0, 2500)}`,
      dir ? `代码在 ${dir}，需要时可以看现有的样式变量和其他页面的写法来判断是否一致。只读，不要修改、提交或推送。` : "",
      (i.visualFixes ?? 0) > 0 ? "这是修改后的复查：重点看上次提的问题改了没有；已经改好的不要再换个说法提一遍。" : "",
      "只对截图里看得见的明确问题提要求：层次不清、间距 / 对齐混乱、和现有页面风格不一致、溢出 / 截断 / 重叠、留白失衡、对比度不够、空状态或占位像半成品、文案不通。主观偏好和需求范围之外的重新设计不要提。",
      "最后一行必须是「结论：通过」或「结论：需要修改」。需要修改时在前面逐条列出：哪张图、哪个位置、问题是什么、改成什么样（尽量给到具体的间距、字号、颜色变量或组件）。最多 8 条，按影响大小排序。",
    ].filter(Boolean).join("\n\n");
    const call = (q: string) => this.runtime.callAgent(V.agent, q, { timeoutMs: 20 * 60_000, priority: 1 }).catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message as string | undefined }));
    const r = await this.seniorCall(call, input);
    const text = (r.result ?? "").trim();
    const last = text.split("\n").filter((l) => l.trim()).at(-1) ?? "";
    const cur = this.getIssue(issueId)!;
    if (r.status === "completed" && /结论[:：]\s*通过/.test(last)) {
      this.addComment(cur.id, V.agent, "lead", `🎨 视觉评审通过\n\n${text.slice(-2000)}`, runId);
      return null;
    }
    if (r.status === "completed" && /结论[:：]\s*需要修改/.test(last)) {
      cur.visualFixes = (cur.visualFixes ?? 0) + 1;
      this.save(cur);
      this.addComment(cur.id, V.agent, "lead", `🎨 视觉评审：需要修改，回到「执行」（第 ${cur.visualFixes} 次）\n\n${text.slice(-6000)}`, runId);
      this.learn(cur, "视觉评审要求修改", text.slice(-4000));
      return text.slice(-6000);
    }
    this.addComment(cur.id, "system", "system", `🎨 视觉评审没有给出明确结论（${(r as { error?: string }).error ?? "最后一行不是「结论：…」"}），不拦，继续评审`, runId);
    return null;
  }

  /** 调用资深评审；最后一行漏了结论（或中途失败）时带着原文再问一次，只要结论 */
  private async seniorCall<R extends { status: string; result: string | null }>(call: (q: string) => Promise<R>, input: string): Promise<R> {
    const lastLine = (t: string) => t.split("\n").filter((l) => l.trim()).at(-1) ?? "";
    let r = await call(input);
    const prev = (r.result ?? "").trim();
    if (/结论[:：]\s*(通过|需要修改)/.test(lastLine(prev))) return r;
    const again = await call(prev
      ? `${input}\n\n你上一次的评审如下，但最后一行没有写结论。请根据它（必要时补充核实）重新给出完整评审，最后一行必须是「结论：通过」或「结论：需要修改」：\n\n${prev.slice(-8000)}`
      : input);
    if (again.status === "completed" || !prev) r = again;
    return r;
  }

  private async syncBeforeMerge(i: Issue, p: Project) {
    if (!i.pr || !p.repo) return;
    const full = p.repo.fullName;
    const head = await this.github.pr(full, i.pr.number).then((r) => r.head.sha).catch(() => null);
    if (!head) return;
    const behind = await this.github.behindBy(full, baseOf(p), head).catch(() => 0);
    if (!behind) return;
    try { await this.github.updateBranch(full, i.pr.number, head); }
    catch (e) {
      if (/→ 422/.test((e as Error).message)) throw new Error(`merge conflict：PR 落后主干 ${behind} 个提交，自动同步时有冲突`);
      throw e;
    }
    this.addComment(i.id, "system", "system", `↻ PR #${i.pr.number} 落后主干 ${behind} 个提交（期间合入了别的工作项），已把最新主干合进分支，等 CI 对合并结果重新跑完再合并`);
    // GitHub 异步生成合并提交：等 PR 的 head 变了再看 CI
    for (let t = 0; t < 30; t++) {
      const cur: string = await this.github.pr(full, i.pr.number).then((r) => r.head.sha, () => head);
      if (cur !== head) break;
      await new Promise((r) => setTimeout(r, this.syncPollMs));
    }
    const ci = await this.waitCi(i, 20 * 60_000, this.syncPollMs * 15);
    if (i.pr) { i.pr.ci = ci; this.save(i); }
    if (ci?.state === "failing") throw new CiAfterSync(ci.failed);
    if (ci?.state === "unknown" && /没有出现任何检查/.test(ci.error ?? "")) throw new Error(`同步主干后 ${ci.error}，没有合并，请到 GitHub 确认`);
    if (ci?.state === "pending") throw new Error(`同步主干后 CI 超过 20 分钟还没跑完（${ci.pending.join("、")}），稍后再合并`);
  }
  /** 测试里调小 */
  syncPollMs = 2000;
  /** 仓库有 CI 时，新提交上迟迟没有检查最多等多久 */
  noneWaitMs = 5 * 60_000;
  private async merge(i: Issue, by: string) {
    if (!i.pr || i.pr.state !== "open") return;
    const p = this.proj(i.projectId)!;
    let postMerge = false;
    if (i.pr.local === "branch") throw new WorkError(`交付方式是「只推分支」，Hub 不负责合并：请在 GitHub 上处理分支 ${i.pr.branch}`);
    if (i.pr.local === "local") {
      const dv = deliveryOf(p);
      const out = await this.workspace.mergeLocal(p, this.hubKey(i), dv.localPath, baseOf(p), `${this.key(i)}: ${i.title}`);
      this.addComment(i.id, "system", "system", `↘ 已合并到本地 ${dv.localPath}（${baseOf(p)}）${out.commit ? `，提交 ${out.commit.slice(0, 9)}` : ""}`);
      postMerge = true;
      if (dv.afterMerge.trim()) {
        const r = await this.workspace.runIn(dv.localPath, dv.afterMerge).catch((e) => ({ ok: false, output: (e as Error).message }));
        this.addComment(i.id, "system", "system", `${r.ok ? "✓" : "✕"} 合并后命令「${dv.afterMerge}」${r.ok ? "已执行" : `失败：${r.output.slice(-300)}`}`);
      }
    } else if (!i.pr.simulated) {
      if (!this.github.available() || !p.repo) throw new Error("未配置 GitHub Token，无法合并");
      await this.syncBeforeMerge(i, p);
      await this.github.mergePR(p.repo.fullName, i.pr.number);
    }
    i.pr.state = "merged";
    i.pr.mergedAt = now();
    i.mergeApproved = null;
    this.save(i);
    if (!i.pr.local) this.addComment(i.id, "system", "system", `↗ ${by} 合并了 PR #${i.pr.number}（${i.pr.branch}）`);
    this.releaseDependents(i.id);
    if (postMerge) this.postMergeQa(i.id);
  }

  /**
   * 合并到本地后的页面验收：本机开发服务已热加载新代码，在它上面逐条操作并截图。
   * 共用一个测试环境，多张单排队一个一个来（见 QA 的冲突规则）。
   * 通过：停在待审核，等人看截图后提测；不通过：退回开发智能体在原分支上修，修好后再合一次、再验一次。
   */
  /**
   * 验收通过后，把测试结果和截图回填到来源 issue（Linear / GitHub），和交付评论用同一个开关（postDeliverable）。
   * 提测的人在 Linear 上就能看到验了什么、截图长什么样，不用回 Hub 找。
   * Linear 的截图先上传再嵌进评论；GitHub 的接口不支持给评论传图，只写结果并说明截图在哪。
   */
  private async postTestReport(issueId: number, runs: { id: string; label: string }[]) {
    const i = this.getIssue(issueId);
    const p = i && this.proj(i.projectId);
    const got = runs.map((x) => ({ ...x, r: this.qa?.run?.(x.id) })).filter((x) => x.r?.cases?.length);
    if (!i || !p || !got.length) return;
    const toLinear = !!i.linear && !!p.linear?.postDeliverable && this.canPushLinear(p) && this.linear.available();
    const toGithub = !!i.github && !!p.sync.postDeliverable && this.canPush(p) && this.github.available();
    if (!toLinear && !toGithub) return;
    const MARK: Record<string, string> = { passed: "✅", failed: "❌", unverified: "◌", skipped: "⏭", deferred: "⏭" };
    const total = got.reduce((n, x) => n + x.r!.cases!.length, 0);
    const ok = got.reduce((n, x) => n + x.r!.cases!.filter((c) => c.status === "passed").length, 0);
    const head = [`**🧪 测试通过：${ok}/${total} 条用例通过**`];
    for (const x of got) {
      const cs = x.r!.cases!;
      head.push("", `**${x.label}**：${cs.filter((c) => c.status === "passed").length}/${cs.length}`,
        ...cs.map((c) => `- ${MARK[c.status ?? ""] ?? "·"} ${c.title}${c.note ? `：${c.note.replace(/\s+/g, " ").slice(0, 300)}` : ""}`));
    }
    // 每条用例的截图（去重，最多 12 张，免得评论太长）
    const shots = [...new Map(got.flatMap((x) => x.r!.cases!.flatMap((c) => c.steps.filter((st) => st.shot).map((st) => [st.shot!, c.title] as const)))).entries()].slice(0, 12);
    const where = got.map((x) => x.id).join("、");
    const done: string[] = [];
    if (toLinear) {
      const imgs: string[] = [];
      let failed = 0;
      for (const [file, title] of shots) {
        const path = this.shotDir ? join(this.shotDir, file) : "";
        if (!path || !existsSync(path)) { failed++; continue; }
        const ext = file.split(".").pop()?.toLowerCase();
        const type = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : "image/png";
        const url = await this.linear.upload(file.split("/").pop()!, type, readFileSync(path)).catch(() => null);
        if (url) imgs.push(`**${title}**\n\n![${title}](${url})`); else failed++;
      }
      const body = [...head, ...(imgs.length ? ["", "**截图**", "", ...imgs] : []), ...(failed ? ["", `（另有 ${failed} 张截图没传上来，在 Agent Hub「验收」里 ${where} 的记录中）`] : [])].join("\n");
      await this.linear.comment(i.linear!.id, body).then(() => done.push(`Linear ${i.linear!.identifier}`))
        .catch((e) => this.addComment(i.id, "system", "system", `⚠ 测试结果没能回填到 Linear：${(e as Error).message}`));
    }
    if (toGithub) {
      const body = [...head, ...(shots.length ? ["", `截图 ${shots.length} 张，在 Agent Hub「验收」里 ${where} 的记录中（GitHub 接口不支持给评论上传图片）。`] : [])].join("\n");
      await this.github.comment(p.repo!.fullName, i.github!.number, body).then(() => done.push(`GitHub #${i.github!.number}`))
        .catch((e) => this.addComment(i.id, "system", "system", `⚠ 测试结果没能回填到 GitHub：${(e as Error).message}`));
    }
    if (done.length) this.addComment(i.id, "system", "system", `↗ 测试结果${shots.length ? "和截图" : ""}已回填到 ${done.join("、")}`);
  }
  /** 已经发过 SIGTERM 的遗留进程（pid → 时间），下一轮还活着就 SIGKILL */
  private reaped = new Map<number, number>();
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
  /**
   * 启动时（接好验收队列之后）调用：合并后的页面验收被重启打断——验收队列启动时会把没人接的验收取消——
   * 就没人再等它的结果，单子会一直停在待审核。已合并本地 dev、最近一次合并后验收是被取消的，重新排一次。
   * 不能放进 reconcile：那时 this.qa 还没接上。
   */
  resumePostMergeQa(): number {
    let n = 0;
    for (const i of this.issues().filter((x) => x.status === "in_review" && !x.express && x.pr?.local === "local" && x.pr.state === "merged" && !this.leadAccepts(x))) {
      const last = this.qa?.runsFor(this.hubKey(i)).find((r) => r.trigger === "post-merge");
      if (last?.status !== "cancelled") continue;
      this.addComment(i.id, "system", "system", "服务重启打断了合并后的页面验收，重新排队");
      // 浏览器验收一次一个，排着就行；错开一点，免得同一时刻全挤进队列
      setTimeout(() => this.postMergeQa(i.id), 2000 + n++ * 500);
    }
    return n;
  }
  /** 最近一次 Hub 探到额度恢复的时间：在这之前因「余额不足」失败的运行不再等 */
  balanceOkAt = 0;
  /** 运行因额度失败时的预计恢复时间；余额不足的，探到额度恢复后立刻算恢复 */
  private quotaOf(t: Task): Date | null {
    if (balanceExhausted(t.error) && this.balanceOkAt > Date.parse(t.updatedAt)) return null;
    return quotaReset(t.error, new Date(t.updatedAt));
  }
  postMergeQa(id: number) {
    const i = this.getIssue(id);
    if (!i || !this.qa) return;
    // 直通：合并前已经做过代码层检查，不再做合并后的页面验收，直接交给人验收
    if (i.express) {
      this.addComment(i.id, "system", "system", "直通模式：已合并，跳过合并后的页面验收，等你验收");
      this.emit("issue");
      return;
    }
    const runId = this.qa.enqueue(this.view(i), "post-merge", { web: true, others: this.openSiblings(i) });
    this.addComment(i.id, "system", "system", "🧪 已排队页面验收：在本机开发服务上逐条操作并截图（多张单时一个一个来）");
    this.emit("issue");
    void this.qa.wait(runId).then(async (res0) => {
      let res = res0;
      let cur = this.getIssue(id);
      if (!cur) return;
      const key = this.key(cur);
      if (/已取消/.test(res.note)) return;
      // 没发现缺陷、只是有几条没验完：补验两次；还不行交给项目负责人裁定放行还是退回（不交给人）
      if (res.onlyUnverified) {
        const tries = (cur.pageQaRetries ?? 0) + 1;
        cur.pageQaRetries = tries;
        this.save(cur);
        if (tries <= 2) {
          this.addComment(cur.id, "system", "system", `◌ 页面验收没发现缺陷，但有 ${res.unverified?.length ?? 0} 条没验完：${res.note}
代码仍在本地 dev 上，不退回开发；重新验收这几条（第 ${tries} 次补验）`);
          this.emit("issue");
          setTimeout(() => this.postMergeQa(id), 3000);
          return;
        }
        const j = await this.leadJudgeUnverified(cur, runId, res.note, "合并后页面验收");
        cur = this.getIssue(id);
        if (!cur) return;
        if (j.pick === "放行") res = { ...res, passed: true, note: `${res.note}；负责人放行${j.byDefault ? "（默认）" : ""}` };
        else res = { ...res, note: `${res.note}\n\n负责人要求：\n${j.reason}` };
      }
      if (res.passed) {
        cur.pageQaRetries = 0;
        this.save(cur);
        const pre = cur.phases.findLast((r) => r.phase === "test" && r.result === "pass" && r.qaRun)?.qaRun;
        void this.postTestReport(cur.id, [...(pre ? [{ id: pre, label: "合并前检查（代码层）" }] : []), { id: runId, label: "页面验收（已合并本地 dev）" }]);
        this.addComment(cur.id, "system", "system", `✓ 页面验收通过：${res.note}。截图在「验收」里这次验收的记录中。等人工提测：提测通过在 Linear 上改为 Done 即完成；不通过在 Linear 上打回并写明问题，会自动退回修复`);
        this.notify.push("review", `${key} 已合并本地 dev，页面验收通过，可以提测`, cur.title, key);
        void this.linearHandoff(cur.id, "deliver");
        this.emit("issue");
        // 最终验收交给负责人：通过就在 Hub 这边结束，不等人
        if (this.leadAccepts(this.getIssue(id)!)) void this.leadAccept(this.getIssue(id)!, "合并后页面验收通过");
        return;
      }
      // 退回修复：分支已经合过一次，修好的新提交会再合进来，所以把合并状态放回「未合并」
      if (cur.pr) { cur.pr.state = "open"; cur.pr.mergedAt = undefined; }
      cur.status = "todo";
      cur.lifecycleDone = false;
      cur.resumeFrom = "do";
      this.save(cur);
      this.addComment(cur.id, "lead", "lead", `页面验收未通过（代码已在本地开发分支上）：${res.note}\n请在原分支上修复，修好后照常提交；修复会再合并一次并重新做页面验收。`);
      this.emit("issue");
      if (cur.assignee) void this.startRun(this.getIssue(cur.id)!, "页面验收");
    }).catch(() => {});
  }
  /**
   * 页面验收被误判退回（代码其实已在本地 dev 上）：撤销退回，回到「已合并、待审核」，重新做一次页面验收。
   * 不再让开发智能体重做一遍。
   */
  recheckPage(ref: string | number) {
    const i = this.find(ref);
    if (!i.pr?.local) throw new WorkError("只适用于本地交付、已合并过的工作项");
    if (this.activeRun(i.id)) throw new WorkError("还有运行在进行，先停掉再重新验收");
    i.pr.state = "merged";
    i.pr.mergedAt ??= now();
    i.status = "in_review";
    i.lifecycleDone = true;
    i.resumeFrom = undefined;
    i.budgetHold = false;
    this.save(i);
    this.addComment(i.id, "system", "system", "↺ 上次页面验收是误判（截图没认上），撤销退回，代码仍在本地 dev 上；重新做页面验收");
    this.postMergeQa(i.id);
    return this.view(i);
  }

  /**
   * 人让资深评审再看一次被护栏拦下的 PR（例如评审次数用完、或上次没给结论）：通过就自动合并，需要修改就交回开发。
   * 只能代替「改动大 / 允许的受保护路径」这两类拦截；测试或 CI 不过、其他受保护路径仍然要人。
   */
  async reReview(ref: string | number) {
    const i = this.find(ref);
    const R = this.settings.guard().reviewer;
    if (!R?.agent) throw new WorkError("没有设置资深评审（设置 → 安全护栏 → 资深评审代替人放行）");
    if (i.status !== "in_review" || i.pr?.state !== "open" || !i.pr.guard) throw new WorkError("只有被安全护栏拦下、PR 还开着的工作项可以重新评审");
    if (/测试未通过|CI /.test(i.pr.guard)) throw new WorkError(`这次拦截的原因是「${i.pr.guard}」，资深评审不能代替`);
    if (this.seniorRunning.has(i.id) || this.activeRun(i.id)) throw new WorkError("正在评审或执行中", 409);
    i.seniorReviews = Math.min(i.seniorReviews ?? 0, 1);
    i.seniorSkipped = false;
    i.pr.guard = null;
    this.save(i);
    this.addComment(i.id, ME, "user", `请 ${R.agent} 重新做一次资深评审`);
    void this.afterDeliver(this.getIssue(i.id)!).catch(() => {});
    return { ok: true };
  }

  /** CI 因账户额度等原因没启动、人处理好之后：在 GitHub 上重跑失败的 job，再按正常流程等 CI、评审、合并 */
  async rerunCi(ref: string | number) {
    const i = this.find(ref);
    const p = this.proj(i.projectId);
    if (i.pr?.state !== "open" || i.pr.local || !p?.repo || i.pr.ci?.state !== "failing") throw new WorkError("只有 CI 未通过、PR 还开着的工作项可以重跑 CI");
    if (this.activeRun(i.id) || this.waitingCi.has(i.id)) throw new WorkError("正在执行或等待 CI 中", 409);
    const runs = [...new Set((i.pr.ci.failedUrls ?? []).map((u) => /\/actions\/runs\/(\d+)/.exec(u)?.[1]).filter((x): x is string => !!x))];
    if (!runs.length) throw new WorkError("找不到失败的 CI 运行记录，请到 GitHub 上手动重跑");
    for (const r of runs) await this.github.rerunFailed(p.repo.fullName, r);
    i.pr.guard = null;
    i.pr.ci = undefined;
    this.save(i);
    this.addComment(i.id, ME, "user", `在 GitHub 上重跑了 CI（${runs.length} 个运行），等结果出来后照常评审、合并`);
    this.emit("issue");
    // GitHub 把重跑的 job 排上队要几秒，立刻去查还会看到上一次的失败
    setTimeout(() => void this.afterDeliver(this.getIssue(i.id)!).catch(() => {}), this.simulate ? 10 : 8000);
    return { ok: true };
  }

  async mergePR(ref: string | number, force = false) {
    const i = this.find(ref);
    if (!i.pr || i.pr.state !== "open") throw new WorkError("没有可合并的 PR");
    if (i.pr.checks === "failing" && this.settings.guard().requireTests) throw new WorkError("测试未通过，按安全护栏规则禁止合并");
    // 人点合并时再查一次 CI（PR 可能刚推了新提交）；失败时提示但由人决定（人可能判断是 CI 自身的问题）
    if (!i.pr.simulated) {
      const p = this.proj(i.projectId);
      const ci = p?.repo && !i.pr.local && this.github.available() ? await this.github.ciStatus(p.repo.fullName, i.pr.number).catch(() => null) : null;
      if (ci) { i.pr.ci = ci; this.save(i); }
      if (ci?.state === "failing" && this.settings.guard().requireTests && !force) throw new WorkError(`CI 未通过（${ci.failed.join("、")}）。确认是 CI 自身的问题、仍要合并，请选择「仍然合并」`, 409);
    }
    try { await this.merge(i, ME); }
    catch (e) {
      if (e instanceof CiAfterSync) {
        i.mergeApproved = { by: ME, at: now() };
        if (await this.fixCiFailure(i, ME)) throw new WorkError(`${e.message}，已交回 ${i.assignee} 修复（第 ${i.ciFixes} 次）。你已批准合并，修好后测试与 CI 通过会直接合并`, 409);
        throw new WorkError(`${e.message}，请手动处理`, 409);
      }
      if (isMergeConflict(e)) {
        if (await this.fixMergeConflict(i, ME)) throw new WorkError(`PR #${i.pr.number} 与主干冲突，已安排 ${i.assignee} 合并主干、解决冲突后重新提交（第 ${i.mergeFixes} 次）。你已批准合并，解决后测试与 CI 通过会直接合并`, 409);
        throw new WorkError(`PR #${i.pr.number} 与主干冲突，而且没有可以交回的开发智能体（先指派一个），请手动处理`, 409);
      }
      throw e;
    }
    i.pr.guard = null;
    if (i.pr.local === "local") {
      // 本地合并只是进了本地开发分支，还要人工提测：停在待审核，不改远端状态，不回收工作区
      if (i.status !== "in_review") i.status = "in_review";
      this.save(i);
      this.addComment(i.id, "system", "system", "已合并到本地，等待人工提测。提测通过后把状态改为「完成」");
      this.emit("issue");
      return;
    }
    const before = i.status;
    if (i.status !== "done") {
      i.status = "done";
      this.save(i);
      const remote = await this.syncStatusRemote(i);
      this.addComment(i.id, "system", "system", `${ME} 修改了状态 ${STATUS_LABEL[before]} → 完成${remote.length ? `；${remote.join("；")}` : ""}`);
    }
    this.save(i);
    this.recycle(i, "PR 已合并，工作项完成");
    this.emit("issue");
  }
  async rollback(ref: string | number) {
    const i = this.find(ref);
    if (i.pr?.state !== "merged") throw new WorkError("没有可回滚的 PR");
    const p = this.proj(i.projectId)!;
    if (i.pr.local) throw new WorkError("本地合并的改动请在本机仓库里用 git revert 回滚，Hub 不改你的本地历史");
    let n: number;
    if (!i.pr.simulated) n = await this.workspace.revert(p, i.pr.number, this.github);
    else { p.simGhNext = (p.simGhNext ?? 100) + 1; this.saveProj(p); n = p.simGhNext; }
    i.pr.state = "reverted";
    i.pr.revert = n;
    this.addComment(i.id, "system", "system", `↩ ${ME} 回滚了 PR #${i.pr.number}：已创建并合并 revert PR #${n}，工作项回到「待规划」`);
    i.status = "backlog";
    this.save(i);
    await this.syncStatusRemote(i);
    this.emit("issue");
  }
  async pushToGithub(ref: string | number) {
    const i = this.find(ref);
    const p = this.proj(i.projectId);
    if (!p?.repo) throw new WorkError("项目尚未绑定 GitHub 仓库");
    if (!this.canPush(p)) throw new WorkError("当前同步方向不允许推送到 GitHub");
    const n = await this.pushNew(i);
    this.save(i);
    this.addComment(i.id, "system", "system", `↗ 已创建 GitHub #${n}`);
    this.emit("issue");
  }

  // ======================= 哨兵用 =======================
  // testing：智能体在等 Hub 干活（验收、视觉评审、交付收尾、等 CI…），不是卡住——它的运行在这期间没有心跳。
  // 12-01 OPS-376：测试刚过、视觉评审还在做，哨兵判「无响应」把运行停了，评审阶段没建起来，评审结论登记不进去
  health() {
    return this.store.listTasks({ status: "running", limit: 500 }).filter((t) => t.issueId != null && t.parentId === null).map((t) => {
      const i = this.getIssue(t.issueId!);
      if (!i) return null;
      const rec = i.phases.findLast((p) => p.result === "active");
      const mins = (iso: string) => (Date.now() - new Date(iso).getTime()) / 60000;
      const lastChild = this.store.listTasks({ rootId: t.id, limit: 1 })[0];
      const beat = [t.updatedAt, lastChild?.updatedAt].filter(Boolean).sort().at(-1)!;
      return { key: this.key(i), title: i.title, projectId: i.projectId, agent: t.agent, phase: rec?.phase ?? null, phaseMin: rec ? mins(rec.startedAt) : 0, idleMin: mins(beat), blocked: !!i.blocked, blockedMin: i.blocked ? mins(i.phases.findLast((p) => p.result === "blocked")?.startedAt ?? t.createdAt) : 0, testing: rec?.phase === "test" || this.hubOps.has(i.id), canBoost: this.canBoost(i) };
    }).filter(Boolean);
  }
  async sentinelAct(ref: string, action: string, extra: { minutes?: number; to?: string; alive?: boolean } = {}) {
    const i = this.find(ref);
    const run = this.activeRun(i.id);
    const p = this.proj(i.projectId)!;
    const label = PHASE_LABEL[i.phase ?? ""] ?? "";
    if (action === "nudge") this.addComment(i.id, "sentinel", "system", extra.alive
      ? `🛡 哨兵：「${label}」阶段已进行 ${extra.minutes} 分钟，超过时限，但智能体仍在活动，不打断，继续观察`
      : `🛡 哨兵：「${label}」阶段已 ${extra.minutes} 分钟无进展，已记录并继续观察`);
    if ((action === "restart" || action === "reassign") && run) {
      if (action === "reassign" && extra.to) { this.addComment(i.id, "sentinel", "system", `🛡 哨兵：${i.assignee} 多次无响应，改派给 ${extra.to}`); i.assignee = extra.to; }
      else this.addComment(i.id, "sentinel", "system", `🛡 哨兵：${i.assignee} 无响应，重启「${label}」阶段（带上之前阶段的结论）`);
      this.runtime.cancel(run.id);
      const fresh = this.getIssue(i.id)!;
      fresh.assignee = i.assignee;
      // onRunFinished 会把当前阶段标记为已停止；这里重新进入同一阶段继续
      await new Promise((r) => setTimeout(r, 50));
      const again = this.getIssue(i.id)!;
      again.assignee = i.assignee;
      const last = again.phases.at(-1);
      if (last) this.enterPhase(again, last.phase);
      this.save(again);
      await this.startRun(again, "哨兵", { resume: true });
    }
    // 还在活动但在理解 / 计划阶段拖了太久：换强模型从这个阶段重来（这两个阶段还没写代码，打断的代价小）
    if (action === "boost" && run && this.boost(i, `「${label}」阶段已经 ${extra.minutes} 分钟还没有结论`)) {
      this.save(i);
      this.runtime.cancel(run.id);
      await new Promise((r) => setTimeout(r, 50));
      const again = this.getIssue(i.id)!;
      again.boost = i.boost;
      const last = again.phases.at(-1);
      if (last) this.enterPhase(again, last.phase);
      this.save(again);
      await this.startRun(again, "哨兵", { resume: true });
    }
    if (action === "escalate") {
      this.leadLog(p, `哨兵上报：${this.key(i)} 在「${label}」阶段卡住，已接手处理`);
      this.addComment(i.id, p.lead.agent, "lead", "收到哨兵上报，我来跟进这个工作项。");
    }
    this.emit("sentinel");
  }
  /** 这个工作项现在是不是被预算挡着（单项上限、项目或当天总额度） */
  budgetBlockedFor(i: Issue): string | null {
    return this.settings.budgetBlocked(i.projectId, this.runsOf(i.id).reduce((s, r) => s + this.runCost(r), 0), this.costs());
  }
  async retryFailed(ref: string) {
    const i = this.find(ref);
    if (i.status !== "todo" || !i.assignee || this.activeRun(i.id)) return false;
    // 预算挡着：停在原地等恢复，不反复宣布「自动重试」（重试也起不来，只会刷屏）
    if (this.budgetBlockedFor(i)) return false;
    const last = this.runsOf(i.id).at(-1);
    this.addComment(i.id, "sentinel", "system", last?.status === "completed" ? "🛡 哨兵：上次运行没有走完生命周期就结束了，自动重试"
      : last?.status === "cancelled" ? `🛡 哨兵：上次运行被中断（服务重启等），从「${PHASE_LABEL[i.resumeFrom ?? ""] ?? "中断处"}」继续`
      : "🛡 哨兵：上次运行失败（非需求问题），自动重试");
    await this.startRun(i, "哨兵");
    return true;
  }
  costs() {
    return this.store.listTasks({ limit: 5000 }).map((t) => {
      const root = t.parentId ? this.store.getTask(t.rootId) : t;
      const i = root?.issueId != null ? this.getIssue(root.issueId) : undefined;
      return { key: i ? this.key(i) : null, projectId: i?.projectId ?? null, agent: t.agent, cost: t.cost, startedAt: t.createdAt, model: modelLabel(t), status: t.status, sub: !!t.parentId };
    });
  }

  /** 启动时：进行中但已无活跃运行的工作项（因重启中断）退回 todo；待验收却没有 PR 的补救一次 */
  /**
   * 运行还在跑、工作项却停在「待办」或没有进行中的阶段：上面那个竞态留下的烂摊子。
   * 按实际在跑的运行修回去，否则智能体干完活汇报时会被「当前没有进行中的阶段」挡掉。
   */
  healActiveRuns(): number {
    let n = 0;
    for (const i of this.issues()) {
      const run = this.activeRun(i.id);
      if (!run) continue;
      const act = i.phases.findLast((r) => r.result === "active");
      if (i.status === "in_progress" && act) continue;
      const phase = (act?.phase ?? i.resumeFrom ?? i.phases.at(-1)?.phase ?? "understand") as Phase;
      i.status = "in_progress";
      i.lifecycleDone = false;
      if (!act) this.enterPhase(i, phase);
      this.save(i);
      this.addComment(i.id, "system", "system", `↺ ${i.assignee ?? "智能体"} 其实一直在跑，状态却停在「${i.status === "todo" ? "待办" : i.status}」（取消与新一轮几乎同时发生导致），已改回进行中的「${PHASE_LABEL[phase]}」阶段`);
      void this.syncStatusRemote(i).catch(() => {});
      n++;
    }
    if (n) this.emit("issue");
    return n;
  }

  private reconcile() {
    // 负责人代为决定是内置底座的调用，重启时不会交接：做到一半被打断的，记录已标为「问过」、再也不会问。
    // 还在等人的统统重新交给负责人（决定过的单状态已经变了，不会有未结束的等人记录）
    const reopened = this.store.handoffsOpen().filter((h) => h.rescue === "lead" && h.handled);
    for (const h of reopened) this.store.handoffPatch(h.id, { handled: 0 });
    if (reopened.length) console.log(`[系统] ${reopened.length} 条等人的记录重新交给负责人决定`);
    const healed = this.healActiveRuns();
    if (healed) console.warn(`修正了 ${healed} 个「在跑却显示待办」的工作项`);
    for (const i of this.issues().filter((x) => x.status === "in_review" && x.lifecycleDone && !x.pr && !this.activeRun(x.id)))
      setImmediate(() => void this.missingPr(this.getIssue(i.id)!).catch(() => {}));
    // 交付收尾（等 CI、审核、合并）做到一半被重启打断：PR 还开着、没被拦、也没审核完，重新做一遍收尾
    for (const i of this.issues().filter((x) => x.status === "in_review" && x.lifecycleDone && x.pr?.state === "open" && !x.pr.guard && !x.pr.reviewed && (this.leadOf(x) || x.mergeApproved || x.labels.includes("hotfix")) && !this.activeRun(x.id))) {
      this.addComment(i.id, "system", "system", "服务重启时交付收尾（等 CI、审核、合并）还没做完，重新进行");
      setImmediate(() => void this.afterDeliver(this.getIssue(i.id)!).catch(() => {}));
    }
    // 负责人验收：已合并、在等验收的（开启设置前合并的，或验收前被重启打断的）
    for (const i of this.issues().filter((x) => this.leadAccepts(x))) setImmediate(() => void this.leadAccept(i, "重启后补做").catch(() => {}));
    // 开启「资深评审代替人放行」之前就被护栏拦下的：按新规则再判断一次（测试 / CI 不过的不管）
    if (this.settings.guard().reviewer?.agent)
      for (const i of this.issues().filter((x) => x.status === "in_review" && x.pr?.state === "open" && x.pr.guard && !/测试未通过|CI /.test(x.pr.guard) && !x.seniorSkipped && (x.seniorReviews ?? 0) < 2 && !this.activeRun(x.id)))
        setImmediate(() => void this.afterDeliver(this.getIssue(i.id)!).catch(() => {}));
    // 因「CI 没有运行」被拦的：常见原因是 PR 与主干冲突（GitHub 不跑 CI），重新收尾一次，冲突就交回开发解决
    for (const i of this.issues().filter((x) => x.status === "in_review" && x.pr?.state === "open" && /CI 没有运行|CI 没能启动/.test(x.pr.guard ?? "") && !x.pr.ci?.conflict && !this.activeRun(x.id)))
        setImmediate(() => void this.afterDeliver(this.getIssue(i.id)!).catch(() => {}));
    // 本地交付的项目：护栏不再拦合并。之前被拦下（改动大 / 受保护路径）、测试没问题的，重新走一遍交付收尾，直接合并到本地
    {
      let n = 0;
      for (const i of this.issues().filter((x) => x.status === "in_review" && x.pr?.local === "local" && x.pr.state === "open" && x.pr.guard && !/测试未通过|CI /.test(x.pr.guard) && !this.activeRun(x.id))) {
        const cur = this.getIssue(i.id)!;
        cur.pr!.guard = null;
        this.save(cur);
        // 一个一个来：都往同一个本地分支合，错开几秒，减少互相冲突
        setTimeout(() => void this.afterDeliver(this.getIssue(i.id)!).catch(() => {}), 5000 + n++ * 15000);
      }
    }
    let resumed = 0;
    for (const i of this.issues().filter((x) => x.status === "in_progress")) {
      if (this.activeRun(i.id)) continue;
      // 生命周期已经走完，只是交付收尾（审核、合并）被重启打断：补做收尾，而不是打回待办
      if (i.lifecycleDone) {
        i.status = "in_review";
        i.phase = null;
        this.save(i);
        this.addComment(i.id, "system", "system", "服务重启时交付收尾还没处理完，重新进行审核");
        setImmediate(() => void this.afterDeliver(this.getIssue(i.id)!).catch(() => {}));
        continue;
      }
      const act = i.phases.findLast((r) => r.result === "active" || r.result === "blocked");
      // 等人确认需求时被重启：问题还在，只是等待的运行没了，重新进入等待即可
      if (act?.result === "blocked") {
        act.result = "cancelled"; act.endedAt = now(); act.note = "服务重启，运行中断"; i.resumeFrom = resumePoint(act.phase);
        i.phase = null; i.blocked = null; i.status = "todo";
        this.save(i);
        this.addComment(i.id, "system", "system", "服务重启，进行中的运行已中断。可重新运行（哨兵会自动重试）。");
        continue;
      }
      // 测试阶段是 Hub 在 report_phase(do) 里跑验收队列，智能体没法汇报「测试」：退回执行阶段末尾，让它重新 report_phase(do) 触发验收
      if (act?.phase === "test") {
        act.result = "cancelled"; act.endedAt = now(); act.note = "服务重启，验收中断，重新提交后重跑";
        this.enterPhase(i, "do");
        i.retest = true;
      }
      // 其余：保持进行中、阶段不变，启动完成后带着原来的对话接着跑（错开几秒，避免同时拉起一堆进程）
      else if (act) act.note = "服务重启，自动接着跑";
      i.blocked = null;
      this.save(i);
      this.addComment(i.id, "system", "system", `Hub 重启，「${act ? PHASE_LABEL[act.phase] : "当前阶段"}」会在启动后接着跑（保留之前的对话，不重做）`);
      const delay = 3000 + resumed++ * 4000;
      setTimeout(() => {
        const cur = this.getIssue(i.id);
        if (cur && cur.status === "in_progress" && cur.assignee && !this.activeRun(cur.id)) void this.startRun(cur, "重启恢复", { resume: true }).catch(() => {});
      }, delay);
      void this.syncStatusRemote(i).catch(() => []);
    }
  }

  // ======================= 智能体工具 =======================
  private ctxIssue(task: Task): Issue | undefined {
    const root = task.parentId ? this.store.getTask(task.rootId) : task;
    return root?.issueId != null ? this.getIssue(root.issueId) : undefined;
  }
  private registerTools() {
    const ref = { type: "string", description: "工作项编号，如 HUB-12" };
    /** 这次运行负责的工作项（子任务沿任务树找根）：它对话里的旧编号要优先认成自己这张单 */
    const ownOf = (task: Task) => (task.parentId ? this.store.getTask(task.rootId) ?? task : task).issueId ?? null;
    const fmt = (i: Issue) => `${this.key(i)} [${STATUS_LABEL[i.status]}] P:${PRIORITY_LABEL[i.priority]} ${i.assignee ?? "未指派"} — ${i.title}`;
    const wrap = <T>(schema: z.ZodType<T>, fn: (input: T, task: Task, agent: string, signal: AbortSignal) => Promise<string> | string) =>
      async (raw: unknown, ctx: { task: Task; agent: { name: string }; signal: AbortSignal }) => {
        const parsed = schema.safeParse(raw);
        if (!parsed.success) return { content: `参数不合法：${parsed.error.message}`, isError: true };
        try { return { content: (await fn(parsed.data, ctx.task, ctx.agent.name, ctx.signal)) + this.newNotes(ctx.task) }; }
        catch (err) { return { content: (err instanceof Error ? err.message : String(err)) + this.newNotes(ctx.task), isError: true }; }
      };
    const isIssueRoot = (task: Task) => task.issueId != null && task.parentId === null && !!this.getIssue(task.issueId);

    this.runtime.addTool({
      name: "report_phase",
      description: "汇报当前生命周期阶段的结论（需求理解 understand → 计划 plan → 执行 do → 测试 test（由 Hub 自动执行）→ 评审 review）。每个阶段完成后必须调用；只有评审可以报告 fail。",
      input_schema: { type: "object", properties: { phase: { type: "string", enum: ["understand", "plan", "do", "review"] }, result: { type: "string", enum: ["pass", "fail"] }, note: { type: "string", description: "本阶段的结论摘要（1-3 句）" } }, required: ["phase", "result", "note"], additionalProperties: false },
    }, wrap(z.object({ phase: z.enum(PHASES), result: z.enum(["pass", "fail"]), note: z.string() }), (input, task, _a, signal) => this.reportPhase(task, input, signal)), (task) => isIssueRoot(task));

    this.runtime.addTool({
      name: "load_skill",
      description: "加载一个技能的完整指令（技能目录见系统提示）。",
      input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    }, wrap(z.object({ id: z.string() }), ({ id }) => { const s = this.settings.skill(id); if (!s) throw new Error(`技能 ${id} 不存在`); return `# ${s.name}\n\n${s.instructions}`; }), (_t, agent) => (agent.skills ?? []).length > 0);

    this.runtime.addTool({
      name: "list_issues",
      description: "列出工作项。默认当前项目；可按状态、负责人、关键词过滤。",
      input_schema: { type: "object", properties: { project: { type: "string", description: "项目前缀，如 HUB" }, status: { type: "array", items: { type: "string" } }, assignee: { type: "string" }, query: { type: "string" } }, additionalProperties: false },
    }, wrap(z.object({ project: z.string().optional(), status: z.array(z.string()).optional(), assignee: z.string().optional(), query: z.string().optional() }), (i, task) => {
      const pid = i.project ? this.projectsRaw().find((p) => p.key === i.project!.toUpperCase())?.id : this.ctxIssue(task)?.projectId;
      const list = this.issues().filter((x) => (!pid || x.projectId === pid) && (!i.status?.length || i.status.includes(x.status)) && (!i.assignee || x.assignee === i.assignee) && (!i.query || `${x.title}${x.description}`.includes(i.query))).slice(0, 50);
      return list.length ? list.map(fmt).join("\n") : "没有符合条件的工作项";
    }));
    this.runtime.addTool({
      name: "get_issue",
      description: "查看工作项详情：描述、讨论记录、阶段结论。",
      input_schema: { type: "object", properties: { issue: ref }, required: ["issue"], additionalProperties: false },
    }, wrap(z.object({ issue: z.string() }), ({ issue }, task) => {
      const i = this.find(issue, ownOf(task));
      return [fmt(i), `描述：\n${i.description || "（无）"}`, `阶段：\n${i.phases.map((r) => `第${r.cycle}轮 ${PHASE_LABEL[r.phase]}：${r.result} ${r.note}`).join("\n") || "（无）"}`,
        `讨论：\n${this.comments(i.id).filter((c) => c.kind !== "system").slice(-10).map((c) => `[${c.author}] ${c.body.slice(0, 800)}`).join("\n\n") || "（无）"}`].join("\n\n");
    }));
    this.runtime.addTool({
      name: "create_issue",
      description: "创建工作项（默认在当前工作项所属项目，处理中的工作项会作为父项）。指派给智能体且状态为 todo 会自动开始执行。priority: 0 无,1 紧急,2 高,3 中,4 低。",
      input_schema: { type: "object", properties: { title: { type: "string" }, description: { type: "string", description: "背景、要求和验收标准" }, assignee: { type: "string" }, status: { type: "string", enum: ["backlog", "todo"] }, priority: { type: "integer" }, labels: { type: "array", items: { type: "string" } }, depends_on: { type: "array", items: { type: "string" }, description: "依赖的工作项编号（如 S2T-1）：它们完成或 PR 合并后才会开始" }, project: { type: "string" } }, required: ["title"], additionalProperties: false },
    }, wrap(z.object({ title: z.string(), description: z.string().optional(), assignee: z.string().optional(), status: z.enum(["backlog", "todo"]).optional(), priority: z.number().int().min(0).max(4).optional(), labels: z.array(z.string()).optional(), project: z.string().optional(), depends_on: z.array(z.string()).optional() }), async (input, task, agent) => {
      const ctx = this.ctxIssue(task);
      const pid = input.project ? this.projectsRaw().find((p) => p.key === input.project!.toUpperCase())?.id : ctx?.projectId ?? this.projectsRaw()[0]?.id;
      if (!pid) throw new Error("找不到项目");
      const v = await this.create({ projectId: pid, title: input.title, description: input.description, assignee: input.assignee, status: input.status, priority: input.priority, labels: input.labels, parent: ctx ? String(ctx.id) : null, dependsOn: input.depends_on }, agent);
      return `已创建 ${v.key}`;
    }));
    this.runtime.addTool({
      name: "update_issue",
      description: "更新工作项的标题、描述、状态（最多到 in_review）、负责人、优先级或标签。发现自己建的单重复或已不需要、且还没开工时，可以设为 canceled 并在 reason 里写明原因（负责人可以取消本项目任何一张没开工的单）。",
      input_schema: { type: "object", properties: { issue: ref, title: { type: "string" }, description: { type: "string" }, status: { type: "string", enum: ["backlog", "todo", "in_progress", "in_review", "canceled"] }, reason: { type: "string", description: "设为 canceled 时必填：为什么取消，比如「与 S2T-52 重复」" }, assignee: { type: "string" }, priority: { type: "integer" }, labels: { type: "array", items: { type: "string" } }, depends_on: { type: "array", items: { type: "string" }, description: "依赖的工作项编号；传空数组表示移除全部依赖" } }, required: ["issue"], additionalProperties: false },
    }, wrap(z.object({ issue: z.string(), title: z.string().optional(), description: z.string().optional(), status: z.string().optional(), reason: z.string().optional(), assignee: z.string().optional(), priority: z.number().int().optional(), labels: z.array(z.string()).optional(), depends_on: z.array(z.string()).optional() }), async ({ issue, depends_on, ...patch }, task, agent) => `已更新 ${(await this.update(this.find(issue, ownOf(task)).id, { ...patch, ...(depends_on ? { dependsOn: depends_on } : {}) }, agent)).key}`));
    this.runtime.addTool({
      name: "ask_lead",
      description: "需要别人拍板时调用（能不能放行、选哪种做法、数据从哪来、之前的指示还算不算数…）：项目负责人当场答复，答复就是最终决定。全流程没有人参与，不要结束运行去等人的回复——用这个。",
      input_schema: { type: "object", properties: { question: { type: "string", description: "要决定的事：现状、选项、你的倾向" } }, required: ["question"], additionalProperties: false },
    }, wrap(z.object({ question: z.string().min(1) }), async ({ question }, task, agent) => {
      const own = ownOf(task);
      const i = own != null ? this.getIssue(own) : undefined;
      if (!i) return "当前不在工作项里，按最保守的做法自行决定。";
      return `负责人答复（以这条为准）：\n${await this.askLead(i, question, agent, task.id)}`;
    }));
    this.runtime.addTool({
      name: "comment_issue",
      description: "在工作项下发表评论，用于记录进展、提问或交接。",
      input_schema: { type: "object", properties: { issue: ref, body: { type: "string" } }, required: ["issue", "body"], additionalProperties: false },
    }, wrap(z.object({ issue: z.string(), body: z.string().min(1) }), ({ issue, body }, task, agent) => { this.comment(this.find(issue, ownOf(task)).id, body, agent); return "已评论"; }));
  }
}

const PHASE_HINT: Record<string, string> = {
  understand: "复述目标，列出验收标准和不确定的点。",
  plan: "拆成步骤，标注依赖与检查点。",
  do: "按计划完成工作；需要改代码时在当前工作目录中修改并保证能运行。",
  test: "由 Hub 安排测试，不需要你汇报。",
  review: "对照验收标准逐条自查，全部满足报告 pass，否则报告 fail 并写明原因。",
};
/** 直通模式：负责人判定为很小的改动，只走「执行 → 合并前检查」 */
const EXPRESS_GUIDE = `## 工作方式（直通模式）
这张单被判定为很小的改动，不走完整生命周期：没有需求理解、计划和评审，你直接改。
1. 先花一两分钟看清楚要改哪里，然后动手。改完自己在本地确认一遍。
2. 完成后调用 report_phase(phase="do")，Hub 会跑一次合并前检查，结果作为这次调用的返回告诉你。**这次调用会一直等到检查结束**：单独调用它，不要和别的工具放在一起，超时设 1 小时（如 // @options: {"timeout_ms":3600000}）。
3. 检查通过就结束，输出最终交付内容；没通过就按返回的失败记录改，改完再调用一次。
不要调用 report_phase 汇报 understand、plan、review——直通模式下没有这几个阶段。
动手后发现它其实不小（要改多个模块、要动接口或数据结构、要先确认需求），不要硬做：调用 ask_lead 说明原因，Hub 会把它转回完整流程，从需求理解重新开始。
全流程没有人参与：需要别人拍板时调用 ask_lead 当场拿答复，不要停下来等人。`;

const LIFECYCLE_GUIDE = `## 工作方式（生命周期）
按顺序推进：需求理解 → 计划 → 执行 → 测试 → 评审。每个阶段完成后调用 report_phase 汇报结论：
1. understand：${PHASE_HINT.understand}
2. plan：${PHASE_HINT.plan}
3. do：${PHASE_HINT.do} 完成后 Hub 会自动安排测试，并把结果作为 report_phase 的返回告诉你。**这次调用会一直等到验收结束（常常要十几到几十分钟）**：单独调用它，不要和别的工具放在一起；在 codemode / 脚本里调用时把超时设到 1 小时（如 \`// @options: {"timeout_ms":3600000}\`）。中途被超时打断就再调用一次 report_phase(phase="do")，Hub 会接上同一次验收。测试由 Hub 执行，不要自己汇报测试阶段。
4. review：${PHASE_HINT.review}
评审通过后，输出最终交付内容作为回复。
全流程没有人参与：需要别人拍板（能不能放行、选哪种做法、数据从哪来）时调用 ask_lead，项目负责人当场答复；不要结束运行去等人的回复或批准——没有人会回复，运行会被判为没走完。`;

/** 智能体最后一句话是在等别人（决定 / 批准 / 确认 / 提供数据 / 回复）：这种停下来不是没干完，是在等人 */
const WAITING_FOR_SOMEONE = /(请|需要|等待?|待)[^。\n]{0,24}(负责人|人|你|需求方|管理员|授权|谁)?[^。\n]{0,12}(决定|拍板|批准|确认|回复|答复|回填|提供|指定|授权)|谁能提供|收到[^。\n]{0,20}(批准|决定|证据|数据|答复)前|(仍|尚|还)(无|没有)[^。\n]{0,8}(答复|回复|决定|批准)|决策请求/;
/** 中断后从哪个阶段继续：测试阶段由「执行」完成时的汇报触发，所以回到执行（代码已在，确认后重新汇报即可） */
const resumePoint = (p: Phase): Phase => (p === "test" ? "do" : p);
/** 读 CI 失败的原因，给人看的说法 */
function ciReadError(e: unknown): string {
  const m = (e as Error)?.message ?? String(e);
  if (/→ (403|404)/.test(m)) return "GitHub 令牌没有读取 CI 的权限：细粒度令牌需要勾选 Actions（Read）";
  return m.slice(0, 160);
}
/** GitHub 合并接口的冲突：405 Pull Request is not mergeable */
/** 同步主干后 CI 没过：多半是和别的工作项的改动合在一起出了问题，交回开发修 */
class CiAfterSync extends Error {
  failed: string[];
  constructor(failed: string[]) { super(`把最新主干合进 PR 后 CI 未通过（${failed.join("、")}）`); this.failed = failed; }
}
function isMergeConflict(e: unknown): boolean { return /→ 405|not mergeable|merge conflict/i.test((e as Error)?.message ?? ""); }
function globMatch(glob: string, path: string): boolean {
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
