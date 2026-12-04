import { test } from "node:test";
import assert from "node:assert/strict";
import { parseProjectAnalysis } from "../src/project-analysis.ts";
import { setupWork } from "./helpers.ts";
import { setTimeout as delay } from "node:timers/promises";

const cards = [
  { id: 1, key: "APP-1", hubKey: "APP-1", title: "基础模型", status: "todo", parentId: null, dependsOn: [] },
  { id: 2, key: "APP-2", hubKey: "APP-2", title: "页面", status: "backlog", parentId: null, dependsOn: [1] },
  { id: 3, key: "APP-3", hubKey: "APP-3", title: "待定项", status: "backlog", parentId: null, dependsOn: [] },
];

test("项目分析覆盖所有 Issue，合并现有依赖并按拓扑排序", () => {
  const out = parseProjectAnalysis(JSON.stringify({
    summary: "先打基础，再做页面",
    goals: [
      { id: "ui", title: "页面交付", reason: "用户可见结果", issue_keys: ["APP-2"] },
      { id: "base", title: "基础能力", reason: "共享数据结构", issue_keys: ["APP-1"] },
    ],
  }), cards);
  assert.deepEqual(out.goals.map(g => g.title), ["基础能力", "页面交付"]);
  assert.deepEqual(out.goals[1].dependsOn, ["base"]);
  assert.deepEqual(out.unassigned.map(x => x.issueId), [3]);
  assert.equal(out.summary, "先打基础，再做页面");
});

test("未知、重复分配和循环目标依赖会被拒绝", () => {
  assert.throws(() => parseProjectAnalysis(JSON.stringify({ goals: [{ id: "a", title: "A", issue_keys: ["NOPE"] }] }), cards), /NOPE/);
  assert.throws(() => parseProjectAnalysis(JSON.stringify({ goals: [
    { id: "a", title: "A", issue_keys: ["APP-1"], depends_on: ["b"] },
    { id: "b", title: "B", issue_keys: ["APP-2"], depends_on: ["a"] },
  ] }), cards), /循环/);
});

async function workFixture() {
  const f = setupWork({ agents: ["developer", "planner"], simulate: true });
  const p = f.work.saveProject({ name: "完整项目", key: "PA" });
  const a = await f.work.create({ projectId: p.id, title: "基础能力", description: "统一数据模型", status: "backlog" });
  const b = await f.work.create({ projectId: p.id, title: "页面交付", description: "展示分析结果", status: "todo", dependsOn: [a.id] });
  return { ...f, p, a, b };
}

const answer = (a: number, b: number) => JSON.stringify({ summary: "分两步交付", goals: [
  { id: "base", title: "基础能力", reason: "先做共享模型", issue_keys: ["PA-1"] },
  { id: "ui", title: "页面交付", reason: "依赖基础模型", issue_keys: ["PA-2"], depends_on: ["base"] },
] });

test("后台分析保存目标树但不修改工作项，重复点击复用在途分析", async () => {
  const f = await workFixture();
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  f.runtime.callAgent = async () => {
    calls++; await gate;
    return { taskId: "analysis-task", status: "completed", result: answer(f.a.id, f.b.id), error: null, timedOut: false };
  };
  const first = f.work.analyzeProject(f.p.id);
  const second = f.work.analyzeProject(f.p.id);
  assert.equal(first.id, second.id);
  assert.equal(first.status, "running");
  release();
  for (let n = 0; n < 100 && f.work.projectAnalysis(f.p.id)?.status === "running"; n++) await delay(5);
  const out = f.work.projectAnalysis(f.p.id)!;
  assert.equal(out.status, "done");
  assert.equal(out.goals.length, 2);
  assert.equal(out.goals[0].issueIds[0], f.a.id);
  assert.equal(out.goals[1].issueIds[0], f.b.id);
  assert.equal(calls, 1);
  assert.equal(f.work.find(f.a.id).status, "backlog");
  assert.equal(f.work.find(f.b.id).status, "todo");
});

test("分析失败保留错误，可重新发起，不写半成品目标树", async () => {
  const f = await workFixture();
  f.runtime.callAgent = async () => ({ taskId: "bad", status: "completed", result: "不是 JSON", error: null, timedOut: false });
  f.work.analyzeProject(f.p.id);
  for (let n = 0; n < 100 && f.work.projectAnalysis(f.p.id)?.status === "running"; n++) await delay(5);
  const failed = f.work.projectAnalysis(f.p.id)!;
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /JSON|格式|解析/);
  assert.deepEqual(failed.goals, []);
  assert.equal(f.work.find(f.a.id).status, "backlog");
});

test("父单已完成或已取消时，未完成子单仍能生成分析", async () => {
  // Arrange：父单不进入本次未完成集合，但子单仍保留 parentId。
  const f = await workFixture();
  await f.work.update(f.b.id, { parent: f.a.key });
  await f.work.update(f.a.id, { status: "done" });
  f.runtime.callAgent = async () => ({
    taskId: "analysis-with-done-parent", status: "completed", error: null, timedOut: false,
    result: JSON.stringify({ summary: "只分析当前子单", goals: [{ id: "current", title: "当前子单", issue_keys: [f.work.key(f.b)], depends_on: [] }] }),
  });

  // Act
  f.work.analyzeProject(f.p.id);
  for (let n = 0; n < 100 && f.work.projectAnalysis(f.p.id)?.status === "running"; n++) await delay(5);

  // Assert
  const out = f.work.projectAnalysis(f.p.id)!;
  assert.equal(out.status, "done", out.error ?? "");
  assert.deepEqual(out.goals[0].issueIds, [f.b.id]);
  assert.equal(out.unassigned.length, 0);
});
