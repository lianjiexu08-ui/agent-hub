/**
 * 没拆过单的单第一次开工前判断难易：简单的交给小单模型，其余照旧；只判一次，判断失败按普通处理。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { setupWork } from "./helpers.ts";

async function setup(answer: string | Error) {
  const s = setupWork({ agents: [{ name: "developer", description: "dev", runtime: "claude-code", cliModel: "opus", allowedModels: [{runtime:"pi",model:"ds/flash"}] }], simulate: true });
  s.settings.patch({ smallTickets: { on: true, runtime: "pi", model: "ds/flash", maxLines: 300 } });
  (s.work as unknown as { simulate: boolean }).simulate = false;
  let asked = 0;
  (s.runtime as unknown as { quickAsk: () => Promise<string> }).quickAsk = async () => { asked++; if (answer instanceof Error) throw answer; return answer; };
  const p = s.work.saveProject({ name: "演示", key: "DF" });
  const v = await s.work.create({ projectId: p.id, title: "修一个空值判断", description: "x 为空时报错，改成返回 0，并补单测", status: "backlog" });
  const i = s.work.find(v.key);
  Object.assign(i, { assignee: "developer", phases: [{ phase: "do", cycle: 1, result: "active", startedAt: new Date().toISOString() }] });
  s.store.docPut("issues", i.id, i);
  const rate = (x: unknown) => (s.work as unknown as { rateDifficulty: (i: unknown) => Promise<void> }).rateDifficulty(x);
  const target = (x: unknown) => (s.work as unknown as { smallTarget: (i: unknown) => unknown }).smallTarget(x);
  return { s, key: v.key, rate, target, asked: () => asked };
}

test("简单：已经进了「执行」阶段也照样判断（开工时先进阶段再判断），判为简单后走小单模型", async () => {
  const { s, key, rate, target, asked } = await setup('{"level":"simple","reason":"改一处"}');
  await rate(s.work.find(key));
  assert.equal(asked(), 1);
  assert.equal(s.work.find(key).difficulty?.level, "simple");
  assert.deepEqual(target(s.work.find(key)), { runtime: "pi", model: "ds/flash" });
  await rate(s.work.find(key));
  assert.equal(asked(), 1, "只判一次");
});

test("开关打开前就开工过的老单：没有难易记录也补判一次，简单的照样走小单模型", async () => {
  const { s, key, rate, target, asked } = await setup('{"level":"simple","reason":"改一处"}');
  const i = s.work.find(key);
  // 之前跑过一次（旧门槛下这种单永远不会被判定）
  s.store.insertTask({ id: "old-run", rootId: "old-run", agent: "developer", input: "x", status: "failed", result: null, error: "中断", parentId: null, depth: 0, hops: 0, source: "issue", issueId: i.id, priority: 2 });
  await rate(s.work.find(key));
  assert.equal(asked(), 1);
  assert.equal(s.work.find(key).difficulty?.level, "simple");
  assert.deepEqual(target(s.work.find(key)), { runtime: "pi", model: "ds/flash" });
});

test("返工 ≥2 次：不补判难易，照旧用智能体自己的模型", async () => {
  const { s, key, rate, target, asked } = await setup('{"level":"simple","reason":"改一处"}');
  const i = s.work.find(key);
  const at = new Date().toISOString();
  i.phases = [{ phase: "test", cycle: 1, result: "fail", startedAt: at, endedAt: at, note: "用例没过" }, { phase: "review", cycle: 2, result: "fail", startedAt: at, endedAt: at, note: "评审退回" }];
  s.store.docPut("issues", i.id, i);
  await rate(s.work.find(key));
  assert.equal(asked(), 0, "返工多的单不补判");
  assert.equal(s.work.find(key).difficulty, undefined);
  assert.equal(target(s.work.find(key)), null);
});

test("普通 / 判断失败：照旧用智能体自己的模型", async () => {
  const a = await setup('{"level":"normal","reason":"跨两个模块"}');
  await a.rate(a.s.work.find(a.key));
  assert.equal(a.target(a.s.work.find(a.key)), null);
  const b = await setup(new Error("超时"));
  await b.rate(b.s.work.find(b.key));
  assert.equal(b.s.work.find(b.key).difficulty, undefined);
  assert.equal(b.target(b.s.work.find(b.key)), null);
});
