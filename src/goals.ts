/**
 * 目标（docs/frontend-redesign.md 第 7 节）：一次拆单建出来的一组工作项。
 * 只存不会变的部分（原文、批次、包含哪些单、暂停 / 取消）；进度、花费、用时、一次通过率都由工作项现算。
 */

export interface Goal {
  id: string;
  projectId: string;
  /** 一行标题（卡片、列表上显示） */
  title: string;
  /** 目标原文：用户在管家那里说的、交给拆单智能体的完整目标 */
  text: string;
  /** 按批分组的工作项 id：同一批同时开始 */
  layers: number[][];
  issueIds: number[];
  createdAt: string;
  createdBy: string;
  /** 暂停 = 不再开始新单（进行中的做完）；取消 = 没开始的单都取消 */
  state: "active" | "paused" | "canceled";
  /** 拆单的花费（拆单智能体那一次运行），计入目标总花费 */
  planCost: number;
  /** 来源：拆分计划、按父单归组，或全项目分析蓝图的应用结果 */
  source?: "plan" | "parent" | "analysis";
  /** 蓝图目标间的前置 Goal；Issue 自己的依赖仍保持不变 */
  dependsOn?: string[];
  analysisId?: string;
  position?: number;
  /** 按父单归的：父单编号 */
  parentKey?: string;
}

/** 汇总时需要的工作项信息（Work.view 的子集） */
export interface GoalIssue {
  id: number; key: string; title: string; status: string; phase: string | null; cycle: number; cost: number;
  phases: { phase: string; result: string; startedAt: string; endedAt: string | null }[];
  pr: { state: string; mergedAt?: string } | null;
  leadAccepted?: { by: string; at: string } | null; seniorReviews?: number; ciFixes?: number; mergeFixes?: number;
  checks?: { text: string; check: string }[]; checkResults?: ({ status: string } | null)[];
  scope?: { modify: string[]; add: string[] }; changedFiles?: string[];
  wait?: { to: string; reason: string; code?: string } | null;
  /** 正在进行时此刻具体在做的那一步（Work.view 带出来的，目标页直接展示） */
  live?: { text: string; tone: string; title?: string } | null;
}

/** 这张单在 Hub 这边算不算做完了：已完成、已合并，或负责人已验收 */
export const issueDone = (i: Pick<GoalIssue, "status" | "pr" | "leadAccepted">) => i.status === "done" || i.status === "canceled" || i.pr?.state === "merged" || !!i.leadAccepted;
const firstPass = (i: GoalIssue) => i.cycle <= 1 && !i.phases.some((p) => p.result === "fail") && !i.seniorReviews && !i.ciFixes;

export interface GoalSummary {
  id: string; projectId: string; title: string; state: Goal["state"]; createdAt: string;
  source: "plan" | "parent" | "analysis"; parentKey?: string;
  dependsOn: string[];
  analysisId?: string;
  position?: number;
  /** 进行中 / 已完成 / 已暂停 / 已取消 */
  status: "active" | "done" | "paused" | "canceled";
  total: number; done: number; running: number;
  /** 当前在第几批（从 1 开始）、共几批 */
  batch: number; batches: number;
  /** 在等人处理的单 */
  needYou: { key: string; reason: string }[];
  cost: number;
  /** 从第一张单开始执行到现在（或到最后一张做完），分钟 */
  minutes: number;
  /** 做完的单里一次通过的比例；还没有做完的单时为 null */
  firstPass: number | null;
  /** 和主干冲突的次数 */
  conflicts: number;
  /** 验收标准：通过几条 / 共几条（只算拆单写了检查方式的） */
  checks: { pass: number; total: number };
}

export function summarize(g: Goal, issues: GoalIssue[]): GoalSummary {
  const byId = new Map(issues.map((i) => [i.id, i]));
  const its = g.issueIds.map((id) => byId.get(id)).filter((x): x is GoalIssue => !!x);
  const live = its.filter((i) => i.status !== "canceled");
  const done = live.filter(issueDone);
  const batch = g.layers.findIndex((l) => l.some((id) => { const i = byId.get(id); return i && i.status !== "canceled" && !issueDone(i); }));
  const starts = its.flatMap((i) => i.phases.map((p) => Date.parse(p.startedAt))).filter(Number.isFinite);
  // 合并解开下一批的依赖，但合并之后还可能在做页面验收，或在等人决定。
  const allDone = live.length > 0 && done.length === live.length && live.every((i) =>
    i.status === "done" || i.leadAccepted || !i.wait || (i.wait.to === "none" && !i.wait.code?.startsWith("orphan")));
  const ends = its.flatMap((i) => [i.pr?.mergedAt, ...i.phases.map((p) => p.endedAt)]).filter((x): x is string => !!x).map(Date.parse).filter(Number.isFinite);
  const t0 = starts.length ? Math.min(...starts) : null;
  const t1 = allDone && ends.length ? Math.max(...ends) : Date.now();
  const checks = its.reduce((a, i) => ({ pass: a.pass + (i.checkResults ?? []).filter((r) => r?.status === "pass").length, total: a.total + (i.checks?.length ?? 0) }), { pass: 0, total: 0 });
  return {
    id: g.id, projectId: g.projectId, title: g.title, state: g.state, createdAt: g.createdAt, source: g.source ?? "plan", ...(g.parentKey ? { parentKey: g.parentKey } : {}),
    dependsOn: g.dependsOn ?? [], ...(g.analysisId ? { analysisId: g.analysisId } : {}), ...(g.position !== undefined ? { position: g.position } : {}),
    status: g.state === "canceled" ? "canceled" : allDone ? "done" : g.state === "paused" ? "paused" : "active",
    total: live.length, done: done.length,
    running: live.filter((i) => i.status === "in_progress").length,
    batch: batch < 0 ? g.layers.length : batch + 1, batches: g.layers.length,
    needYou: live.filter((i) => i.wait?.to === "human").map((i) => ({ key: i.key, reason: i.wait!.reason })),
    cost: Math.round((its.reduce((s, i) => s + (i.cost ?? 0), 0) + (g.planCost ?? 0)) * 100) / 100,
    minutes: t0 ? Math.max(0, Math.round((t1 - t0) / 60000)) : 0,
    firstPass: done.length ? done.filter(firstPass).length / done.length : null,
    conflicts: its.reduce((s, i) => s + (i.mergeFixes ?? 0), 0),
    checks,
  };
}

/**
 * 目标涉及的文件：每个文件由哪些单计划改、哪些单实际改了。
 * 实际改了但不在计划里的标为范围外；没有先后关系的两张单实际都改了同一个文件，标为撞车
 */
export function goalFiles(g: Goal, issues: GoalIssue[]): { file: string; planned: string[]; changed: string[]; outOfScope: string[]; clash: boolean }[] {
  const byId = new Map(issues.map((i) => [i.id, i]));
  const layerOf = new Map(g.layers.flatMap((l, n) => l.map((id) => [id, n] as const)));
  const files = new Map<string, { planned: Set<string>; changed: Set<string>; outOfScope: Set<string>; layers: Set<number> }>();
  const at = (f: string) => { let x = files.get(f); if (!x) files.set(f, (x = { planned: new Set(), changed: new Set(), outOfScope: new Set(), layers: new Set() })); return x; };
  for (const id of g.issueIds) {
    const i = byId.get(id);
    if (!i || i.status === "canceled") continue;
    const planned = [...(i.scope?.modify ?? []), ...(i.scope?.add ?? [])];
    for (const f of planned) at(f).planned.add(i.key);
    for (const f of i.changedFiles ?? []) {
      const x = at(f);
      x.changed.add(i.key);
      x.layers.add(layerOf.get(id) ?? -1);
      if (planned.length && !planned.some((p) => f === p || f.startsWith(`${p}/`))) x.outOfScope.add(i.key);
    }
  }
  return [...files.entries()].map(([file, x]) => ({
    file, planned: [...x.planned], changed: [...x.changed], outOfScope: [...x.outOfScope],
    // 同一批里两张单都改了它：它们是同时开发的
    clash: x.changed.size > 1 && x.layers.size < x.changed.size,
  })).sort((a, b) => Number(b.clash) - Number(a.clash) || b.outOfScope.length - a.outOfScope.length || a.file.localeCompare(b.file));
}
