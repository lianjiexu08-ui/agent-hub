/**
 * 旧版本建的会话没记底座（rt）：升级 / 换底座时不能当成「没变」接着续——
 * 会拿旧底座的会话 ID 去续，CLI 找不到会话、一启动就失败（OPS-496）。
 * 另外 Claude Code 启动阶段的错误在 errors 里（result 为空），要报出来，上层才能认出「会话恢复失败」换新会话自愈。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.ts";
import { Runtime, type CliExecutor } from "../src/runtime.ts";
import { Settings } from "../src/settings.ts";
import { Notifier } from "../src/notify.ts";
import { GitHub } from "../src/github.ts";
import { Linear } from "../src/linear.ts";
import { Workspace } from "../src/workspace.ts";
import { Work } from "../src/work.ts";
import { CliRunner } from "../src/cli.ts";
import { AgentSchema, type Task } from "../src/types.ts";
import { tmpWs } from "./helpers.ts";

const GOOD = "从 CSV 批量创建工作项。\n\n验收标准：\n- 支持标题、描述、负责人、优先级四列\n- 格式错误的行给出行号提示，其余行照常导入\n- 一次最多 500 行";

function setup() {
  const sessions: ({ id: string; resume: boolean } | null)[] = [];
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "dev", runtime: "pi", cliModel: "deepseek/deepseek-v4-pro" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, { create: async () => { throw new Error("不应调用内置模型"); } }, { maxConcurrency: 2, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(tmpWs(), () => null), simulate: true });
  const cli: CliExecutor = {
    run: async (task, agent) => {
      sessions.push(work.sessionFor(task, agent));
      return { result: "做了一点", transcript: [{ role: "user", content: task.input }, { role: "assistant", content: "做了一点" }] };
    },
  };
  runtime.cli = cli;
  const p = work.saveProject({ name: "演示", key: "SR" });
  return { store, work, runtime, sessions, p };
}

test("旧会话没记底座、这次升级到 claude-code：开新会话，不拿 pi 的会话 ID 去续", async () => {
  const { store, work, runtime, sessions, p } = setup();
  const v = await work.create({ projectId: p.id, title: "批量导入", description: GOOD, status: "backlog" });
  const i = work.find(v.key);
  // 旧版本留下的会话：pi 上跑过（started），没有 rt；返工次数已够升级
  Object.assign(i, { assignee: "developer", reqConfirmed: true, reworkLog: [{ kind: "ci", at: "" }, { kind: "senior", at: "" }], session: { id: "pi-old-session", agent: "developer", cycle: i.cycle, started: true, prevTask: null } });
  store.docPut("issues", i.id, i);
  const t = await work.startRun(work.find(v.key), "测试", { resume: true });
  await runtime.waitFor(t!.id);
  assert.ok(work.find(v.key).boost, "升级了");
  assert.notEqual(sessions[0]?.id, "pi-old-session", "没拿 pi 的会话去续");
  assert.equal(sessions[0]?.resume, false, "新会话，不是 --resume");
  assert.equal(work.find(v.key).session?.rt, "claude-code");
});

test("旧会话没记底座、底座没变：照常接着原会话", async () => {
  const { store, work, runtime, sessions, p } = setup();
  const v = await work.create({ projectId: p.id, title: "批量导入", description: GOOD, status: "backlog" });
  const i = work.find(v.key);
  Object.assign(i, { assignee: "developer", reqConfirmed: true, session: { id: "pi-old-session", agent: "developer", cycle: i.cycle, started: true, prevTask: null } });
  store.docPut("issues", i.id, i);
  const t = await work.startRun(work.find(v.key), "测试", { resume: true });
  await runtime.waitFor(t!.id);
  assert.deepEqual(sessions[0], { id: "pi-old-session", resume: true });
});

test("Claude Code 启动阶段报错（result 为空、原因在 errors 里）：把真实原因报出来", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "hub-sessrt-"));
  const fake = join(tmp, "fake-claude.mjs");
  writeFileSync(fake, `process.stdout.write(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, total_cost_usd: 0, errors: ["No conversation found with session ID: abc"] }) + "\\n"); process.stderr.write("No conversation found with session ID: abc\\n"); process.exit(1);`);
  const settings = new Settings(new Store(":memory:"));
  const rts = settings.get().runtimes;
  settings.patch({ runtimes: { ...rts, "claude-code": { ...rts["claude-code"], template: `${process.execPath} ${fake} {prompt}` } } } as never);
  const agent = AgentSchema.parse({ name: "dev", description: "d", runtime: "claude-code", cliModel: "" });
  const task = { id: "task-x", agent: "dev", input: "干活", parentId: null, rootId: "task-x", depth: 0, hops: 0, source: "api", issueId: null, priority: 0 } as unknown as Task;
  const r = new CliRunner(settings, { tmpDir: tmp, hubUrl: () => "http://127.0.0.1:1", cwdFor: () => tmp });
  await assert.rejects(r.run(task, agent, { system: "", signal: new AbortController().signal, heartbeat: () => {} }), /No conversation found with session ID: abc/);
});
