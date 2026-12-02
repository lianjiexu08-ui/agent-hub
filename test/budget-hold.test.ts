/**
 * 预算熔断：停在哪就等在哪——记住当前阶段，恢复后接着做；等待期间不被哨兵反复「自动重试」刷屏。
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
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5000, 6000] }), { maxConcurrency: 1, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace("/tmp/agent-hub-budget-ws", () => null), simulate: true });
  return { store, work, settings, runtime };
}

test("预算用完：停在当前阶段等恢复，不重来一轮；哨兵不再反复宣布自动重试", async () => {
  const { store, work, settings } = setup();
  const p = work.saveProject({ name: "演示", key: "BG" });
  const v = await work.create({ projectId: p.id, title: "做一个功能", status: "backlog" });
  const i = work.find(v.key);
  // 它已经做到「执行」阶段，上一轮因故中断
  Object.assign(i, { status: "todo", assignee: "developer", cycle: 1, phase: "do", resumeFrom: null, phases: [{ phase: "understand", result: "pass", cycle: 1, startedAt: "", endedAt: "" }, { phase: "plan", result: "pass", cycle: 1, startedAt: "", endedAt: "" }, { phase: "do", result: "active", cycle: 1, startedAt: "", endedAt: null }] });
  store.docPut("issues", i.id, i);
  // 它已经花掉 $12，超过单项上限 $10
  const t = store.insertTask({ id: "t1", agent: "developer", input: "x", status: "completed", result: null, error: null, parentId: null, rootId: "t1", depth: 0, hops: 0, source: "issue", issueId: i.id, priority: 0 } as never);
  store.updateTask(t.id, { cost: 12 });
  settings.patch({ budget: { ...settings.get().budget, perIssue: 10 } } as never);

  assert.equal(await work.retryFailed(v.key), false, "预算挡着时哨兵不重试");
  const quiet = work.detail(v.key).activity.filter((a: { body: string }) => /自动重试/.test(a.body));
  assert.equal(quiet.length, 0, "也不留『自动重试』的评论");

  assert.equal(await work["startRun"](work.find(v.key), "测试"), null, "开不起来");
  const held = work.find(v.key);
  assert.equal(held.hold?.kind, "budget");
  assert.equal(held.resumeFrom, "do", "记下停在哪个阶段");
  assert.equal(held.cycle, 1, "轮次不变");
  assert.match(work.detail(v.key).activity.map((a: { body: string }) => a.body).join("\n"), /预算熔断/);
  assert.equal(work.list().find((x: { key: string }) => x.key === v.key)!.live?.text, "预算熔断", "界面上显示在等预算");

  // 再撞一次：不重复评论
  await work["startRun"](work.find(v.key), "测试");
  assert.equal(work.detail(v.key).activity.filter((a: { body: string }) => /预算熔断/.test(a.body)).length, 1);

  // 预算调高：从「执行」接着做，不回到「需求理解」、不新开一轮
  settings.patch({ budget: { ...settings.get().budget, perIssue: 100 } } as never);
  assert.equal(await work.resumeBudgetHeld(), 1);
  const back = work.find(v.key);
  assert.equal(back.cycle, 1, "没有新开一轮");
  assert.equal(back.phases.at(-1)!.phase, "do", "接着做「执行」");
  assert.notEqual(back.hold?.kind, "budget");
  work.pauseStarts = true;
  for (const t of store.listTasks({})) work["runtime"].cancel(t.id);
});
