import { test } from "node:test";
import assert from "node:assert/strict";
import { setupWork } from "./helpers.ts";

async function fixture() {
  const f = setupWork({ agents: ["developer"], simulate: true });
  const p = f.work.saveProject({ name: "蓝图应用", key: "AP" });
  const a = await f.work.create({ projectId: p.id, title: "共享基础", status: "backlog" });
  const b = await f.work.create({ projectId: p.id, title: "页面交付", status: "todo", dependsOn: [a.id] });
  const c = await f.work.create({ projectId: p.id, title: "交互验收", status: "backlog", dependsOn: [b.id] });
  const analysis = {
    id: "pa_apply", projectId: p.id, status: "done" as const, summary: "先基础后页面", startedAt: new Date().toISOString(),
    goals: [
      { id: "base", title: "共享基础", reason: "先统一口径", issueIds: [a.id], dependsOn: [], order: 1 },
      { id: "ui", title: "页面交付", reason: "使用共享口径", issueIds: [b.id, c.id], dependsOn: ["base"], order: 2 },
    ], unassigned: [], duplicates: [], warnings: [],
  };
  f.store.docPut("project_analyses", p.id, analysis);
  return { ...f, p, a, b, c, analysis };
}

test("应用蓝图幂等挂接现有 Issue，保留目标依赖且不自动开工", async () => {
  const f = await fixture();
  const before = f.store.listTasks({}).length;
  const first = await f.work.applyProjectAnalysis(f.p.id, f.analysis.id);
  const second = await f.work.applyProjectAnalysis(f.p.id, f.analysis.id);
  assert.deepEqual(second, first);
  assert.equal(first.goalIds.length, 2);
  assert.equal(f.work.find(f.a.id).goalId, first.goalIds[0]);
  assert.equal(f.work.find(f.b.id).goalId, first.goalIds[1]);
  assert.equal(f.work.find(f.b.id).status, "todo");
  assert.deepEqual(f.work.find(f.b.id).dependsOn, [f.a.id]);
  assert.equal(f.store.listTasks({}).length, before, "应用蓝图不能启动智能体");
  const goals = f.work.goals(f.p.id, { all: true });
  assert.equal(goals.length, 2);
  const detail = f.work.goal(first.goalIds[1]);
  assert.deepEqual(detail.dependsOn, [first.goalIds[0]]);
  assert.deepEqual(detail.batchesDetail.map((l: { id: number; key: string }[]) => l.map(i => i.id)), [[f.b.id], [f.c.id]], "Goal 内按真实依赖分批");
  assert.equal(f.work["goalPaused"](f.work.find(f.b.id)), true, "前置目标未完成时不能开工");
  await f.work.update(f.a.id, { status: "done" });
  assert.equal(f.work["goalPaused"](f.work.find(f.b.id)), false);
});

test("已有归属冲突时整批回滚，不留下部分 Goal 或 Issue 修改", async () => {
  const f = await fixture();
  const existing = f.work.createGoal({ projectId: f.p.id, title: "既有目标" });
  await f.work.update(f.b.id, { status: "todo" });
  const current = f.work.find(f.b.id);
  current.goalId = existing.id;
  f.work["save"](current);
  await assert.rejects(f.work.applyProjectAnalysis(f.p.id, f.analysis.id), /已属于|其他目标/);
  assert.equal(f.work.goals(f.p.id, { all: true }).length, 1);
  assert.equal(f.work.find(f.a.id).goalId, undefined);
  assert.equal(f.work.find(f.b.id).goalId, existing.id);
  assert.equal(f.work.projectAnalysis(f.p.id)?.appliedAt, undefined);
});

test("失败、过期项目或不匹配的快照不能应用", async () => {
  const f = await fixture();
  await assert.rejects(f.work.applyProjectAnalysis(f.p.id, "pa_missing"), /不存在|已完成/);
  f.store.docPut("project_analyses", f.p.id, { ...f.analysis, status: "failed" });
  await assert.rejects(f.work.applyProjectAnalysis(f.p.id, f.analysis.id), /成功|完成/);
});
