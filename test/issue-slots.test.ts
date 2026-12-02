/**
 * 同时进行中的工作项上限：每张单都会拉起开发服务与测试，开太多会把机器拖到换页。
 * 超过上限的排队等名额，有单结束就自动开始；做到一半的单续跑不占新名额。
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

async function setup(limit: number) {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "d" }));
  const settings = new Settings(store);
  settings.patch({ concurrency: { ...settings.get().concurrency, issues: limit } } as never);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [8000, 9000] }), { maxConcurrency: 8, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace("/tmp/agent-hub-slot-ws", () => null), simulate: true });
  const p = work.saveProject({ name: "演示", key: "SL" });
  const keys: string[] = [];
  for (let n = 0; n < 4; n++) {
    const v = await work.create({ projectId: p.id, title: `活 ${n}`, status: "backlog" });
    const i = work.find(v.key);
    Object.assign(i, { status: "todo", assignee: "developer" });
    store.docPut("issues", i.id, i);
    keys.push(v.key);
  }
  return { store, work, runtime, keys };
}

test("超过上限的排队等名额；有单结束就自动放行", async () => {
  const { store, work, runtime, keys } = await setup(2);
  for (const k of keys) await work["startRun"](work.find(k), "测试");
  assert.equal(work.activeIssues().length, 2, "同时只开 2 个");
  const queued = keys.filter((k) => work.find(k).hold?.kind === "slot");
  assert.equal(queued.length, 2, "其余排队");
  assert.equal(work.list().find((x: { key: string }) => x.key === queued[0])!.live?.text, "等名额");
  assert.match(work.detail(queued[0]).activity.map((a: { body: string }) => a.body).join("\n"), /排队等名额/);

  // 一个跑完，放行一个
  const running = keys.find((k) => work.find(k).hold?.kind !== "slot")!;
  runtime.cancel(store.listTasks({ issueId: work.find(running).id, limit: 10 })[0].id);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(await work.startQueued(), 1, "空出一个名额就放行一个");
  assert.equal(work.activeIssues().length, 2, "仍然不超过上限");

  work.pauseStarts = true;
  for (const t of store.listTasks({})) runtime.cancel(t.id);
});

test("续跑不占新名额：做到一半的单不会被卡在外面", async () => {
  const { store, work, runtime, keys } = await setup(1);
  await work["startRun"](work.find(keys[0]), "测试");
  assert.equal(work.activeIssues().length, 1);
  // 另一张单已经在进行中（比如网络中断后要续跑）：照样能继续
  const i = work.find(keys[1]);
  Object.assign(i, { status: "in_progress", phase: "do", cycle: 1, phases: [{ phase: "do", result: "active", cycle: 1, startedAt: "", endedAt: null }] });
  store.docPut("issues", i.id, i);
  assert.ok(await work["startRun"](work.find(keys[1]), "网络重试", { resume: true }), "续跑放行");
  assert.notEqual(work.find(keys[1]).hold?.kind, "slot");

  work.pauseStarts = true;
  for (const t of store.listTasks({})) runtime.cancel(t.id);
});

test("名额空出时先放行快做完的（代码已交付过、阶段走得多的），再按优先级放新单", async () => {
  const { store, work, keys } = await setup(1);
  // 都在排队；keys[3] 优先级最低但代码已经交付过、只差验收
  for (const [n, k] of keys.entries()) {
    const i = work.find(k);
    Object.assign(i, { hold: { kind: "slot", since: "" }, priority: n === 3 ? 4 : 1 });
    if (n === 3) Object.assign(i, { cycle: 4, pr: { number: 0, branch: "agent/sl-4", state: "open", local: "local" }, phases: [{ phase: "do", cycle: 4, result: "pass", startedAt: "", endedAt: "", note: "" }], resumeFrom: "do" });
    store.docPut("issues", i.id, i);
  }
  const started: string[] = [];
  work.startRun = (async (i: { id: number }) => { started.push(work.list().find((x) => x.id === i.id)!.key); return { id: "t" }; }) as never;
  (work as unknown as { activeIssues: () => unknown[] }).activeIssues = () => [];
  await work.startQueued();
  assert.equal(started[0], keys[3], "快做完的先放行");
});

test("本机内存不足：不开新单、排队等；内存回来后放行；续跑照常", async () => {
  const { store, work, runtime, keys } = await setup(10);
  let mem: number | null = 2000;
  work.memAvailable = () => mem;
  await work["startRun"](work.find(keys[0]), "测试");
  assert.equal(work.activeIssues().length, 0, "内存不足不开新单");
  assert.equal(work.find(keys[0]).hold?.kind, "memory");
  assert.match(work.detail(keys[0]).activity.map((a: { body: string }) => a.body).join("\n"), /可用内存不足/);
  assert.equal(await work.startQueued(), 0, "内存还没回来，不放行");
  await work["startRun"](work.find(keys[1]), "测试", { resume: true });
  assert.equal(work.activeIssues().length, 1, "续跑不受内存闸门影响");

  mem = 9000;
  assert.equal(await work.startQueued(), 1, "内存回来后放行");
  assert.equal(work.activeIssues().length, 2);

  work.pauseStarts = true;
  for (const t of store.listTasks({})) runtime.cancel(t.id);
});

test("大进程：还在跑的任务拉起的大进程只提醒一次，不结束", async () => {
  const { store, work, runtime, keys } = await setup(10);
  await work["startRun"](work.find(keys[0]), "测试");
  const task = store.listTasks({ issueId: work.find(keys[0]).id, limit: 1 })[0];
  const find = ((running: (id: string) => boolean) => [{ pid: 4242, taskId: task.id, cmd: "node vitest.mjs run --root /", rssMb: 7168 }].filter((x) => running(x.taskId))) as never;
  assert.equal(work.noteHogs(find).length, 1);
  assert.equal(work.noteHogs(find).length, 0, "同一个进程不重复提醒");
  const log = work.detail(keys[0]).activity.map((a: { body: string }) => a.body).join("\n");
  assert.match(log, /占了 7168 MB/);
  assert.match(log, /Hub 不会结束它/);

  work.pauseStarts = true;
  for (const t of store.listTasks({})) runtime.cancel(t.id);
});
