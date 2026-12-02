/**
 * 目标：拆分计划建出来的一组工作项。按批挂上、汇总进度 / 花费 / 用时 / 一次通过率、
 * 文件对照（范围外、撞车）、暂停与取消。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";
import { Runtime } from "../src/runtime.ts";
import { Settings } from "../src/settings.ts";
import { Notifier } from "../src/notify.ts";
import { GitHub } from "../src/github.ts";
import { Linear } from "../src/linear.ts";
import { Workspace } from "../src/workspace.ts";
import { Work } from "../src/work.ts";
import { QA } from "../src/qa.ts";
import { simulatedLLM } from "../src/simulate.ts";
import { AgentSchema } from "../src/types.ts";
import { goalFiles, summarize, type Goal, type GoalIssue } from "../src/goals.ts";
import { tmpWs } from "./helpers.ts";

const qas: QA[] = [];
after(() => qas.forEach((q) => q.stop()));
function setup() {
  const store = new Store(":memory:");
  for (const name of ["developer", "tester"]) store.upsertAgent(AgentSchema.parse({ name, description: name }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5, 15], reviewFailRate: 0 }), { maxConcurrency: 8, maxDepth: 3, maxHops: 3 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(tmpWs(), () => null), simulate: true });
  const qa = new QA(store, runtime, settings, (id) => work.proj(id), true, { stepMs: 2 });
  work.qa = qa; qas.push(qa);
  const p = work.saveProject({ name: "演示", key: "GL" });
  return { store, runtime, work, p };
}

test("建目标、逐张挂上：按计划里的批次分组；标题取目标原文第一行", async () => {
  const s = setup();
  const g = s.work.createGoal({ projectId: s.p.id, text: "（来自拆单）\n工单列表支持按状态筛选\n导出也要带上状态", planLayers: [[1], [2, 3]], planCost: 0.5 });
  assert.equal(g.title, "工单列表支持按状态筛选");
  const keys: string[] = [];
  for (const n of [1, 2, 3]) keys.push((await s.work.create({ projectId: s.p.id, title: `单 ${n}`, status: "backlog", goal: { id: g.id, index: n } })).key);
  const d = s.work.goal(g.id);
  assert.deepEqual(d.batchesDetail.map((l) => l.map((x) => x.key)), [[keys[0]], [keys[1], keys[2]]]);
  assert.equal(d.total, 3);
  assert.equal(d.batch, 1);
  assert.equal(s.work.find(keys[0]).goalId, g.id);
  assert.equal(s.work.goals().length, 1);
});

test("汇总：做完几张、在第几批、花费含拆单、一次通过率、冲突次数、验收标准通过几条", () => {
  const ph = (r = "pass") => ({ phase: "do", result: r, startedAt: "2026-12-01T00:00:00Z", endedAt: "2026-12-01T01:00:00Z" });
  const issue = (o: Partial<GoalIssue> & { id: number }): GoalIssue => ({ key: `K-${o.id}`, title: "", status: "in_progress", phase: "do", cycle: 1, cost: 1, phases: [ph()], pr: null, ...o });
  const g: Goal = { id: "g", projectId: "p", title: "t", text: "", layers: [[1], [2, 3]], issueIds: [1, 2, 3], createdAt: "", createdBy: "", state: "active", planCost: 0.5 };
  const its = [
    issue({ id: 1, status: "done", pr: { state: "merged", mergedAt: "2026-12-01T02:00:00Z" }, checks: [{ text: "a", check: "cmd" }], checkResults: [{ status: "pass" }] }),
    issue({ id: 2, status: "in_review", pr: { state: "merged" }, cycle: 2, mergeFixes: 1 }),
    issue({ id: 3, wait: { to: "human", reason: "改了 .github" } }),
  ];
  const x = summarize(g, its);
  assert.equal(x.done, 2);
  assert.equal(x.batch, 2);
  assert.equal(x.cost, 3.5);
  assert.equal(x.firstPass, 0.5);
  assert.equal(x.conflicts, 1);
  assert.deepEqual(x.needYou, [{ key: "K-3", reason: "改了 .github" }]);
  assert.deepEqual(x.checks, { pass: 1, total: 1 });
  assert.equal(x.status, "active");
  assert.equal(summarize(g, its.map((i) => ({ ...i, status: "done" }))).status, "done");
});

test("文件对照：范围外的改动、同一批两张单改了同一个文件", () => {
  const g: Goal = { id: "g", projectId: "p", title: "t", text: "", layers: [[1, 2], [3]], issueIds: [1, 2, 3], createdAt: "", createdBy: "", state: "active", planCost: 0 };
  const base = { title: "", status: "in_progress", phase: "do", cycle: 1, cost: 0, phases: [], pr: null };
  const files = goalFiles(g, [
    { ...base, id: 1, key: "A", scope: { modify: ["src/a.ts"], add: [] }, changedFiles: ["src/a.ts", "src/shared.ts"] },
    { ...base, id: 2, key: "B", scope: { modify: ["src/b.ts"], add: [] }, changedFiles: ["src/b.ts", "src/shared.ts"] },
    { ...base, id: 3, key: "C", scope: { modify: ["src/a.ts"], add: [] }, changedFiles: ["src/a.ts"] },
  ]);
  const shared = files.find((f) => f.file === "src/shared.ts")!;
  assert.equal(shared.clash, true, "A、B 同一批同时开发，都改了它");
  assert.deepEqual(shared.outOfScope.sort(), ["A", "B"]);
  assert.equal(files.find((f) => f.file === "src/a.ts")!.clash, false, "A 和 C 先后做，不算撞车");
  assert.equal(files[0].file, "src/shared.ts", "撞车的排在最前");
});

test("暂停：不再开始新单，交接显示目标已暂停；继续后开始；取消：没开始的单都取消", async () => {
  const s = setup();
  const g = s.work.createGoal({ projectId: s.p.id, text: "目标", planLayers: [[1], [2]] });
  const a = await s.work.create({ projectId: s.p.id, title: "单 1", status: "backlog", goal: { id: g.id, index: 1 } });
  const b = await s.work.create({ projectId: s.p.id, title: "单 2", status: "backlog", goal: { id: g.id, index: 2 } });
  await s.work.setGoalState(g.id, "paused");
  await s.work.update(a.key, { status: "todo", assignee: "developer" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.work.find(a.key).status, "todo", "暂停中不开始");
  assert.equal(s.work.view(s.work.find(a.key)).wait?.code, "goal-paused");
  s.work.pauseStarts = false;
  await s.work.setGoalState(g.id, "active");
  await new Promise((r) => setTimeout(r, 30));
  assert.notEqual(s.work.find(a.key).status, "todo", "继续后开始了");
  await s.work.setGoalState(g.id, "canceled");
  assert.equal(s.work.find(b.key).status, "canceled");
  assert.equal(s.work.goals().length, 0, "已取消的目标默认不列出");
  assert.equal(s.work.goals(undefined, { all: true }).length, 1);
  for (const t of s.store.listTasks({})) s.runtime.cancel(t.id);
});
