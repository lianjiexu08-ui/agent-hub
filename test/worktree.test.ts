/**
 * worktree 准备顺序：CLI 底座启动前 worktree 必须已经就绪；准备失败时不启动。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";
import { Runtime, type CliExecutor } from "../src/runtime.ts";
import { Settings } from "../src/settings.ts";
import { Notifier } from "../src/notify.ts";
import { GitHub } from "../src/github.ts";
import { Linear } from "../src/linear.ts";
import { Work } from "../src/work.ts";
import type { Workspace } from "../src/workspace.ts";
import { AgentSchema } from "../src/types.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(prepare: () => Promise<string>, noDiff: () => Promise<{ clean: boolean; ahead: number; base: string; status: string } | null> = async () => ({ clean: false, ahead: 1, base: "main", status: "M app.txt" })) {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "backend-dev", runtime: "claude-code" }));
  const settings = new Settings(store);
  const ready = new Set<string>();
  const seenAtStart: boolean[] = [];
  const workspace = {
    enabledFor: () => true,
    prepare: async (_p: unknown, key: string) => { const d = await prepare(); ready.add(key); return d; },
    dir: (_p: unknown, key: string) => `/tmp/wt/${key}`,
    commitAndPush: async () => null,
    noDiff,
    remove: async () => true,
  } as unknown as Workspace;
  const runtime = new Runtime(store, { create: async () => { throw new Error("不应调用内置模型"); } }, { maxConcurrency: 4, maxDepth: 2, maxHops: 2 });
  const cli: CliExecutor = { async run(task) { seenAtStart.push(ready.size > 0); await sleep(5); return { result: `完成 ${task.id}` }; } };
  runtime.cli = cli;
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace, simulate: false });
  work.memAvailable = () => null;
  const p = work.saveProject({ name: "WT", key: "WT" });
  const proj = work.proj(p.id)!;
  proj.repo = { fullName: "o/r", defaultBranch: "main" };
  store.docPut("projects", proj.id, proj);
  return { work, store, seenAtStart, projectId: p.id };
}

test("worktree：准备完成后才启动 CLI", async () => {
  const { work, store, seenAtStart, projectId } = setup(async () => { await sleep(100); return "/tmp/wt"; });
  const v = await work.create({ projectId, title: "接口超时", description: "验收标准：\n- 超时 3 秒返回错误\n- 有重试", assignee: "backend-dev" });
  const run = store.listTasks({ issueId: work.find(v.key).id, rootsOnly: true })[0];
  assert.ok(run, "已提交运行");
  await sleep(50);
  // 假 CLI 不汇报阶段，Hub 会在同一次运行里接着催几次；每次启动时 worktree 都必须已经就绪
  assert.ok(seenAtStart.length >= 1 && seenAtStart.every(Boolean), String(seenAtStart));
});

test("worktree：准备失败时不启动，退回待办并说明原因", async () => {
  const { work, store, seenAtStart, projectId } = setup(async () => { throw new Error("clone 失败：权限不足"); });
  const v = await work.create({ projectId, title: "接口超时", description: "验收标准：\n- 超时 3 秒返回错误\n- 有重试", assignee: "backend-dev" });
  const i = work.find(v.key);
  assert.equal(i.status, "todo");
  assert.equal(store.listTasks({ issueId: i.id }).length, 0);
  assert.equal(seenAtStart.length, 0);
  assert.ok(work.detail(v.key).activity.some((c) => /准备工作目录失败.*权限不足/.test(c.body)));
});

test("生命周期走完却没有 PR：退回执行阶段重新提交（只自动处理 1 次）", async () => {
  // 有 diff（提交失败）的兜底场景：默认 noDiff 返回「有改动」，仍走原来的退回逻辑
  const { work, store, projectId } = setup(async () => "/tmp/wt");
  const v = await work.create({ projectId, title: "工作台", status: "backlog", assignee: "backend-dev" });
  for (const t of store.listTasks({ status: "running" })) work["runtime"].cancel(t.id);
  const i = work.find(v.key);
  Object.assign(i, { status: "in_review", lifecycleDone: true, cycle: 1, pr: null });
  store.docPut("issues", i.id, i);
  const started: string[] = [];
  work["startRun"] = async (x: { resumeFrom?: string | null }, by: string) => { started.push(`${x.resumeFrom} ${by}`); return null; };
  await work["afterDeliver"](work.find(v.key));
  const a = work.find(v.key);
  assert.equal(a.status, "todo");
  assert.equal(a.lifecycleDone, false);
  assert.deepEqual(started, ["do system"], "从执行阶段续跑");
  assert.match(work.detail(v.key).activity.at(-1)!.body, /还没有提交成 PR/);
  Object.assign(a, { status: "in_review", lifecycleDone: true });
  store.docPut("issues", a.id, a);
  await work["afterDeliver"](work.find(v.key));
  assert.equal(started.length, 1, "第二次不再自动退回，交给人");
  assert.equal(work.find(v.key).status, "in_review");
});

test("无代码交付：工作区没有 diff 时按无代码交付完成，不退回执行、不要求负责人决定", async () => {
  const { work, store, projectId } = setup(async () => "/tmp/wt", async () => ({ clean: true, ahead: 0, base: "main", status: "" }));
  store.upsertAgent(AgentSchema.parse({ name: "devops", runtime: "claude-code" }));
  const v = await work.create({ projectId, title: "重启测试环境", status: "backlog", assignee: "devops" });
  for (const t of store.listTasks({ status: "running" })) work["runtime"].cancel(t.id);
  const i = work.find(v.key);
  Object.assign(i, { status: "in_review", lifecycleDone: true, cycle: 1, pr: null });
  store.docPut("issues", i.id, i);
  const started: string[] = [];
  work["startRun"] = async () => { started.push("run"); return null; };
  await work["afterDeliver"](work.find(v.key));
  const a = work.find(v.key);
  assert.equal(a.status, "done", "无代码交付直接完成");
  assert.equal(a.lifecycleDone, true);
  assert.equal(started.length, 0, "不退回执行阶段");
  assert.ok(work.detail(v.key).activity.some((c) => /无代码改动，按无代码交付完成/.test(c.body)), "写明了无代码交付的评论");
});

test("无代码交付只对运维类的单：开发单没改出代码照旧退回执行，不悄悄关单", async () => {
  const { work, store, projectId } = setup(async () => "/tmp/wt", async () => ({ clean: true, ahead: 0, base: "main", status: "" }));
  const v = await work.create({ projectId, title: "接口超时", status: "backlog", assignee: "backend-dev" });
  for (const t of store.listTasks({ status: "running" })) work["runtime"].cancel(t.id);
  const i = work.find(v.key);
  Object.assign(i, { status: "in_review", lifecycleDone: true, cycle: 1, pr: null });
  store.docPut("issues", i.id, i);
  work["startRun"] = async () => null;
  await work["afterDeliver"](work.find(v.key));
  assert.notEqual(work.find(v.key).status, "done", "开发单不按无代码交付完成");
  assert.ok(!work.detail(v.key).activity.some((c) => /按无代码交付完成/.test(c.body)));
});
