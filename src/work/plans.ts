import { randomUUID } from "node:crypto";
import { planLayers } from "../breakdown.ts";
import { WorkGoals } from "./goals.ts";
import { WorkError, type IssueInput } from "./core.ts";

type Item = Pick<IssueInput, "title" | "description" | "priority" | "assignee" | "labels" | "scope" | "checks" | "size"> & { on: boolean; dependsOn?: number[]; createdKey?: string };
export type PlanCard = { type: "plan"; projectId: string; items: Item[]; layers?: number[][]; breakdown?: { goal: string; cost: number }; startNow?: boolean; note?: string; created?: string[] | false; goalId?: string; planId?: string };
type Draft = { id: string; at: string; card: PlanCard };
type Receipt = { goalId: string; created: string[] };

/** 项目计划不依赖管家记录的保留期限。确认回执永久按 planId 去重。 */
export abstract class WorkPlans extends WorkGoals {
  registerPlan(card: PlanCard, at: string) {
    const id = randomUUID();
    this.store.docPut("planDrafts", id, { id, at, card: { ...card, planId: id } });
    return id;
  }
  pendingPlans() { return this.store.docList<Draft>("planDrafts").reverse(); }
  planReceipt(id: string) { return this.store.docGet<Receipt>("planReceipts", id); }
  planDraft(id: string) { return this.store.docGet<Draft>("planDrafts", id); }
  private editedPlan(id: string, edit?: Partial<PlanCard>) {
    const draft = this.planDraft(id);
    if (!draft) throw new WorkError("计划不存在或已确认");
    const c = draft.card;
    if (!edit) return draft;
    // 不接受客户端传来的 goalId、createdKey、依赖和检查清单：这些不是可编辑字段。
    if (edit.items && edit.items.length !== c.items.length) throw new WorkError("计划项数已变化，请刷新");
    if (edit.projectId && edit.projectId !== c.projectId) {
      if (c.goalId || !this.proj(edit.projectId)) throw new WorkError("不能切换目标项目");
      c.projectId = edit.projectId;
    }
    c.startNow = edit.startNow ?? c.startNow;
    c.note = edit.note ?? c.note;
    edit.items?.forEach((v, n) => {
      const x = c.items[n];
      if (!x.createdKey) Object.assign(x, { on: v.on, title: v.title, description: v.description, priority: v.priority, assignee: v.assignee });
    });
    return draft;
  }
  editPlan(id: string, edit: Partial<PlanCard>) {
    if (this.planReceipt(id)) return;
    this.store.docPut("planDrafts", id, this.editedPlan(id, edit));
    this.emit("plan");
  }
  async confirmPlan(id: string, edit?: Partial<PlanCard>): Promise<Receipt> {
    const jobs: { id: number; input: IssueInput }[] = [];
    let receipt: Receipt;
    // 不跨 await 持锁。目标、全部本地工作项、依赖和回执要么一起提交，要么全部回滚。
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.planReceipt(id);
      if (previous) { this.store.db.exec("COMMIT"); return previous; }
      const { card: c } = this.editedPlan(id, edit);
      const p = this.proj(c.projectId);
      if (!p) throw new WorkError("项目已不存在");
      const selected = c.items.filter((x) => x.on && x.title.trim());
      if (!selected.length) throw new WorkError("请至少选中一张有标题的工作项");
      const goal = c.goalId ? this.store.docGet<{ id: string; projectId: string }>("goals", c.goalId) : this.createGoal({ projectId: p.id, text: c.breakdown?.goal,
        title: c.breakdown ? undefined : selected[0].title + (selected.length > 1 ? ` 等 ${selected.length} 项` : ""), planCost: c.breakdown?.cost,
        planLayers: c.layers?.length ? c.layers : planLayers(c.items.map((x) => ({ dependsOn: x.dependsOn ?? [] }))) });
      if (!goal || goal.projectId !== p.id) throw new WorkError("计划关联的目标不存在或项目不匹配");
      const ids = new Map<number, number>();
      const created: string[] = [];
      for (const [n, x] of c.items.entries()) {
        if (!x.on || !x.title.trim()) continue;
        const input: IssueInput = { projectId: p.id, title: x.title, description: x.description, status: c.startNow ? undefined : "backlog", assignee: x.assignee, priority: x.priority, labels: x.labels,
          checks: x.checks, scope: x.scope, size: x.size, dependsOn: (x.dependsOn ?? []).flatMap((d) => ids.has(d) ? [ids.get(d)!] : []), goal: { id: goal.id, index: n + 1 },
          github: !!p.repo && p.sync.pushNew, linear: !!p.linear && ["two_way", "push"].includes(p.linear.mode) && p.linear.pushNew };
        // 升级前由浏览器部分创建过的计划沿用已记录的工作项。
        const i = x.createdKey ? this.find(x.createdKey) : this.insertIssue(input);
        if (i.goalId !== goal.id) throw new WorkError("计划项与已创建的工作项不匹配");
        if (!x.createdKey) jobs.push({ id: i.id, input });
        ids.set(n + 1, i.id); created.push(this.key(i));
      }
      receipt = { goalId: goal.id, created };
      this.store.docPut("planReceipts", id, receipt);
      this.store.docDelete("planDrafts", id);
      this.store.db.exec("COMMIT");
    } catch (e) { this.store.db.exec("ROLLBACK"); this.invalidate(); throw e; }
    this.emit("plan");
    for (const job of jobs) await this.finishCreate(this.find(job.id), job.input);
    return receipt;
  }
}
