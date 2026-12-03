/**
 * 网络抖动：同一个模型就地重试（5s/10s/20s），三次都不行才判不可用、换模型。
 * 网关偶尔连不上是常态，为此停掉一个模型会让所有用它的智能体一起停工。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";
import { Runtime, type CliExecutor } from "../src/runtime.ts";
import { simulatedLLM } from "../src/simulate.ts";
import { AgentSchema } from "../src/types.ts";
import { CLI_RETRY_MS } from "../src/transient.ts";

const NET = "Request timed out.: Connect Timeout Error (attempted address: gw:443, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)";

function setup(fail: (n: number) => string | null) {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "dev", description: "d", runtime: "pi", cliModel: "gw/m1", allowedModels: [{runtime:"claude-code",model:""}] }));
  const runtime = new Runtime(store, simulatedLLM(), { maxConcurrency: 2, maxDepth: 1, maxHops: 1 });
  const used: string[] = [];
  const waits: number[] = [];
  let n = 0;
  const cli: CliExecutor = {
    fallbacks: () => [{ runtime: "claude-code", model: "" }],
    available: () => true,
    run: async (_t, agent) => {
      used.push(`${agent.runtime}|${agent.cliModel}`);
      const err = fail(n++);
      if (err) throw new Error(err);
      return { result: "好了", cost: 0, inputTokens: 0, outputTokens: 0 };
    },
  };
  runtime.cli = cli;
  runtime.setHooks({ retrying: (_t, _m, _i, _r, ms) => waits.push(ms) });
  // 不真的等：把等待折算成立刻返回
  const realSleep = globalThis.setTimeout;
  (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void) => realSleep(fn, 1)) as typeof setTimeout;
  return { store, runtime, used, waits, restore: () => { (globalThis as { setTimeout: typeof setTimeout }).setTimeout = realSleep; } };
}

const done = (runtime: Runtime, id: string) => new Promise<void>((r) => {
  const t = setInterval(() => { const x = runtime["store"].getTask(id); if (x && ["completed", "failed"].includes(x.status)) { clearInterval(t); r(); } }, 5);
});

test("抖一下就好：按 5s、10s 重试同一个模型，不换模型、不判不可用", async () => {
  const { runtime, used, waits, restore } = setup((n) => (n < 2 ? NET : null));
  const task = runtime.submit("dev", "干活");
  await done(runtime, task.id);
  restore();
  assert.equal(runtime["store"].getTask(task.id)!.status, "completed");
  assert.deepEqual(used, ["pi|gw/m1", "pi|gw/m1", "pi|gw/m1"], "一直用自己的模型");
  assert.deepEqual(waits, [CLI_RETRY_MS[0], CLI_RETRY_MS[1]], "等 5 秒、10 秒");
  assert.deepEqual(runtime.downList(), [], "没有把模型判成不可用");
});

test("一直不通：整条退避梯子走完才换模型，并记下不可用", async () => {
  const { runtime, used, waits, restore } = setup((n) => (n <= CLI_RETRY_MS.length ? NET : null));
  const task = runtime.submit("dev", "干活");
  await done(runtime, task.id);
  restore();
  assert.equal(runtime["store"].getTask(task.id)!.status, "completed");
  assert.deepEqual(waits, CLI_RETRY_MS, "按整条梯子退避重试");
  assert.deepEqual(used.slice(0, CLI_RETRY_MS.length + 1), Array(CLI_RETRY_MS.length + 1).fill("pi|gw/m1"), "一直用自己的模型");
  assert.equal(used.at(-1), "claude-code|", "梯子走完才换兜底模型");
  assert.deepEqual(runtime.downList().map((d) => d.key), ["pi|gw/m1"]);
});

test("不是网络问题（额度用完）：不做就地重试，直接换模型", async () => {
  const { runtime, used, waits, restore } = setup((n) => (n < 1 ? "You've hit your usage limit. resets 3:50am" : null));
  const task = runtime.submit("dev", "干活");
  await done(runtime, task.id);
  restore();
  assert.deepEqual(waits, [], "没有就地重试");
  assert.equal(used.at(-1), "claude-code|");
});

test("并发超限：这家在忙不是连不上，直接换有空位的模型，不原地干等", async () => {
  const busy = `403: {"message":"You've reached your concurrent request limit.","type":"access_terminated_error"}`;
  const { runtime, used, waits, restore } = setup((n) => (n < 1 ? busy : null));
  const task = runtime.submit("dev", "干活");
  await done(runtime, task.id);
  restore();
  assert.deepEqual(waits, [], "没有原地重试");
  assert.equal(used.at(-1), "claude-code|");
});
