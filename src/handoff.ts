/**
 * 交接判定：一张工作项此刻「在等谁」。
 *
 * 所有判断集中在这一个函数里（见 docs/handoff-design.md）：界面显示、卡住检测、重启后的恢复都读它的结果，
 * 不再各自按字段组合去猜。结果只有六种去向；答不上来的就是孤儿——没有任何人或程序在负责下一步。
 */
export type HandoffTo = "agent" | "qa" | "hub" | "deps" | "timer" | "human" | "none";

export interface Wait {
  to: HandoffTo;
  /** 具体是谁 / 哪件事：智能体名、验收记录、Hub 操作名、人 */
  owner: string;
  /** 归类用的短码 */
  code: string;
  /** 给人看的一句话 */
  reason: string;
  /** 多少分钟内该有结果；null = 不设期限 */
  dueMin: number | null;
  /** 没有负责者：持续一段时间还在这个状态，就按 rescue 接着推 */
  orphan?: boolean;
  /** 期限到了（或确认是孤儿）之后做什么：start 接着运行 · retry 重试失败的运行 · deliver 重做交付收尾 · lead-accept 负责人验收 · lead 交给负责人决定 */
  rescue?: "start" | "retry" | "deliver" | "pr" | "lead-accept" | "page-qa" | "lead" | null;
}

export interface Facts {
  externalFollowUp?:string|null;
  status: string;
  assignee: string | null;
  phase: string | null;
  lifecycleDone: boolean;
  /** 开工被拦下、在等什么（Issue.hold）：slot 名额 · memory 内存 · budget 预算 · restart 重启 · deps 依赖 · files 文件被占 */
  hold: { kind: string; on?: string[] } | null;
  /** Hub 暂停了流转：没在跑的单都是在等继续，不算没人负责 */
  paused?: boolean;
  /** 模型额度预计恢复时间（未到） */
  quotaUntil: string | null;
  /** 还没满足的依赖（工作项编号） */
  depsPending: string[];
  /** 这张单未结束的主运行 */
  run: { agent: string; pending: boolean } | null;
  /** 这张单排队或进行中的验收 */
  qa: { id: string; status: string } | null;
  /** Hub 进程内正在为这张单做的事（等 CI、评审、合并、验收…） */
  hubOp: string | null;
  lastRun: { status: string; error: string | null } | null;
  /** 最近连续失败次数，与自动重试上限 */
  failStreak: number;
  retryLimit: number;
  canBoost: boolean;
  /** 自动恢复两次仍然卡住，已交给人 */
  humanBlock?: string;
  stuck: string | null;
  pr: { number: number; state: string; guard: string | null; reviewed: boolean; local: boolean; ciFailing: boolean } | null;
  seniorSkipped: boolean;
  stageReview?: {reason:string;retryAt?:string;recoverLegacy?:boolean};
  hasRepo: boolean;
  /** 项目负责人是否启用；合并策略是否自动（或已有人批准 / hotfix） */
  lead: string | null;
  autoMerge: boolean;
  /** 已合并、按设置由负责人验收 */
  leadAccepts: boolean;
  /** 负责人已经验收完成（Linear 上仍是 In Review，等测试同学提测）：Hub 这边结束了，不等人 */
  leadAccepted: boolean;
  /** 本地交付已合并、负责人验收打开、但合并后页面验收还没通过也没在跑：要补做页面验收 */
  needPageQa: boolean;
  /** 生命周期走完却没有 PR 时，已经自动退回重新提交过一次 */
  prRetried?: boolean;
  /** 各阶段时限（分钟） */
  sla: Record<string, number>;
  /** 等人多久后交给负责人决定；0 = 只等人 */
  humanWaitMin: number;
  /** 正在准备工作目录（开始运行之前） */
  preparing: boolean;
  /** 所属目标暂停了：不开始新单 */
  goalPaused?: boolean;
  /** 文件被占时，现在还挡着的单 */
  filesBlockedBy?: string[];
}

const PHASE: Record<string, string> = { understand: "需求理解", plan: "计划", do: "执行", test: "检查", review: "评审" };
/** 护栏原因归类：测试 / CI 不过（负责人不能代为放行）、受保护路径、改动过大、其他 */
export function guardCode(guard: string): string {
  if (/测试未通过|CI /.test(guard)) return "guard-ci";
  if (/受保护路径/.test(guard)) return "guard-path";
  if (/超过自动合并上限/.test(guard)) return "guard-size";
  return "guard-other";
}

/**
 * 暂停流转时：本来要自动往下推的（没人负责、交给负责人、定时重试 / 排队）记为「暂停」，不算没人负责；
 * 真在等你、已经结束的、正在跑的照旧
 */
export function classify(f: Facts): Wait {
  const w = classifyNow(f);
  if (f.paused && !f.run && (w.orphan || w.to === "agent" || w.to === "timer")) return { to: "timer", owner: "暂停", code: "paused", reason: "Hub 暂停了流转，继续后接着推", dueMin: null };
  return w;
}
function classifyNow(f: Facts): Wait {
  // 能交给负责人的「等人」：实际是负责人在处理（1 分钟后它来决定），不显示成等你。只有负责人管不了的才真的等人
  const human = (code: string, reason: string, takeover = true): Wait => takeover && f.humanWaitMin > 0 && f.lead
    ? { to: "agent", owner: f.lead, code, reason: `交给负责人决定：${reason}`, dueMin: f.humanWaitMin, rescue: "lead" }
    : { to: "human", owner: "你", code, reason, dueMin: null, rescue: null };
  const orphan = (rescue: NonNullable<Wait["rescue"]>, reason: string): Wait => ({ to: "none", owner: "", code: `orphan-${rescue}`, reason, dueMin: 3, orphan: true, rescue });
  const none = (code: string, reason: string): Wait => ({ to: "none", owner: "", code, reason, dueMin: null });

  if (f.status === "done" || f.status === "canceled") return none("closed", f.status === "done" ? "已完成" : "已取消");
  if (f.humanBlock) return human("human-block", f.humanBlock, false);
  // 从 Linear 导入、没有指派智能体、Hub 也没跑过的：人在 Linear 上处理的单，不是 Hub 流程里的，不算卡住、不等人
  if (!f.assignee && !f.run && !f.lifecycleDone && !f.lastRun && (f.status === "in_review" || f.status === "in_progress"))
    return none("unowned", "没有指派智能体，在 Linear 上由人处理，Hub 不接手");
  // 排队等名额：名额一空就自动开始，不算卡住（以前被当成「已指派没开始」反复恢复、最后记成卡住）
  const okSt = f.status === "todo" || f.status === "in_review";
  if (f.hold?.kind === "memory" && !f.run && okSt) return { to: "timer", owner: "内存", code: "memory", reason: "本机可用内存不足，内存回来后自动开始", dueMin: null };
  if (f.hold?.kind === "slot" && !f.run && okSt) return { to: "timer", owner: "名额", code: "slot", reason: "同时进行中的工作项已满，排队等名额", dueMin: null };
  if (f.stuck) return human("stuck", `自动恢复两次仍然卡住：${f.stuck}`);

  // —— 有运行在跑：球在智能体、验收、或等人回答问题 ——
  if (f.run) {
    if (f.qa) return { to: "qa", owner: f.qa.id, code: "qa", reason: f.qa.status === "queued" ? "执行完成，验收排队中" : "执行完成，正在验收", dueMin: 45 };
    if (f.hubOp) return { to: "hub", owner: f.hubOp, code: `hub-${f.hubOp}`, reason: HUB_OP[f.hubOp] ?? f.hubOp, dueMin: 30 };
    const ph = f.phase ?? "do";
    return { to: "agent", owner: f.run.agent, code: `phase-${ph}`, reason: f.run.pending ? `「${PHASE[ph] ?? ph}」阶段，排队等运行槽位` : `正在做「${PHASE[ph] ?? ph}」阶段`, dueMin: f.sla[ph] ?? 30 };
  }
  if (f.hubOp) return { to: "hub", owner: f.hubOp, code: `hub-${f.hubOp}`, reason: HUB_OP[f.hubOp] ?? f.hubOp, dueMin: 30 };
  if (f.preparing) return { to: "hub", owner: "prepare", code: "hub-prepare", reason: "正在准备工作目录", dueMin: 15 };
  if (f.qa) return { to: "qa", owner: f.qa.id, code: "qa", reason: f.qa.status === "queued" ? "验收排队中" : "正在验收", dueMin: 45 };

  if(f.externalFollowUp && !f.run && !f.qa && (f.status==='backlog' || f.status==='todo')) return none('outside-local',`${f.externalFollowUp}，本地开发不派单；提测记录归原单`);
  if (f.status === "backlog") return none("backlog", "待规划，还没有开始");

  if (f.status === "todo") {
    if (!f.assignee) return none("unassigned", "待办，还没有指派");
    if (f.goalPaused) return none("goal-paused", "所属目标已暂停，继续后自动开始");
    if (f.hold?.kind === "budget") return { to: "timer", owner: "预算", code: "budget", reason: "预算熔断，等额度重置或调高预算", dueMin: null };
    if (f.hold?.kind === "restart") return { to: "timer", owner: "重启", code: "restart", reason: "服务即将重启，重启后自动开始", dueMin: 30, rescue: "start" };
    if (f.hold?.kind === "files") return f.filesBlockedBy?.length
      ? { to: "deps", owner: f.filesBlockedBy.join("、"), code: "files", reason: `要改的文件正被 ${f.filesBlockedBy.join("、")} 改着，等它合并`, dueMin: null }
      : orphan("start", "挡着它的单已经合并，但还没有开始");
    if (f.depsPending.length) return { to: "deps", owner: f.depsPending.join("、"), code: "deps", reason: `等依赖 ${f.depsPending.join("、")} 完成`, dueMin: null };
    if (f.hold?.kind === "deps") return orphan("start", "依赖都已满足，但没有开始");
    if (f.quotaUntil) return { to: "timer", owner: "模型额度", code: "quota", reason: "模型额度用完，等恢复后自动继续", dueMin: Math.max(1, Math.ceil((Date.parse(f.quotaUntil) - Date.now()) / 60000) + 3), rescue: "retry" };
    if (!f.lastRun) return orphan("start", "已指派但还没有开始运行");
    if (f.lastRun.status === "cancelled") return human("stopped", "运行被停止，决定是否继续");
    const err = f.lastRun.error ?? "";
    if (/需求|预算|轮仍未通过/.test(err)) return human("run-failed", `运行失败，需要你处理：${err.slice(0, 80)}`);
    if (f.failStreak > f.retryLimit && !f.canBoost) return human("run-failed", `连续 ${f.failStreak} 次没有跑完${err ? `（${err.slice(0, 60)}）` : ""}，自动重试已用完`);
    return { to: "timer", owner: "哨兵", code: "retry", reason: f.lastRun.status === "completed" ? "上次运行没有走完，等自动重试" : "上次运行失败，等自动重试", dueMin: 4, rescue: "retry" };
  }

  if (f.status === "in_progress") return orphan("start", "显示进行中，但没有任何运行或验收在进行");

  if (f.status === "in_review") {
    if (!f.lifecycleDone) return orphan("start", "显示待审核，但生命周期没有走完");
    if (!f.pr) {
      if (!f.hasRepo || !f.assignee) return human("accept", "已交付，等你最终验收", false);
      return f.prRetried ? human("no-pr", "代码没有提交成 PR，需要你检查分支") : orphan("pr", "生命周期走完了，代码还没有提交成 PR");
    }
    if (f.pr.state === "merged") {
      if (f.leadAccepted) return none("lead-accepted", "负责人已验收，等待人工提测；通过后由测试同学登记完成");
      if (f.leadAccepts) return orphan("lead-accept", "已合并，应由负责人验收，但没有在进行");
      if (f.needPageQa) return orphan("page-qa", "已合并本地 dev，合并后的页面验收没有通过也没在进行");
      return human("accept", `PR #${f.pr.number} 已合并，等你最终验收`, false);
    }
    if (f.pr.state !== "open") return human("pr-closed", `PR #${f.pr.number} 已关闭，等你处理`, false);
    // 红线：受保护路径、测试 / CI 没过，永远等人，负责人不能代为决定
    const recover = f.stageReview?.recoverLegacy && f.pr.guard==='独立评审没有放行' && !f.pr.ciFailing;
    if (f.pr.guard && !recover) { const c = guardCode(f.pr.guard); return human(c, `被安全护栏拦下：${f.pr.guard}`, c !== "guard-path" && c !== "guard-ci"); }
    if (f.stageReview && (!f.seniorSkipped || recover)) return {to:'timer',owner:'独立 Review',code:'stage-review',reason:f.stageReview.reason,dueMin:f.stageReview.retryAt ? Math.max(0,(Date.parse(f.stageReview.retryAt)-Date.now())/60000) : 1,rescue:'deliver'};
    if (f.seniorSkipped) return human("guard-size", "资深评审没有放行，等你决定是否合并");
    if (!f.pr.reviewed && f.lead && f.autoMerge) return orphan("deliver", "交付收尾（等 CI、审核、合并）没有在进行");
    if (!f.pr.reviewed && f.lead) return orphan("deliver", "交付后的审核没有在进行");
    return human("merge", `审核已通过，等你验收并合并 PR #${f.pr.number}`);
  }
  return human("unknown", `未知状态 ${f.status}`, false);
}

const HUB_OP: Record<string, string> = {
  triage: "负责人在判定走直通还是完整流程",
  deliver: "交付收尾：审核、护栏检查、合并",
  ci: "等 CI / 本地验证的结果",
  "senior-review": "资深评审正在看整个 PR",
  "visual-review": "视觉评审正在看成品截图",
  "lead-accept": "负责人正在做最终验收",
  "lead-decide": "等人超时，负责人正在代为决定",
  merge: "正在合并",
  "senior-review-wait": "资深评审正在看整个 PR",
};

/** 两次判定是不是同一次交接（对象、具体是谁、原因归类都没变） */
/** 同一次交接：去向、对象、原因代码一样，而且「该怎么接着推」也一样（规则改了、原来只等人的现在能交给负责人，要重记一条才会到期交接） */
export const sameWait = (a: { to: string; owner: string; code: string; rescue?: string | null }, b: { to: string; owner: string; code: string; rescue?: string | null }) =>
  a.to === b.to && a.owner === b.owner && a.code === b.code && (a.rescue ?? null) === (b.rescue ?? null);
