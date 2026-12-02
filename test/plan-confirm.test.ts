import { test } from "node:test";
import assert from "node:assert/strict";
import { setupWork } from "./helpers.ts";
import { Assistant } from "../src/assistant.ts";
import { simulatedLLM } from "../src/simulate.ts";

function setup() {
  const { work, runtime, store, settings } = setupWork({ simulate: true });
  const p = work.saveProject({ name: "计划", key: "PL" });
  const make = () => new Assistant(store, runtime, work, settings, simulatedLLM, true);
  const card = { type: "plan" as const, projectId: p.id, items: [{ title: "基础", on: true }, { title: "界面", dependsOn: [1], on: true }] };
  return { work, store, make, card };
}
test("聊天截断和清空后仍可编辑、确认；并发和响应丢失重试得到同一回执", async () => {
  const { work, make, card } = setup(); const a = make();
  a.append({ role: "ai", text: "拆单", card });
  const id = a.conversation()[0].card!.planId;
  for (let i = 0; i < 81; i++) a.post("消息");
  assert.equal(a.conversation().some((m) => m.card), false);
  a.clear(); make();
  const changed = card.items.map((x) => ({ ...x, title: x.title + "项" }));
  work.editPlan(id, { items: changed });
  const [one, two] = await Promise.all([work.confirmPlan(id), work.confirmPlan(id)]);
  assert.deepEqual(two, one); assert.deepEqual(await work.confirmPlan(id), one);
  assert.equal(work.pendingPlans().length, 0); assert.equal(work.goals().length, 1);
  assert.equal(work.list().length, 2);
  const base = work.find(one.created[0]); assert.equal(base.title, "基础项");
  assert.deepEqual(work.find(one.created[1]).dependsOn, [base.id]);
});
test("第二项失败时整批回滚，包括编号和目标；修正后可重试", async () => {
  const { work, make, card } = setup(); const a = make(); a.append({ role: "ai", text: "", card });
  const id = work.pendingPlans()[0].id;
  const bad = card.items.map((x, n) => ({ ...x, assignee: n ? "不存在" : null }));
  await assert.rejects(work.confirmPlan(id, { items: bad }), /不存在/);
  assert.equal(work.goals().length, 0); assert.equal(work.list().length, 0); assert.equal(work.pendingPlans().length, 1);
  const r = await work.confirmPlan(id); assert.deepEqual(r.created, ["PL-1", "PL-2"]);
});
test("升级时将遗留的半完成卡片迁移一次，沿用已有目标和单", async () => {
  const { work, store, make, card } = setup();
  const goal = work.createGoal({ projectId: card.projectId, planLayers: [[1],[2]] });
  const first = await work.create({ projectId: card.projectId, title: "基础", goal: { id: goal.id, index: 1 } });
  store.docPut("butler", "conv", { msgs: [{ at: "2026-01-01T00:00:00Z", text: "", role: "ai", card: { ...card, goalId: goal.id, items: [{ ...card.items[0], createdKey: first.key }, card.items[1]] } }] });
  make(); make(); assert.equal(work.pendingPlans().length, 1);
  const r = await work.confirmPlan(work.pendingPlans()[0].id);
  assert.equal(r.goalId, goal.id); assert.equal(r.created[0], first.key); assert.equal(work.list().length, 2);
});
