/**
 * 命令行底座（pi / claude-code）跑完一次就退出：生命周期没走完时在同一个会话里催它接着做（由 continuation 钩子决定），
 * 最多到钩子说停为止；不需要时一次就结束。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";
import { Runtime, type CliExecutor } from "../src/runtime.ts";
import { AgentSchema } from "../src/types.ts";

function setup(doneAfter: number, opt: { failSecond?: boolean } = {}) {
  const inputs: string[] = [];
  const cli: CliExecutor = {
    run: async (task) => {
      inputs.push(task.input);
      if (opt.failSecond && inputs.length === 2) throw new Error("boom");
      return { result: `第 ${inputs.length} 次`, inputTokens: 10, outputTokens: 5, cost: 0.01, transcript: [{ role: "user", content: task.input }, { role: "assistant", content: `第 ${inputs.length} 次` }] };
    },
  };
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "tester", runtime: "pi", cliModel: "deepseek/deepseek-v4-pro" }));
  const runtime = new Runtime(store, { create: async () => { throw new Error("不应调用内置模型"); } }, { maxConcurrency: 2, maxDepth: 1, maxHops: 1 });
  runtime.cli = cli;
  let n = 0;
  runtime.setHooks({ continuation: () => (inputs.length < doneAfter && ++n <= 3 ? "继续完成当前阶段" : null) });
  return { runtime, inputs, store };
}

test("生命周期没走完：同一次运行里接着催，直到走完", async () => {
  const { runtime, inputs, store } = setup(3);
  const t = await runtime.waitFor(runtime.submit("tester", "开始").id);
  assert.equal(t.status, "completed");
  assert.deepEqual(inputs, ["开始", "继续完成当前阶段", "继续完成当前阶段"]);
  assert.equal(t.result, "第 3 次");
  assert.equal(t.turns, 3);
  assert.equal(t.inputTokens, 30, "三次的用量都计入");
  assert.equal(store.getMessages(t.id).length, 6, "对话记录拼接保留");
});

test("一次就走完：不催", async () => {
  const { runtime, inputs } = setup(1);
  await runtime.waitFor(runtime.submit("tester", "开始").id);
  assert.deepEqual(inputs, ["开始"]);
});

test("续跑出错：按第一次的结果收尾，交给哨兵", async () => {
  const { runtime, inputs } = setup(3, { failSecond: true });
  const t = await runtime.waitFor(runtime.submit("tester", "开始").id);
  assert.equal(t.status, "completed");
  assert.equal(t.result, "第 1 次");
  assert.equal(inputs.length, 2);
});
