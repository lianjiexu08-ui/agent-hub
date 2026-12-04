import { test } from "node:test";
import assert from "node:assert/strict";
import { setupWork } from "./helpers.ts";
import { Work } from "../src/work.ts";
import type { Store } from "../src/db.ts";
import type { Task } from "../src/types.ts";

function finishedTask(store: Store, issueId: number, id: string, result = "已交付"): Task {
  store.insertTask({
    id, agent: "developer", input: "实现需求", status: "completed", result, error: null,
    parentId: null, rootId: id, depth: 0, hops: 0, source: "issue", issueId, priority: 0,
  });
  return store.getTask(id)!;
}

async function fixture(github = false) {
  const f = setupWork({ agents: ["developer"], simulate: true, githubToken: github ? "fixture-token" : null });
  const p = f.work.saveProject({ name: "交付一致性", key: "LF" });
  if (github) {
    p.repo = { fullName: "fixture/app", defaultBranch: "main" };
    p.sync.mode = "two_way";
    p.sync.postDeliverable = true;
    f.store.docPut("projects", p.id, p);
  }
  const v = await f.work.create({ projectId: p.id, title: "完成交付", status: "backlog" });
  const i = f.work.find(v.id);
  Object.assign(i, {
    status: "in_progress", assignee: "developer", lifecycleDone: true, cycle: 1,
    phase: "do", phases: [{ cycle: 1, phase: "do", result: "pass", note: "检查通过", startedAt: "", endedAt: "" }],
    ...(github ? { github: { number: 8, state: "open", syncedAt: "" } } : {}),
  });
  f.work["save"](i);
  return { ...f, p, i };
}

test("同一运行完成事件在重启前后都只交付一次", async () => {
  // Arrange
  const f = await fixture();
  const task = finishedTask(f.store, f.i.id, "run-finished-once");
  let deliveries = 0;
  const deliver = async () => { deliveries++; };
  f.work["afterDeliver"] = deliver;

  // Act
  await f.work["onRunFinished"](task);
  const restarted = new Work(f.store, f.runtime, {
    notify: f.notify, settings: f.settings, github: f.github, linear: f.linear,
    workspace: f.workspace, simulate: true,
  });
  restarted["afterDeliver"] = deliver;
  await restarted["onRunFinished"](task);

  // Assert
  assert.equal(deliveries, 1);
  assert.equal(f.work.detail(f.i.id).activity.filter(c => c.runId === task.id && c.body === "已交付").length, 1);
});

test("旧交付等待远端评论时新运行接管，旧快照不能覆盖新状态或继续收尾", async () => {
  // Arrange
  const f = await fixture(true);
  const old = finishedTask(f.store, f.i.id, "run-old-remote");
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const remote = new Promise<void>(resolve => { release = resolve; });
  f.github.comment = async () => { entered(); await remote; };
  let deliveries = 0;
  f.work["afterDeliver"] = async () => { deliveries++; };
  f.work["syncStatusRemote"] = async () => [];

  // Act
  const finishing = f.work["onRunFinished"](old);
  await started;
  const current = f.work.find(f.i.id);
  current.status = "in_progress";
  current.lifecycleDone = false;
  current.cycle = 2;
  current.phases.push({ cycle: 2, phase: "do", result: "active", note: "新一轮", startedAt: "", endedAt: null });
  f.work["save"](current);
  finishedTask(f.store, f.i.id, "run-new-remote");
  f.store.updateTask("run-new-remote", { status: "running", result: null });
  release();
  await finishing;

  // Assert
  assert.equal(deliveries, 0);
  const after = f.work.find(f.i.id);
  assert.equal(after.status, "in_progress");
  assert.equal(after.cycle, 2);
  assert.equal(after.lifecycleDone, false);
  assert.equal(after.phases.at(-1)?.result, "active");
});

test("同一运行并发重发执行完成汇报，只提交并排入一次检查", async () => {
  // Arrange
  const f = await fixture();
  const task = finishedTask(f.store, f.i.id, "run-concurrent-report");
  f.store.updateTask(task.id, { status: "running", result: null });
  const i = f.work.find(f.i.id);
  i.lifecycleDone = false;
  i.phases = [{ cycle: 1, phase: "do", result: "active", note: "", startedAt: "", endedAt: null }];
  f.work["save"](i);
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const submitting = new Promise<void>(resolve => { release = resolve; });
  let submissions = 0;
  let enqueued = 0;
  f.work["afterDo"] = async () => { submissions++; entered(); await submitting; return null; };
  f.work.qa = {
    enqueue: () => { enqueued++; return "qr_once"; },
    wait: async () => ({ passed: true, note: "验收 1/1 通过", cases: 1 }),
    runsFor: () => [], run: () => null,
  } as never;
  const input = { phase: "do", result: "pass", note: "执行完成" } as const;

  // Act
  const first = f.work["reportPhase"](task, input, new AbortController().signal);
  await started;
  const second = f.work["reportPhase"](task, input, new AbortController().signal);
  release();
  const results = await Promise.all([first, second]);

  // Assert
  assert.equal(submissions, 1);
  assert.equal(enqueued, 1);
  assert.equal(results[0], results[1]);
});
