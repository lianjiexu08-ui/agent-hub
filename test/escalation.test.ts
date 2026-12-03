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
import { tmpWs } from "./helpers.ts";

const GOOD = "从 CSV 批量创建工作项。\n\n验收标准：\n- 支持标题、描述、负责人、优先级四列\n- 格式错误的行给出行号提示，其余行照常导入\n- 一次最多 500 行";

function setup(opt: { agent?: Record<string, unknown>; fail?: boolean; escalation?: Record<string, unknown>; small?: Record<string, unknown> } = {}) {
  const used: string[] = [];
  const cli: CliExecutor = {
    run: async (task, agent) => {
      used.push(`${agent.runtime} ${agent.cliModel ?? ""}`.trim());
      if (opt.fail) throw new Error("boom");
      return { result: "做了一点", transcript: [{ role: "user", content: task.input }, { role: "assistant", content: "做了一点" }] };
    },
  };
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "dev", runtime: "pi", cliModel: "deepseek/deepseek-v4-pro", allowedModels: [{runtime:"claude-code", model:""},{runtime:"claude-code", model:"opus"},{runtime:"pi", model:"deepseek/deepseek-v4-pro"}], ...opt.agent }));
  const settings = new Settings(store);
  if (opt.escalation) settings.patch({ escalation: opt.escalation as never });
  if (opt.small) settings.patch({ smallTickets: opt.small as never });
  const runtime = new Runtime(store, { create: async () => { throw new Error("不应调用内置模型"); } }, { maxConcurrency: 2, maxDepth: 1, maxHops: 1 });
  runtime.cli = cli;
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(tmpWs(), () => null), simulate: true });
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
  const r = await s.run({ reworkLog: [{ kind: "ci", at: "" }, { kind: "senior", at: "" }] });
  assert.ok(s.used.every((u) => u === "claude-code"), s.used.join("|"));
  assert.equal(r.task.runtime, "claude-code");
  assert.equal(modelLabel(r.task), "claude-code 默认");
  assert.match(r.log(), /⬆ 已经返工 2 次（CI 修复 1 次、资深评审退回 1 次），这张单之后改由 claude-code 接手/);
  assert.equal(r.issue().session?.rt, "claude-code");
  assert.equal(s.work.view(r.issue()).canBoost, false, "每张单只升级一次");
});

test("只返工一次：不升级", async () => {
  const s = setup();
  const r = await s.run({ reworkLog: [{ kind: "ci", at: "" }] });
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
  const a = await off.run({ reworkLog: [{ kind: "ci", at: "" }, { kind: "ci", at: "" }, { kind: "senior", at: "" }] });
  assert.equal(off.used[0], "pi deepseek/deepseek-v4-pro");
  assert.doesNotMatch(a.log(), /⬆/);
  const same = setup({ agent: { runtime: "claude-code", cliModel: "" } });
  const b = await same.run({ reworkLog: [{ kind: "ci", at: "" }, { kind: "ci", at: "" }] });
  assert.equal(same.used[0], "claude-code");
  assert.doesNotMatch(b.log(), /⬆/);
});

test("可以指定升级到的模型", async () => {
  const s = setup({ escalation: { runtime: "claude-code", model: "opus" } });
  const r = await s.run({ reworkLog: [{ kind: "ci", at: "" }, { kind: "ci", at: "" }] });
  assert.equal(s.used[0], "claude-code opus");
  assert.equal(r.task.model, "opus");
});


const OPUS = { runtime: "claude-code", cliModel: "claude-opus-5-5" };
const SMALL = { on: true, runtime: "pi", model: "deepseek/deepseek-v4-pro", maxLines: 300 };
const CHECKED = { scope: { modify: ["src/a.ts"], add: [], keep: [] }, checks: [{ text: "接口返回 200", check: "cmd", how: "npm test" }, { text: "有单测", check: "test", how: "a.test.ts::x" }], size: 200 };

test("小单分流：拆单建的、全是命令 / 测试检查、行数在上限内的单改用便宜模型", async () => {
  const s = setup({ agent: OPUS, small: SMALL, escalation: { on: true, runtime: "claude-code", model: "claude-opus-5-5", reworks: 2 } });
  const r = await s.run(CHECKED);
  assert.equal(r.task.route?.configured.model, OPUS.cliModel);
  assert.match(r.task.route!.steps[0].reason, /小单分流.*200/);
  assert.equal(s.used[0], "pi deepseek/deepseek-v4-pro");
});

test("小单分流：超过行数上限、有页面或评审判断的标准、不是拆单建的，都用开发智能体自己的模型", async () => {
  const s = setup({ agent: OPUS, small: SMALL });
  await s.run({ ...CHECKED, size: 350 });
  await s.run({ ...CHECKED, checks: [...CHECKED.checks, { text: "按钮可点", check: "page", how: "点一下" }] });
  await s.run({});
  assert.ok(s.used.length >= 3 && s.used.every((u) => u === "claude-code claude-opus-5-5"), s.used.join("|"));
});

test("小单返工够次数：升级回开发智能体自己的强模型", async () => {
  const s = setup({ agent: OPUS, small: SMALL, escalation: { on: true, runtime: "claude-code", model: "claude-opus-5-5", reworks: 2 } });
  const r = await s.run({ ...CHECKED, reworkLog: [{ kind: "ci", at: "" }, { kind: "senior", at: "" }] });
  assert.equal(s.used[0], "claude-code claude-opus-5-5");
  assert.match(r.task.route!.steps[0].reason, /返工升级.*2 次/);
  assert.match(r.log(), /⬆ 已经返工 2 次/);
});

test("小单分流没开：照常用开发智能体自己的模型", async () => {
  const s = setup({ agent: OPUS });
  await s.run(CHECKED);
  assert.equal(s.used[0], "claude-code claude-opus-5-5");
});
