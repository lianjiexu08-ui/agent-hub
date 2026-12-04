/**
 * Antigravity CLI（agy）底座：模型/登录检测与 stream-json 事件解析。
 * agy 的 NDJSON 与 Claude Code、pi 都不同（event / step_update / result 三类），
 * 这里盯住两件最容易错的事：ACTIVE 中间态不能入账，缓存 token 不能重复计费。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, existsSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAgyModels } from "../src/runtimes.ts";
import { CliRunner, promptWithSystem } from "../src/cli.ts";
import { Store } from "../src/db.ts";
import { Settings, RUNTIME_TEMPLATES } from "../src/settings.ts";
import { AgentSchema, type Task } from "../src/types.ts";

test("agy models：未登录时识别成未登录，且不列出模型", () => {
  const raw = "Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.";
  const { login, models } = parseAgyModels(raw);
  assert.equal(login?.ok, false);
  assert.equal(models.length, 0);
});

test("agy models：登录后解析模型表，跳过进度行、表头和当前模型标记", () => {
  const raw = [
    "Fetching available models...",
    "MODEL                 DESCRIPTION",
    "--------------------  -----------",
    "* gemini-3-pro        Gemini 3 Pro    默认",
    "  claude-sonnet-4.5   Claude Sonnet 4.5",
    "  gemini-3-pro        Gemini 3 Pro",
  ].join("\n");
  const { login, models } = parseAgyModels(raw);
  assert.equal(login?.ok, true);
  // 表头、分隔线被跳过；重复的模型只留一个
  assert.deepEqual(models.map((m) => m.id), ["gemini-3-pro", "claude-sonnet-4.5"]);
});

test("agy models：列不出模型时报真实原因，不把报错行当成模型名", () => {
  // 实测输出（写在 stderr）：账号地区受限时 agy models 会一直等到超时
  const { login, models } = parseAgyModels("Fetching available models...\nError: timed out waiting for available models");
  assert.equal(models.length, 0);
  assert.equal(login?.ok, false);
  assert.match(login!.method, /timed out/);
  assert.doesNotMatch(login!.method, /Fetching/, "别把进度行当成失败原因");
});

test("agy：账号地区不可用时说清楚是账号问题，不是没登录", () => {
  const { login } = parseAgyModels("Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.");
  assert.equal(login?.ok, false);
  assert.match(login!.method, /地区/);
});

test("agy models：spinner 转义字符被剥掉，报错认得出来", () => {
  // 实测原始输出：进度条用 \r + 盲文点字符 + ANSI 控制码刷在同一行
  const raw = "\u001b[K⠋ Fetching available models...\r⠙ Fetching available models...\r\u001b[KError: timed out waiting for available models\n";
  const { login, models } = parseAgyModels(raw);
  assert.equal(models.length, 0, "spinner 文字不能被当成模型名");
  assert.match(login!.method, /timed out/);
});

test("agy models：没拿到输出时不声称已登录，也不编造原因", () => {
  const { login, models } = parseAgyModels(null);
  assert.equal(login?.ok, false, "不能默认当成已登录");
  assert.equal(models.length, 0);
  assert.doesNotMatch(login!.method, /已登录/);
});

test("agy 没有追加系统提示词的参数：角色设定并进 prompt", () => {
  const tpl = RUNTIME_TEMPLATES.antigravity;
  assert.ok(!/\{system\}/.test(tpl), "模板里不该有 {system}，agy 没有这个参数");
  assert.ok(/--output-format stream-json/.test(tpl), "必须用 stream-json，否则读不到工具调用和用量");
  assert.ok(/--dangerously-skip-permissions/.test(tpl), "非交互运行必须免确认，否则会卡在权限询问");
  const merged = promptWithSystem(tpl, "你是后端工程师", "修复登录接口");
  assert.ok(merged.startsWith("你是后端工程师"));
  assert.ok(merged.includes("修复登录接口"));
});

test("agy 运行：写入并清理 .agents/mcp_config.json，解析文本/工具/用量", async () => {
  const root = mkdtempSync(join(tmpdir(), "hub-agy-"));
  const bin = join(root, "bin"), cwd = join(root, "wt");
  mkdirSync(bin); mkdirSync(cwd);
  const seen = join(root, "seen.json");
  // 假 agy：记录参数与当时的 .agents/mcp_config.json，再按 agy --output-format stream-json 的格式输出事件
  writeFileSync(join(bin, "agy"), `#!/usr/bin/env node
const fs = require("fs");
const cfg = fs.existsSync(".agents/mcp_config.json") ? JSON.parse(fs.readFileSync(".agents/mcp_config.json", "utf8")) : null;
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), cfg }));
const out = (e) => console.log(JSON.stringify(e));
const cid = "c-1";
out({ event: "init", conversation_id: cid, init: { cwd: process.cwd(), tools: ["run_command"], permission_mode: "always-proceed" } });
out({ event: "step_update", step_update: { conversation_id: cid, step_index: 0, state: "DONE", step_type: "user_input" } });
// ACTIVE 是中间态：不能入账，否则同一段文字和用量会重复计两遍
out({ event: "step_update", step_update: { conversation_id: cid, step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "先说一半", usage: { input_tokens: 999, output_tokens: 999 } } });
out({ event: "step_update", step_update: { conversation_id: cid, step_index: 2, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "npm test" }, output: "ok" }, usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 80 } } });
out({ event: "step_update", step_update: { conversation_id: cid, step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "完成了，测试通过", usage: { input_tokens: 200, output_tokens: 20, cache_read_tokens: 150 } } });
out({ event: "result", result: { conversation_id: cid, status: "SUCCESS", response: "完成了，测试通过", num_turns: 1, usage: { input_tokens: 300, output_tokens: 30, cache_read_tokens: 230, total_tokens: 330 } } });
`);
  chmodSync(join(bin, "agy"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    const store = new Store(":memory:");
    const runner = new CliRunner(new Settings(store), { tmpDir: join(root, "tmp"), hubUrl: () => "http://127.0.0.1:1", cwdFor: () => cwd, taskToken: (id) => `tok-${id}` });
    const agent = AgentSchema.parse({ name: "backend-dev", description: "d", runtime: "antigravity", cliModel: "gemini-3-pro" });
    const task = { id: "t-agy-1", agent: "backend-dev", input: "跑测试" } as unknown as Task;
    const out = await runner.run(task, agent, { system: "你是后端", signal: new AbortController().signal, heartbeat: () => {} });

    const s = JSON.parse(readFileSync(seen, "utf8")) as { args: string[]; cfg: { mcpServers: { hub: { env: Record<string, string> } } } };
    assert.equal(s.args[s.args.indexOf("--model") + 1], "gemini-3-pro");
    assert.ok(s.args.includes("--dangerously-skip-permissions"), "非交互运行必须免确认");
    assert.equal(s.args[s.args.indexOf("--output-format") + 1], "stream-json");
    // agy 没有系统提示词参数：角色设定要在 prompt 里
    assert.match(s.args[s.args.indexOf("-p") + 1], /^你是后端/);
    assert.equal(s.cfg.mcpServers.hub.env.HUB_TASK_ID, "t-agy-1");
    assert.equal(s.cfg.mcpServers.hub.env.HUB_TASK_TOKEN, "tok-t-agy-1");
    assert.equal(existsSync(join(cwd, ".agents/mcp_config.json")), false, "运行结束清理掉");

    assert.equal(out.result, "完成了，测试通过");
    // 只认 DONE：ACTIVE 那条的 999 不能进账。300 = 100 + 200
    assert.deepEqual([out.inputTokens, out.outputTokens], [300, 30]);
    assert.ok(out.cost! > 0, String(out.cost));
    const tools = out.transcript?.filter((m) => Array.isArray(m.content) && (m.content as { type: string }[]).some((b) => b.type === "tool_use"));
    assert.equal(tools?.length, 1, "工具调用进了对话记录");
  } finally { process.env.PATH = oldPath; }
});

test("agy 运行失败：result 只给 context canceled 时，补上 stderr 里的真实原因", async () => {
  const root = mkdtempSync(join(tmpdir(), "hub-agy-elig-"));
  const bin = join(root, "bin"), cwd = join(root, "wt");
  mkdirSync(bin); mkdirSync(cwd);
  // 实测行为：账号不可用时 result 事件只说 context canceled，真正的原因在 stderr
  writeFileSync(join(bin, "agy"), `#!/usr/bin/env node
console.error("error: context canceled");
console.error("E1203 19:28:37.035419 1 printmode.go:298] Print mode: eligibility check failed: context canceled");
console.log(JSON.stringify({ event: "result", result: { conversation_id: "", status: "ERROR", error: "context canceled", finished_reason: "interrupted" } }));
`);
  chmodSync(join(bin, "agy"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    const store = new Store(":memory:");
    const runner = new CliRunner(new Settings(store), { tmpDir: join(root, "tmp"), hubUrl: () => "http://127.0.0.1:1", cwdFor: () => cwd });
    const agent = AgentSchema.parse({ name: "backend-dev", description: "d", runtime: "antigravity", cliModel: "" });
    const task = { id: "t-agy-3", agent: "backend-dev", input: "跑测试" } as unknown as Task;
    await assert.rejects(
      runner.run(task, agent, { system: "s", signal: new AbortController().signal, heartbeat: () => {} }),
      /账号不可用/,
    );
  } finally { process.env.PATH = oldPath; }
});

test("agy 返回失败状态：抛出原因，交给上层兜底换底座", async () => {
  const root = mkdtempSync(join(tmpdir(), "hub-agy-err-"));
  const bin = join(root, "bin"), cwd = join(root, "wt");
  mkdirSync(bin); mkdirSync(cwd);
  writeFileSync(join(bin, "agy"), `#!/usr/bin/env node
console.log(JSON.stringify({ event: "result", result: { conversation_id: "c", status: "ERROR", error: "authentication required" } }));
`);
  chmodSync(join(bin, "agy"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    const store = new Store(":memory:");
    const runner = new CliRunner(new Settings(store), { tmpDir: join(root, "tmp"), hubUrl: () => "http://127.0.0.1:1", cwdFor: () => cwd });
    const agent = AgentSchema.parse({ name: "backend-dev", description: "d", runtime: "antigravity", cliModel: "" });
    const task = { id: "t-agy-2", agent: "backend-dev", input: "跑测试" } as unknown as Task;
    await assert.rejects(
      runner.run(task, agent, { system: "s", signal: new AbortController().signal, heartbeat: () => {} }),
      /authentication required/,
    );
  } finally { process.env.PATH = oldPath; }
});
