/**
 * 每次运行记下实际用的底座和模型；工作项出现质量信号（返工次数、连续没跑完）后，
 * 之后的运行升级到设置里的强模型——只换底座和模型，角色不变；每张单只升级一次。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";
import { Runtime, type CliExecutor } from "../src/runtime.ts";
import { Settings } from "../src/settings.ts";
import { Notifier } from "../src/notify.ts";
import { GitHub } from "../src/github.ts";
import { Linear } from "../src/linear.ts";
import { Workspace } from "../src/workspace.ts";
import { Work, modelLabel } from "../src/work.ts";
import { AgentSchema } from "../src/types.ts";

const GOOD = "从 CSV 批量创建工作项。\n\n验收标准：\n- 支持标题、描述、负责人、优先级四列\n- 格式错误的行给出行号提示，其余行照常导入\n- 一次最多 500 行";

function setup(opt: { agent?: Record<string, unknown>; fail?: boolean; escalation?: Record<string, unknown> } = {}) {
  const used: string[] = [];
  const cli: CliExecutor = {
    run: async (task, agent) => {
      used.push(`${agent.runtime} ${agent.cliModel ?? ""}`.trim());
      if (opt.fail) throw new Error("boom");
      return { result: "做了一点", transcript: [{ role: "user", content: task.input }, { role: "assistant", content: "做了一点" }] };
    },
  };
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "dev", runtime: "pi", cliModel: "deepseek/deepseek-v4-pro", ...opt.agent }));
  const settings = new Settings(store);
  if (opt.escalation) settings.patch({ escalation: opt.escalation as never });
  const runtime = new Runtime(store, { create: async () => { throw new Error("不应调用内置模型"); } }, { maxConcurrency: 2, maxDepth: 1, maxHops: 1 });
  runtime.cli = cli;
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace("/tmp/agent-hub-test-ws", () => null), simulate: true });
  const p = work.saveProject({ name: "演示", key: "ES" });
  const run = async (preset: Record<string, unknown> = {}) => {
    const v = await work.create({ projectId: p.id, title: "批量导入", description: GOOD, status: "backlog" });
    const i = work.find(v.key);
    Object.assign(i, { assignee: "developer", reqConfirmed: true }, preset);
    store.docPut("issues", i.id, i);
    const again = async () => { const t = await work.startRun(work.find(v.key), "测试"); const done = await runtime.waitFor(t!.id); await new Promise((r) => setTimeout(r, 30)); return done; };
    const task = await again();
    return { key: v.key, task, again, issue: () => work.find(v.key), log: () => work.detail(v.key).activity.map((a: { body: string }) => a.body).join("\n") };
  };
  return { work, used, run, store };
}

test("平时：用智能体自己的模型，并记在这次运行上", async () => {
  const s = setup();
  const r = await s.run();
  assert.equal(s.used[0], "pi deepseek/deepseek-v4-pro");
  assert.equal(r.task.runtime, "pi");
  assert.equal(r.task.model, "deepseek/deepseek-v4-pro");
  assert.equal(modelLabel(r.task), "deepseek/deepseek-v4-pro");
  assert.equal(r.issue().boost ?? null, null);
  assert.deepEqual(s.work.view(r.issue()).models, ["deepseek/deepseek-v4-pro"]);
});

test("返工达到次数：这张单升级到强模型，留言说明原因，会话也换新的", async () => {
  const s = setup();
  const r = await s.run({ ciFixes: 1, seniorReviews: 1 });
  assert.ok(s.used.every((u) => u === "claude-code"), s.used.join("|"));
  assert.equal(r.task.runtime, "claude-code");
  assert.equal(modelLabel(r.task), "claude-code 默认");
  assert.match(r.log(), /⬆ 已经返工 2 次（CI 修复 1 次、资深评审退回 1 次），这张单之后改由 claude-code 接手/);
  assert.equal(r.issue().session?.rt, "claude-code");
  assert.equal(s.work.view(r.issue()).canBoost, false, "每张单只升级一次");
});

test("只返工一次：不升级", async () => {
  const s = setup();
  const r = await s.run({ ciFixes: 1 });
  assert.equal(s.used[0], "pi deepseek/deepseek-v4-pro");
  assert.doesNotMatch(r.log(), /⬆/);
});

test("连续两次运行失败：第三次升级", async () => {
  const s = setup({ fail: true });
  const r = await s.run();
  await r.again();
  assert.ok(s.used.every((u) => u.startsWith("pi")));
  await r.again();
  assert.equal(s.used.at(-1), "claude-code");
  assert.match(r.log(), /⬆ 连续 2 次运行没有跑完/);
});

test("关闭升级、或智能体本来就在用升级模型：不动", async () => {
  const off = setup({ escalation: { on: false } });
  const a = await off.run({ ciFixes: 2, seniorReviews: 1 });
  assert.equal(off.used[0], "pi deepseek/deepseek-v4-pro");
  assert.doesNotMatch(a.log(), /⬆/);
  const same = setup({ agent: { runtime: "claude-code", cliModel: "" } });
  const b = await same.run({ ciFixes: 2 });
  assert.equal(same.used[0], "claude-code");
  assert.doesNotMatch(b.log(), /⬆/);
});

test("可以指定升级到的模型", async () => {
  const s = setup({ escalation: { runtime: "claude-code", model: "opus" } });
  const r = await s.run({ ciFixes: 2 });
  assert.equal(s.used[0], "claude-code opus");
  assert.equal(r.task.model, "opus");
});

test("哨兵：在理解阶段拖太久，打断并换强模型从这个阶段重来", async () => {
  const used: string[] = [];
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "dev", runtime: "pi", cliModel: "deepseek/deepseek-v4-pro" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, { create: async () => { throw new Error("不应调用内置模型"); } }, { maxConcurrency: 2, maxDepth: 1, maxHops: 1 });
  runtime.cli = {
    run: (task, agent, ctx) => {
      used.push(agent.runtime);
      // pi 一直不结束（原地打转）；升级后的那次正常返回
      if (agent.runtime === "pi") return new Promise((_, rej) => ctx.signal.addEventListener("abort", () => rej(new Error("aborted"))));
      return Promise.resolve({ result: "好", transcript: [{ role: "user", content: task.input }, { role: "assistant", content: "好" }] });
    },
  };
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace("/tmp/agent-hub-test-ws", () => null), simulate: true });
  const p = work.saveProject({ name: "演示", key: "ST" });
  const v = await work.create({ projectId: p.id, title: "批量导入", description: GOOD, status: "backlog" });
  const i = work.find(v.key);
  Object.assign(i, { assignee: "developer", reqConfirmed: true });
  store.docPut("issues", i.id, i);
  await work.startRun(work.find(v.key), "测试");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(work.health().find((h) => h!.key === v.key)?.canBoost, true);
  await work.sentinelAct(v.key, "boost", { minutes: 31 });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(used[0], "pi");
  assert.ok(used.slice(1).length >= 1 && used.slice(1).every((u) => u === "claude-code"), used.join("|"));
  const log = work.detail(v.key).activity.map((a: { body: string }) => a.body).join("\n");
  assert.match(log, /⬆ 「需求理解」阶段已经 31 分钟还没有结论，这张单之后改由 claude-code 接手/);
  for (const t of store.listTasks({})) runtime.cancel(t.id);
});
