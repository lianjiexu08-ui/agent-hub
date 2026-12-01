/**
 * pi 运行底座：检测（登录、模型）与运行（MCP 桥、-a、输出解析）。用假的 pi 脚本，不调用真实模型。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, existsSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePiListModels, piAuthProviders } from "../src/runtimes.ts";
import { CliRunner } from "../src/cli.ts";
import { Store } from "../src/db.ts";
import { Settings } from "../src/settings.ts";
import { AgentSchema, type Task } from "../src/types.ts";

test("pi --list-models 表格解析；auth.json 只取供应商名", () => {
  const raw = [
    "provider     model                      context  max-out  thinking  images",
    "deepseek     deepseek-v4-pro            1M       384K     yes       no",
    "kimi-coding  k3.1-pro                   1.0M     1.0M     yes       yes",
    "zai          glm-5.4                    1M       131.1K   yes       yes",
    "",
  ].join("\n");
  assert.deepEqual(parsePiListModels(raw).map((m) => m.id), ["deepseek/deepseek-v4-pro", "kimi-coding/k3.1-pro", "zai/glm-5.4"]);
  assert.equal(parsePiListModels(raw)[2].note, "zai · 1M 上下文");
  assert.deepEqual(piAuthProviders(JSON.stringify({ "kimi-coding": { type: "api_key", key: "sk-secret" }, zai: { type: "api_key", key: "x" } })), ["kimi-coding", "zai"]);
  assert.deepEqual(piAuthProviders("not json"), []);
});

test("pi 运行：带 -a，写入并清理 .pi/mcp.json（含 Hub 桥），解析回复与用量", async () => {
  const root = mkdtempSync(join(tmpdir(), "hub-pi-"));
  const bin = join(root, "bin");
  const cwd = join(root, "wt");
  mkdirSync(bin); mkdirSync(cwd);
  const seen = join(root, "seen.json");
  // 假 pi：记录参数与当时的 .pi/mcp.json，再按 pi --mode json 的格式输出事件
  writeFileSync(join(bin, "pi"), `#!/usr/bin/env node
const fs = require("fs");
const cfg = fs.existsSync(".pi/mcp.json") ? JSON.parse(fs.readFileSync(".pi/mcp.json", "utf8")) : null;
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), cfg }));
const out = (e) => console.log(JSON.stringify(e));
out({ type: "session", id: "s1" });
out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "先汇报" }, { type: "toolCall", id: "c1", name: "codemode", arguments: { code: "x" } }], usage: { input: 100, output: 10, cacheRead: 50, cost: { total: 0 } }, stopReason: "toolUse" } });
out({ type: "message_end", message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "已记录" }] } });
out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "完成了，PR 已提交" }], usage: { input: 20, output: 5, cost: { total: 0 } }, stopReason: "stop" } });
out({ type: "agent_end", messages: [] });
`);
  chmodSync(join(bin, "pi"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    const store = new Store(":memory:");
    const runner = new CliRunner(new Settings(store), { tmpDir: join(root, "tmp"), hubUrl: () => "http://127.0.0.1:1", cwdFor: () => cwd, taskToken: (id) => `tok-${id}` });
    const agent = AgentSchema.parse({ name: "frontend-dev", description: "d", runtime: "pi", cliModel: "zai/glm-5.4" });
    const task = { id: "t-pi-1", agent: "frontend-dev", input: "做页面" } as unknown as Task;
    const sizes: number[] = [];
    const out = await runner.run(task, agent, { system: "你是前端", signal: new AbortController().signal, heartbeat: () => {}, progress: (t) => sizes.push(t.length) });
    assert.deepEqual(sizes, [2, 3, 4], "每来一条消息就把对话记录推给界面（不必等运行结束）");
    const s = JSON.parse(readFileSync(seen, "utf8")) as { args: string[]; cfg: { mcpServers: { hub: { env: Record<string, string> } } } };
    assert.ok(s.args.includes("-a"), "带 -a 才会读项目里的 .pi/mcp.json");
    assert.equal(s.args[s.args.indexOf("--model") + 1], "zai/glm-5.4");
    assert.match(s.args[s.args.indexOf("--append-system-prompt") + 1], /mcp__hub__report_phase/, "告诉模型 Hub 工具在哪");
    assert.equal(s.cfg.mcpServers.hub.env.HUB_TASK_ID, "t-pi-1");
    assert.equal(s.cfg.mcpServers.hub.env.HUB_TASK_TOKEN, "tok-t-pi-1");
    // pi 的 timeout 单位是秒：24 小时 = 86400。按毫秒填会让定时器溢出、连接立刻失败（实测踩过）
    assert.equal((s.cfg.mcpServers.hub as unknown as { timeout: number }).timeout, 86400);
    assert.equal(existsSync(join(cwd, ".pi/mcp.json")), false, "运行结束清理掉");
    assert.equal(out.result, "完成了，PR 已提交");
    // pi 没给价格（cost 0）时按 Hub 的价格估算（这里没配，按 $4 / $20）：不再记成 0，预算熔断才拦得住
    assert.deepEqual([out.inputTokens, out.outputTokens], [170, 15]);
    assert.ok(out.cost! > 0, String(out.cost));
    assert.equal(out.transcript?.filter((m) => m.role === "assistant").length, 2);
  } finally { process.env.PATH = oldPath; }
});

test("工作目录里原本就有 .pi/mcp.json：运行期间替换，结束后原样还原", async () => {
  const { placeHubFile } = await import("../src/cli.ts");
  const cwd = mkdtempSync(join(tmpdir(), "hub-pi-own-"));
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi/mcp.json"), '{"mcpServers":{"mine":{}}}');
  const restore = placeHubFile(cwd, ".pi/mcp.json", { mcpServers: { hub: { env: { HUB_TASK_ID: "x" } } } });
  assert.match(readFileSync(join(cwd, ".pi/mcp.json"), "utf8"), /HUB_TASK_ID/);
  restore();
  assert.equal(readFileSync(join(cwd, ".pi/mcp.json"), "utf8"), '{"mcpServers":{"mine":{}}}');
});

/** 用假 pi 跑一次，返回结果或错误 */
async function runFakePi(lines: object[]) {
  const root = mkdtempSync(join(tmpdir(), "hub-pi-retry-"));
  const bin = join(root, "bin"); const cwd = join(root, "wt");
  mkdirSync(bin); mkdirSync(cwd);
  writeFileSync(join(bin, "pi"), `#!/usr/bin/env node\nfor (const e of ${JSON.stringify(lines)}) console.log(JSON.stringify(e));\n`);
  chmodSync(join(bin, "pi"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    const runner = new CliRunner(new Settings(new Store(":memory:")), { tmpDir: join(root, "tmp"), hubUrl: () => "http://127.0.0.1:1", cwdFor: () => cwd, taskToken: (id) => `tok-${id}` });
    const agent = AgentSchema.parse({ name: "backend-dev", description: "d", runtime: "pi", cliModel: "x/y" });
    return await runner.run({ id: "t-retry", agent: "backend-dev", input: "做" } as unknown as Task, agent, { system: "s", signal: new AbortController().signal, heartbeat: () => {} });
  } finally { process.env.PATH = oldPath; }
}
const TIMEOUT = "Request timed out.: Connect Timeout Error (attempted address: console.cloudrouter.online:443, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)";
const failed = { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: TIMEOUT, usage: {} } };
const ok = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "完成" }], stopReason: "stop", usage: { input: 1, output: 1 } } };

test("pi 一次请求超时后自己重试成功：Hub 不能抢先中止，运行照常完成", async () => {
  const out = await runFakePi([failed, { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: TIMEOUT }, ok, { type: "auto_retry_end", success: true, attempt: 1 }, { type: "agent_end", messages: [] }]);
  assert.equal(out.result, "完成");
});

test("pi 重试用尽仍失败：按失败处理，错误原样带出（交给 Hub 的网络重试）", async () => {
  await assert.rejects(runFakePi([failed, { type: "auto_retry_start", attempt: 1 }, failed, { type: "auto_retry_end", success: false, attempt: 3, finalError: TIMEOUT }]), /Connect Timeout/);
  await assert.rejects(runFakePi([failed, { type: "agent_end", messages: [] }]), /Connect Timeout/);
});

test("续跑：pi 带上同一个 --session-id；智能体说过话后通知会话已有内容", async () => {
  const root = mkdtempSync(join(tmpdir(), "hub-pi-sess-"));
  const bin = join(root, "bin"); const cwd = join(root, "wt");
  mkdirSync(bin); mkdirSync(cwd);
  const seen = join(root, "args.json");
  writeFileSync(join(bin, "pi"), `#!/usr/bin/env node
require("fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "接着做" }], stopReason: "stop", usage: {} } }));
console.log(JSON.stringify({ type: "agent_end", messages: [] }));
`);
  chmodSync(join(bin, "pi"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    const runner = new CliRunner(new Settings(new Store(":memory:")), { tmpDir: join(root, "tmp"), hubUrl: () => "http://127.0.0.1:1", cwdFor: () => cwd, taskToken: (id) => `tok-${id}` });
    const started: string[] = [];
    runner.sessionFor = () => ({ id: "sess-123", resume: true });
    runner.onSessionStarted = (_t, id) => started.push(id);
    const agent = AgentSchema.parse({ name: "backend-dev", description: "d", runtime: "pi", cliModel: "x/y" });
    await runner.run({ id: "t-sess", agent: "backend-dev", input: "继续" } as unknown as Task, agent, { system: "s", signal: new AbortController().signal, heartbeat: () => {} });
    const args = JSON.parse(readFileSync(seen, "utf8")) as string[];
    assert.equal(args[args.indexOf("--session-id") + 1], "sess-123");
    assert.deepEqual(started, ["sess-123"]);
  } finally { process.env.PATH = oldPath; }
});

test("pi 压缩点：40 万窗口的模型压到 10 万（reserveTokens = 窗口 - 10 万）；窗口小或查不到就不管", async () => {
  const { piCompactReserve, piContextWindow } = await import("../src/runtimes.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const f = join(mkdtempSync(join(tmpdir(), "hub-pi-models-")), "models.json");
  writeFileSync(f, JSON.stringify({ providers: { "cloudrouter-openai": { models: [{ id: "gpt-6.2-astra", contextWindow: 400000 }, { id: "small", contextWindow: 110000 }] } } }));
  assert.equal(piContextWindow("cloudrouter-openai/gpt-6.2-astra", f), 400000);
  assert.equal(piContextWindow("cloudrouter-openai/none", f), null);
  assert.equal(piCompactReserve("x", 400000, 100000), 300000);
  assert.equal(piCompactReserve("x", 110000, 100000), null, "窗口本来就小：沿用 pi 默认");
  assert.equal(piCompactReserve("x", null, 100000), null);
  assert.equal(piCompactReserve("x", 400000, 0), null, "设成 0 不管");
});
