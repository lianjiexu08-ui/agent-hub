/**
 * 哨兵重启阶段 = 先取消旧运行、立刻开新的。旧运行的收尾不能拿开始前的旧快照写回去，
 * 否则工作项会一边跑着一边显示「待办」，而且没有进行中的阶段，智能体汇报时会被拒。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";
import { Runtime } from "../src/runtime.ts";
import { Settings } from "../src/settings.ts";
import { Notifier } from "../src/notify.ts";
import { GitHub } from "../src/github.ts";
import { Linear } from "../src/linear.ts";
import { Workspace } from "../src/workspace.ts";
import { Work } from "../src/work.ts";
import { simulatedLLM } from "../src/simulate.ts";
import { AgentSchema } from "../src/types.ts";

function setup() {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "d" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5000, 6000] }), { maxConcurrency: 2, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace("/tmp/agent-hub-race-ws", () => null), simulate: true });
  return { store, work, runtime };
}

test("旧运行的收尾赶上了新一轮：不把状态写回待办、不清空阶段", async () => {
  const { store, work, runtime } = setup();
  const p = work.saveProject({ name: "演示", key: "RC" });
  const v = await work.create({ projectId: p.id, title: "做个功能", status: "backlog" });
  const i = work.find(v.key);
  Object.assign(i, { status: "in_progress", assignee: "developer", cycle: 1, phase: "do", phases: [{ phase: "do", result: "active", cycle: 1, startedAt: "", endedAt: null }] });
  store.docPut("issues", i.id, i);
  const old = runtime.submit("developer", "旧运行", { source: "issue", issueId: i.id });
  const stale = work.find(v.key); // 收尾函数手里的旧快照

  // 新一轮已经开始：状态与阶段都是新的
  const fresh = work.find(v.key);
  fresh.phases.push({ phase: "do", result: "active", cycle: 1, startedAt: "", endedAt: null } as never);
  fresh.status = "in_progress";
  store.docPut("issues", fresh.id, fresh);
  const fresher = runtime.submit("developer", "新运行", { source: "issue", issueId: i.id });
  runtime.cancel(old.id);

  await work["onRunFinished"]({ ...store.getTask(old.id)!, status: "cancelled" });
  const after = work.find(v.key);
  assert.equal(after.status, "in_progress", "状态不能被旧快照写回待办");
  assert.ok(after.phases.some((r: { result: string }) => r.result === "active"), "还有进行中的阶段，智能体汇报不会被拒");
  void stale; void fresher;
  work.pauseStarts = true;
  for (const t of store.listTasks({})) runtime.cancel(t.id);
});

test("自愈：在跑却显示待办、没有进行中阶段的，按实际在跑的运行修回去", async () => {
  const { store, work, runtime } = setup();
  const p = work.saveProject({ name: "演示", key: "RH" });
  const v = await work.create({ projectId: p.id, title: "做个功能", status: "backlog" });
  const i = work.find(v.key);
  Object.assign(i, { status: "todo", assignee: "developer", cycle: 1, phase: null, resumeFrom: "do", phases: [{ phase: "do", result: "cancelled", cycle: 1, startedAt: "", endedAt: "" }] });
  store.docPut("issues", i.id, i);
  runtime.submit("developer", "还在跑", { source: "issue", issueId: i.id });

  assert.equal(work.healActiveRuns(), 1);
  const after = work.find(v.key);
  assert.equal(after.status, "in_progress");
  assert.equal(after.phases.at(-1)!.phase, "do");
  assert.equal(after.phases.at(-1)!.result, "active");
  assert.equal(work.healActiveRuns(), 0, "修过一次就不再重复改");
  work.pauseStarts = true;
  for (const t of store.listTasks({})) runtime.cancel(t.id);
});
