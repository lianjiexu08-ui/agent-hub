/**
 * 目标与拆单：一次拆分计划建出来的一组工作项；读代码拆单、校验、重拆
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */
import { goalFiles, summarize, type Goal, type GoalIssue } from "../goals.ts";
import { breakdownPrompt, parsePlan, planDescription, planLayers, retryPrompt, validatePlan, type PlanItem } from "../breakdown.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { WorkMultica } from "./multica-sync.ts";

import { type Issue, ME, type Project, baseOf, deliveryOf, now, WorkError } from "./core.ts";
export abstract class WorkGoals extends WorkMultica {
  // ---------- 目标：一次拆分计划建出来的一组工作项（docs/frontend-redesign.md） ----------
  /** 拆分计划创建前先建目标；之后逐张 create 时带上 goal: { id, index } 挂上来。planLayers 是计划里的序号（从 1 开始）按批分组 */
  createGoal(input: { projectId: string; title?: string; text?: string; planLayers?: number[][]; planCost?: number }, actor = ME): Goal {
    const p = this.proj(input.projectId);
    if (!p) throw new WorkError("项目不存在");
    const text = String(input.text ?? "").trim();
    const title = String(input.title ?? "").trim() || text.split("\n").map((l) => l.trim()).find((l) => l && !/^（/.test(l))?.slice(0, 60) || "未命名目标";
    const planLayers = (input.planLayers ?? []).map((l) => l.map(Number).filter(Number.isInteger)).filter((l) => l.length);
    const g: Goal & { planLayers: number[][] } = { id: `g_${randomUUID().slice(0, 8)}`, projectId: p.id, title, text, layers: planLayers.map(() => []), planLayers, issueIds: [], createdAt: now(), createdBy: actor, state: "active", planCost: Number(input.planCost) || 0 };
    this.store.docPut("goals", g.id, g);
    return g;
  }
  protected goalsRaw(): Goal[] { return this.store.docList<Goal>("goals"); }
  /**
   * 按父单归出来的目标：不是拆分计划建的单（Linear 上建的、手建的），有父单、父单下至少两张子单的，
   * 父单和子单当作一个目标看进度（docs/frontend-redesign.md 第 11 节：以后按 Linear 父单自动归）。
   * 不存库，每次现算；子单全部一批，不能暂停或取消
   */
  protected parentGoals(): Goal[] {
    const all = this.issues();
    const inPlan = new Set(this.goalsRaw().flatMap((g) => g.issueIds));
    const kids = new Map<number, Issue[]>();
    for (const i of all) if (i.parentId != null && i.status !== "canceled" && !inPlan.has(i.id)) kids.set(i.parentId, [...(kids.get(i.parentId) ?? []), i]);
    const out: Goal[] = [];
    for (const [pid, ks] of kids) {
      const p = all.find((x) => x.id === pid);
      if (!p || p.status === "canceled" || ks.length < 2) continue;
      out.push({ id: `parent-${p.id}`, projectId: p.projectId, title: p.title, text: p.description ?? "", layers: [ks.map((k) => k.id)], issueIds: ks.map((k) => k.id),
        createdAt: p.createdAt, createdBy: p.createdBy ?? "", state: "active", planCost: 0, source: "parent", parentKey: this.key(p) });
    }
    return out;
  }
  /** 只取属于这些目标的工作项（view 不便宜，状态接口每次都会调） */
  protected goalIssues(goals: Goal[]): GoalIssue[] {
    const ids = new Set(goals.flatMap((g) => g.issueIds));
    return this.issues().filter((i) => ids.has(i.id)).map((i) => this.view(i));
  }
  /** 目标列表（新的在前）。默认不含已取消的、和 7 天前就做完的 */
  goals(projectId?: string, opts: { all?: boolean } = {}) {
    const weekAgo = Date.now() - 7 * 86400_000;
    const gs = [...this.goalsRaw(), ...this.parentGoals()].filter((g) => !projectId || g.projectId === projectId);
    const its = this.goalIssues(gs);
    return gs
      .map((g) => summarize({ ...g, layers: g.layers.filter((l) => l.length) }, its))
      .filter((x) => opts.all || (x.status !== "canceled" && !(x.status === "done" && Date.parse(x.createdAt) < weekAgo)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  goal(id: string) {
    const g = id.startsWith("parent-") ? this.parentGoals().find((x) => x.id === id) : this.store.docGet<Goal>("goals", id);
    if (!g) throw new WorkError("目标不存在");
    const its = this.goalIssues([g]);
    const layers = g.layers.filter((l) => l.length);
    const byId = new Map(its.map((i) => [i.id, i]));
    const pick = (i: GoalIssue) => ({ id: i.id, key: i.key, title: i.title, status: i.status, phase: i.phase, cost: i.cost, cycle: i.cycle, wait: i.wait ?? null, live: i.live ?? null,
      checks: { pass: (i.checkResults ?? []).filter((r) => r?.status === "pass").length, total: i.checks?.length ?? 0 }, pr: i.pr, leadAccepted: !!i.leadAccepted });
    return {
      ...summarize({ ...g, layers }, its), text: g.text, planCost: g.planCost,
      batchesDetail: layers.map((l) => l.map((id) => byId.get(id)).filter((x): x is GoalIssue => !!x).map(pick)),
      files: goalFiles({ ...g, layers }, its),
    };
  }
  /** 暂停：不再开始新单（进行中的做完）；继续：把等着的单接着开始；取消：没开始的单都取消 */
  async setGoalState(id: string, state: Goal["state"]) {
    if (id.startsWith("parent-")) throw new WorkError("按父单归出来的目标不能暂停或取消，请对父单或子单单独操作");
    const g = this.store.docGet<Goal>("goals", id);
    if (!g) throw new WorkError("目标不存在");
    if (!["active", "paused", "canceled"].includes(state)) throw new WorkError("状态不对");
    g.state = state;
    this.store.docPut("goals", g.id, g);
    const its = g.issueIds.map((x) => this.getIssue(x)).filter((x): x is Issue => !!x);
    if (state === "canceled") {
      for (const i of its) if ((i.status === "todo" || i.status === "backlog") && !this.activeRun(i.id)) await this.update(i.id, { status: "canceled", reason: "目标已取消" }).catch(() => null);
    }
    if (state === "active") {
      for (const i of its) if (i.status === "todo" && i.assignee && !this.activeRun(i.id) && !this.depsPending(i).length) void this.startRun(i, "目标继续").catch(() => null);
    }
    this.emit("issue");
    return this.goal(id);
  }
  protected goalPaused(i: Issue): boolean {
    if (!i.goalId) return false;
    return this.store.docGet<Goal>("goals", i.goalId)?.state === "paused";
  }
  /**
   * 目标拆单：在项目仓库的专用工作目录里，让拆单智能体（planner，没有就用 architect）读代码后把目标拆成工作项，
   * Hub 按规则校验（文件重叠、依赖、检查方式、单张大小），不合格带着问题重拆，最多重拆两次。
   * 返回计划和校验结果；重拆两次仍不合格的，errors 非空，交给人在卡片上决定。
   */
  async breakdown(projectId: string, goal: string): Promise<{ items: (PlanItem & { description: string; warnings: string[] })[]; layers: number[][]; errors: string[]; attempts: number; cost: number; agent: string }> {
    const p = this.proj(projectId);
    if (!p) throw new WorkError("项目不存在");
    if (!p.repo) throw new WorkError("项目还没有绑定仓库，拆单要先读代码");
    const who = this.store.getAgent("planner") ? "planner" : this.store.getAgent("architect") ? "architect" : null;
    if (!who) throw new WorkError("没有拆单智能体（需要 planner 或 architect）");
    return this.withDir(projectId, "PLAN", () => this.breakdownIn(p, who, goal));
  }
  protected async breakdownIn(p: Project, who: string, goal: string): Promise<Awaited<ReturnType<WorkGoals["breakdown"]>>> {
    const projectId = p.id;
    const dir = this.simulate ? "" : await this.workspace.prepare(p, "PLAN");
    // 目录可能是上次拆单留下的：重置到刚取下来的基线，读到的是最新代码
    if (dir) await this.workspace.runIn(dir, `git reset -q --hard origin/${baseOf(p)} && git clean -qfd`, 60_000);
    const knowledge = this.settings.knowledge(projectId).filter((k) => k.on).map((k) => `- [${k.kind}] ${k.text}`).join("\n");
    const exists = dir ? (f: string) => existsSync(join(dir, f)) : undefined;
    let input = breakdownPrompt({ project: p.name, repo: p.repo?.fullName ?? "", dir, base: baseOf(p), goal, knowledge, testCmd: deliveryOf(p).testCmd?.trim() });
    let cost = 0, attempts = 0;
    let plan: ReturnType<typeof parsePlan> = null;
    let check = { errors: ["拆单智能体没有交回计划"], warnings: {} as Record<number, string[]> };
    for (; attempts < 3; ) {
      attempts++;
      const r = await this.runtime.callAgent(who, input, { timeoutMs: 30 * 60_000, priority: 1 })
        .catch((e) => ({ taskId: "", status: "failed", result: null as string | null, error: (e as Error).message }));
      cost += r.taskId ? this.store.getTask(r.taskId)?.cost ?? 0 : 0;
      const got = parsePlan(r.result ?? "");
      if (!got) {
        check = { errors: [r.status === "completed" ? "没有交回可解析的 json 计划" : `拆单运行失败：${(r.error ?? r.status).slice(0, 200)}`], warnings: {} };
        if (r.status !== "completed") break;
        input = retryPrompt(r.result ?? "", check.errors);
        continue;
      }
      plan = got;
      check = validatePlan(got.items, exists);
      if (!check.errors.length) break;
      input = retryPrompt(got.raw, check.errors);
    }
    const items = (plan?.items ?? []).map((x, k) => ({ ...x, description: planDescription(x), warnings: check.warnings[k + 1] ?? [] }));
    this.store.docPut("autolog", `breakdown-${Date.now()}`, { id: `breakdown-${Date.now()}`, at: now(), kind: "breakdown", projectId, goal: goal.slice(0, 500), items: items.length, attempts, errors: check.errors, cost });
    return { items, layers: planLayers(items), errors: check.errors, attempts, cost, agent: who };
  }
}
