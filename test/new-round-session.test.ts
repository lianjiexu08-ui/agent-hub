/**
 * 新开一轮时接着原会话（issue #6）：负责的智能体和模型都没变，就不换新会话，
 * 输入说清上一轮为什么没通过、要求先指出错在哪；换了模型照旧开新会话。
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
import { AgentSchema } from "../src/types.ts";
import { tmpWs } from "./helpers.ts";

async function setup(rt = "pi deepseek/deepseek-v4-pro") {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "dev", runtime: "pi", cliModel: "deepseek/deepseek-v4-pro" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, { create: async () => { throw new Error("不调模型"); } }, { maxConcurrency: 2, maxDepth: 1, maxHops: 1 });
  runtime.cli = { run: () => new Promise(() => {}) };
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(tmpWs(), () => null), simulate: true });
  const p = work.saveProject({ name: "演示", key: "NR" });
  const v = await work.create({ projectId: p.id, title: "批量导入", description: "从 CSV 导入。\n\n验收标准：\n- 支持四列\n- 错误行提示行号", status: "backlog" });
  const i = work.find(v.key);
  const t = new Date(Date.now() - 60_000).toISOString();
  Object.assign(i, {
    assignee: "developer", status: "todo", reqConfirmed: true, cycle: 1, phase: null,
    phases: [{ cycle: 1, phase: "understand", result: "pass", note: "", startedAt: t, endedAt: t }, { cycle: 1, phase: "review", result: "fail", note: "没有处理空文件", startedAt: t, endedAt: t }],
    session: { id: "S-1", agent: "developer", cycle: 1, started: true, prevTask: null, rt },
  });
  store.docPut("issues", i.id, i);
  return { work, runtime, store, key: v.key };
}

test("新一轮、智能体和模型都没变：接着原会话，输入写明上一轮为什么没通过", async () => {
  const s = await setup();
  const task = await s.work.startRun(s.work.find(s.key), "测试");
  const i = s.work.find(s.key);
  assert.equal(i.cycle, 2);
  assert.equal(i.session?.id, "S-1");
  assert.equal(i.session?.cycle, 2);
  assert.match(task!.input, /开始第 2 轮/);
  assert.match(task!.input, /卡在「评审」：没有处理空文件/);
  assert.match(task!.input, /先用两三句话说明：上一轮错在哪/);
  assert.match(s.work.detail(s.key).activity.map((a: { body: string }) => a.body).join("\n"), /开始第 2 轮.*接着上一轮的对话/);
  s.runtime.cancel(task!.id);
});

test("新一轮但换了模型：开新会话，给完整的任务背景", async () => {
  const s = await setup("pi kimi-coding/k3.1-pro");
  const task = await s.work.startRun(s.work.find(s.key), "测试");
  const i = s.work.find(s.key);
  assert.notEqual(i.session?.id, "S-1");
  assert.doesNotMatch(task!.input, /开始第 2 轮。上一轮/);
  s.runtime.cancel(task!.id);
});
