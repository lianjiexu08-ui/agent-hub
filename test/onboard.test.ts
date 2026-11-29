/**
 * 新项目自动接入（issue #11）：检查仓库识别命令和受保护路径；试跑后给出本地验证命令；逐项采纳写进项目配置。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Store } from "../src/db.ts";
import { Runtime } from "../src/runtime.ts";
import { Settings } from "../src/settings.ts";
import { Notifier } from "../src/notify.ts";
import { GitHub } from "../src/github.ts";
import { Linear } from "../src/linear.ts";
import { Workspace } from "../src/workspace.ts";
import { Work } from "../src/work.ts";
import { simulatedLLM } from "../src/simulate.ts";
import { AgentSchema } from "../src/types.ts";
import { makeTargets } from "../src/onboard.ts";

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "ignore" });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "hub-onboard-"));
  const remote = join(root, "remote.git");
  git(root, "init", "--bare", "-b", "main", remote);
  const src = join(root, "src");
  git(root, "clone", remote, src);
  writeFileSync(join(src, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", scripts: { test: "node -e \"process.exit(0)\"", lint: "node -e \"console.error('lint 挂了'); process.exit(1)\"" } }));
  writeFileSync(join(src, "README.md"), "# x\n");
  mkdirSync(join(src, "db", "migrations"), { recursive: true });
  writeFileSync(join(src, "db", "migrations", "001.sql"), "select 1;\n");
  git(src, "add", "-A"); git(src, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"); git(src, "push", "-q", "origin", "HEAD:main");
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "architect", description: "a" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5, 15] }), { maxConcurrency: 2, maxDepth: 1, maxHops: 1 });
  const ws = new Workspace(join(root, "ws"), () => "token");
  ws.remoteUrl = () => remote;
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: ws, simulate: false });
  const p = work.saveProject({ name: "演示", key: "OB" });
  const pp = work.proj(p.id)!; pp.repo = { fullName: "x/y", defaultBranch: "main" }; work["saveProj"](pp);
  return { work, settings, runtime, p, root };
}

test("Makefile：有细分目标就不要总目标，端到端放最后", () => {
  const d = mkdtempSync(join(tmpdir(), "hub-mk-"));
  writeFileSync(join(d, "Makefile"), "test:\n\ttrue\ntest-backend:\n\ttrue\ntest-e2e:\n\ttrue\nlint:\n\ttrue\nbuild:\n\ttrue\n");
  assert.deepEqual(makeTargets(d), ["test-backend", "lint", "test-e2e"]);
});

test("检查：识别安装和验证命令、受保护路径；不执行任何命令", async () => {
  const s = setup();
  const o = await s.work.inspectRepo(s.p.id);
  assert.equal(o.status, "inspected");
  assert.deepEqual(o.commands.map((c) => c.cmd), ["npm install --no-audit --no-fund", "npm run test", "npm run lint"]);
  assert.ok(o.commands.every((c) => c.ok === undefined), "还没执行");
  assert.ok(o.items.some((x) => x.kind === "path" && x.value === "db/migrations/**"));
});

test("试跑：通过的命令组成本地验证命令，失败的写进问题；采纳后写进项目配置", async () => {
  const s = setup();
  await s.work.inspectRepo(s.p.id);
  const o = await s.work.trialOnboard(s.p.id);
  assert.equal(o.status, "tried");
  const lint = o.commands.find((c) => c.cmd === "npm run lint")!;
  assert.equal(lint.ok, false);
  assert.match(lint.tail ?? "", /lint 挂了/);
  const tc = o.items.find((x) => x.kind === "testCmd")!;
  assert.equal(tc.value, "npm install --no-audit --no-fund && npm run test");
  assert.ok(o.problems.some((x) => /试跑失败：`npm run lint`/.test(x)));
  assert.equal(o.items.find((x) => x.kind === "ci")?.value, "local", "没有 GitHub CI 信息时建议本地验证");
  s.work.applyOnboard(s.p.id, "testCmd", true);
  s.work.applyOnboard(s.p.id, "ci", true);
  s.work.applyOnboard(s.p.id, "path:db/migrations/**", true);
  const pp = s.work.proj(s.p.id)!;
  assert.equal(pp.delivery?.testCmd, tc.value);
  assert.equal(pp.delivery?.ci, "local");
  assert.ok(s.settings.guard().protectedPaths.includes("db/migrations/**"));
  assert.equal(s.work.onboardOf(s.p.id)!.items.find((x) => x.id === "testCmd")!.status, "applied");
});

test("项目知识初稿：交给 architect 撰写，采纳后进入项目知识", async () => {
  const s = setup();
  await s.work.inspectRepo(s.p.id);
  s.runtime.callAgent = (async () => ({ taskId: "t", status: "completed", result: '```json\n{"items":[{"kind":"测试","text":"测试用 node 脚本，npm run test 运行。"}]}\n```', error: null, timedOut: false })) as never;
  const o = await s.work.draftKnowledge(s.p.id);
  const k = o.items.find((x) => x.kind === "knowledge")!;
  s.work.applyOnboard(s.p.id, k.id, true);
  assert.ok(s.settings.knowledge(s.p.id).some((x) => x.text === "测试用 node 脚本，npm run test 运行。" && x.kind === "测试"));
});
