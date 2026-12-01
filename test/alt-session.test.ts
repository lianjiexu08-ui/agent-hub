/**
 * 兜底换了底座时也保存会话（issue #5）：同一张单再次兜底到同一个底座，接着那里的对话；
 * 回到自己的底座接着主会话。新开的兜底会话补上完整的任务背景。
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
import { AgentSchema, type Task } from "../src/types.ts";
import { tmpWs } from "./helpers.ts";

async function setup() {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "dev", runtime: "pi", cliModel: "deepseek/deepseek-v4-pro" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5, 15] }), { maxConcurrency: 2, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(tmpWs(), () => null), simulate: true });
  const p = work.saveProject({ name: "演示", key: "AS" });
  const v = await work.create({ projectId: p.id, title: "批量导入", description: "从 CSV 导入。\n\n验收标准：\n- 支持四列\n- 错误行提示行号", status: "backlog" });
  const i = work.find(v.key);
  Object.assign(i, { assignee: "developer", status: "in_progress", cycle: 1, phase: "do", session: { id: "S-main", agent: "developer", cycle: 1, started: true, prevTask: null, rt: "pi deepseek/deepseek-v4-pro", continuing: true } });
  store.docPut("issues", i.id, i);
  const task = { id: "t1", agent: "developer", issueId: i.id, parentId: null, source: "issue", input: "（运行被中断了…）请接着做" } as unknown as Task;
  return { work, task, key: v.key };
}

test("同一个底座（换模型）：用主会话", async () => {
  const { work, task } = await setup();
  assert.deepEqual(work.sessionFor(task, { runtime: "pi", cliModel: "kimi-coding/k3.1-pro" }), { id: "S-main", resume: true });
  assert.deepEqual(work.sessionFor(task), { id: "S-main", resume: true });
});

test("兜底到别的底座：第一次新开会话并补上任务背景；再次兜底接着那里的对话；回到自己的底座接主会话", async () => {
  const { work, task, key } = await setup();
  const a = work.sessionFor(task, { runtime: "claude-code", cliModel: "opus" })!;
  assert.notEqual(a.id, "S-main");
  assert.equal(a.resume, false);
  assert.match(a.preamble ?? "", /批量导入/, "补上任务背景");
  assert.match(a.preamble ?? "", /你是接手的/);
  work.sessionStarted(task, a.id);
  const b = work.sessionFor(task, { runtime: "claude-code", cliModel: "opus" })!;
  assert.equal(b.id, a.id, "同一个兜底底座复用会话");
  assert.equal(b.resume, true);
  assert.match(b.preamble ?? "", /又在别的模型上继续做过/);
  assert.deepEqual(work.sessionFor(task, { runtime: "pi", cliModel: "deepseek/deepseek-v4-pro" }), { id: "S-main", resume: true });
  assert.equal(work.find(key).altSessions?.["claude-code"]?.started, true);
});

test("输入本身就是完整的任务背景时，新开的兜底会话不重复补", async () => {
  const { work, task, key } = await setup();
  const i = work.find(key);
  i.session = { ...i.session!, continuing: false };
  work["save"](i);
  const a = work.sessionFor(task, { runtime: "claude-code", cliModel: "opus" })!;
  assert.equal(a.preamble, undefined);
});
