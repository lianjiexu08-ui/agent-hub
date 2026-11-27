/**
 * Hub 重启不打断 CLI：旧进程把运行交接出去（不杀进程），新进程接着读输出文件、等它结束，拿到结果和完整花销。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { Settings } from "../src/settings.ts";
import { CliRunner } from "../src/cli.ts";
import { AgentSchema, type Task } from "../src/types.ts";

const usage = (o: number) => ({ input_tokens: 10, output_tokens: o, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 1000 });

test("重启时交接运行中的 CLI，新进程接回后拿到结果，花销按逐条消息累计", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hub-handoff-"));
  const fake = join(tmp, "fake-claude.mjs");
  // 模拟 Claude Code：同一条消息分两次输出（用量以最后一次为准），中间停顿，最后给结果。
  // total_cost_usd 故意给一个很大的累计值（续跑时会带上之前的花销），不能拿它记账
  writeFileSync(fake, `
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
out({ type: "assistant", message: { id: "m1", model: "claude-sonnet-5-5", content: [{ type: "text", text: "开始" }], usage: ${JSON.stringify(usage(5))} } });
out({ type: "assistant", message: { id: "m1", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }], usage: ${JSON.stringify(usage(50))} } });
await sleep(1500);
out({ type: "assistant", message: { id: "m2", model: "claude-sonnet-5-5", content: [{ type: "text", text: "做完了" }], usage: ${JSON.stringify(usage(100))} } });
out({ type: "result", result: "做完了", total_cost_usd: 99, usage: { input_tokens: 1, output_tokens: 1 } });
`);
  const settings = new Settings(new Store(":memory:"));
  const rts = settings.get().runtimes;
  settings.patch({ runtimes: { ...rts, "claude-code": { ...rts["claude-code"], template: `${process.execPath} ${fake} {prompt}` } } } as never);
  const agent = AgentSchema.parse({ name: "dev", description: "d", runtime: "claude-code", cliModel: "claude-sonnet-5-5" });
  const task = { id: "task-1", agent: "dev", input: "干活", parentId: null, rootId: "task-1", depth: 0, hops: 0, source: "api", issueId: null, priority: 0 } as unknown as Task;
  const ctx = (seen: number[]) => ({ system: "", signal: new AbortController().signal, heartbeat: () => {}, usage: (u: { cost: number }) => seen.push(u.cost) });

  const old = new CliRunner(settings, { tmpDir: tmp, hubUrl: () => "http://127.0.0.1:1", cwdFor: () => tmp });
  const oldSeen: number[] = [];
  let oldDone = false;
  void old.run(task, agent, ctx(oldSeen)).finally(() => { oldDone = true; });
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(old.handoff(), 1, "交接了 1 个运行");

  const list = CliRunner.readHandoff(tmp);
  assert.equal(list.length, 1);
  assert.equal(CliRunner.readHandoff(tmp).length, 0, "交接记录读完即删");
  const next = new CliRunner(settings, { tmpDir: tmp, hubUrl: () => "http://127.0.0.1:1", cwdFor: () => tmp });
  next.adopt(list);
  assert.deepEqual(next.adoptInfo("task-1"), { runtime: "claude-code", model: "claude-sonnet-5-5" });
  assert.equal(next.reapOrphans(), 0, "接回的进程不会被当成遗留进程清掉");
  const seen: number[] = [];
  const out = await next.run(task, agent, ctx(seen));
  assert.equal(out.result, "做完了");
  assert.equal(oldDone, false, "旧进程交接后不再收尾");
  // 交接前的 m1 已经由上一个进程记过账，这次只算接回之后的 m2（100 输出）——重复记账会让花销翻倍。
  // Sonnet 5.5 每百万 2 / 10 美元，读缓存 0.1 倍、写缓存 1.25 倍
  const one = (o: number) => (10 * 2 + 100_000 * 0.2 + 1000 * 2.5 + o * 10) / 1e6;
  assert.ok(Math.abs((out.cost ?? 0) - one(100)) < 1e-9, `只算接回之后的用量，不用 total_cost_usd：${out.cost}`);
  assert.equal(out.outputTokens, 100);
  assert.ok(seen.length > 0, "边跑边报用量");
  const texts = JSON.stringify(out.transcript);
  assert.match(texts, /做完了/, "接回后继续记录");
  // 交接前读到哪就从哪接着读：重读几十万行会把事件循环堵死（整个 Hub 失去响应）
  assert.ok(list[0].offset! > 0, "交接记录里带着读到的位置");

});

test("没有交接的运行：退出码非 0 仍按失败处理，已花的用量照报", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hub-handoff-"));
  const fake = join(tmp, "fake-fail.mjs");
  writeFileSync(fake, `process.stdout.write(JSON.stringify({ type: "assistant", message: { id: "m1", model: "claude-sonnet-5-5", content: [{ type: "text", text: "x" }], usage: ${JSON.stringify(usage(10))} } }) + "\\n"); process.stderr.write("boom\\n"); process.exit(3);`);
  const settings = new Settings(new Store(":memory:"));
  const rts = settings.get().runtimes;
  settings.patch({ runtimes: { ...rts, "claude-code": { ...rts["claude-code"], template: `${process.execPath} ${fake} {prompt}` } } } as never);
  const agent = AgentSchema.parse({ name: "dev", description: "d", runtime: "claude-code", cliModel: "claude-sonnet-5-5" });
  const task = { id: "task-2", agent: "dev", input: "干活", parentId: null, rootId: "task-2", depth: 0, hops: 0, source: "api", issueId: null, priority: 0 } as unknown as Task;
  const seen: number[] = [];
  const r = new CliRunner(settings, { tmpDir: tmp, hubUrl: () => "http://127.0.0.1:1", cwdFor: () => tmp });
  await assert.rejects(r.run(task, agent, { system: "", signal: new AbortController().signal, heartbeat: () => {}, usage: (u) => seen.push(u.cost) }), /退出码 3：boom/);
  assert.ok(seen.at(-1)! > 0, "失败前花掉的也报上来了");
});

test("接回时不重读已经读过的输出：从交接时的位置接着读", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hub-handoff-"));
  const fake = join(tmp, "slow.mjs");
  writeFileSync(fake, `
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 200; i++) out({ type: "assistant", message: { id: "m" + i, model: "claude-sonnet-5-5", content: [{ type: "text", text: "第 " + i + " 步" }], usage: { input_tokens: 1, output_tokens: 1 } } });
await sleep(1200);
out({ type: "result", result: "收工" });
`);
  const settings = new Settings(new Store(":memory:"));
  const rts = settings.get().runtimes;
  settings.patch({ runtimes: { ...rts, "claude-code": { ...rts["claude-code"], template: `${process.execPath} ${fake} {prompt}` } } } as never);
  const agent = AgentSchema.parse({ name: "dev", description: "d", runtime: "claude-code", cliModel: "claude-sonnet-5-5" });
  const task = { id: "task-3", agent: "dev", input: "干活", parentId: null, rootId: "task-3", depth: 0, hops: 0, source: "api", issueId: null, priority: 0 } as unknown as Task;
  const ctx = { system: "", signal: new AbortController().signal, heartbeat: () => {} };

  const old = new CliRunner(settings, { tmpDir: tmp, hubUrl: () => "http://127.0.0.1:1", cwdFor: () => tmp });
  void old.run(task, agent, ctx);
  await new Promise((r) => setTimeout(r, 700));
  old.handoff();
  const list = CliRunner.readHandoff(tmp);
  assert.ok(list[0].offset! > 1000, "交接时已经读了一大段");

  const next = new CliRunner(settings, { tmpDir: tmp, hubUrl: () => "http://127.0.0.1:1", cwdFor: () => tmp });
  next.adopt(list);
  const out = await next.run(task, agent, ctx);
  assert.equal(out.result, "收工");
  // 只记交接之后的那几条，前面 200 条不重放（重放会把事件循环堵死）
  assert.ok((out.transcript?.length ?? 0) < 200, `接回后只处理新增部分，实际 ${out.transcript?.length}`);
});
