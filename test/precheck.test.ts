/**
 * 验收前先跑本地验证：不通过就直接退回执行、不启动验收；通过后合并门禁在同一提交上不再重跑。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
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
import { QA } from "../src/qa.ts";
import { simulatedLLM } from "../src/simulate.ts";
import { AgentSchema } from "../src/types.ts";

const qas: QA[] = [];
after(() => qas.forEach((q) => q.stop()));
const DESC = "批量导入。\n\n验收标准：\n- 支持四列\n- 格式错误的行给出行号提示\n- 一次最多 500 行";

function setup(opt: { simulate?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "hub-precheck-"));
  const store = new Store(":memory:");
  for (const name of ["developer", "tester"]) store.upsertAgent(AgentSchema.parse({ name, description: name }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5, 15], reviewFailRate: 0 }), { maxConcurrency: 8, maxDepth: 3, maxHops: 3 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(root, () => null), simulate: opt.simulate ?? false });
  const p = work.saveProject({ name: "演示", key: "PC" });
  const pp = work.proj(p.id)!;
  pp.repo = { fullName: "x/y", defaultBranch: "main" };
  work["saveProj"](pp);
  return { root, store, settings, runtime, work, p };
}
const setDelivery = (s: ReturnType<typeof setup>, dv: Record<string, unknown>) => { const pp = s.work.proj(s.p.id)!; pp.delivery = { baseBranch: "", mode: "pr", localPath: "", afterMerge: "", ...dv } as never; s.work["saveProj"](pp); };
const log = (s: ReturnType<typeof setup>, key: string) => s.work.detail(key).activity.map((a: { body: string }) => a.body).join("\n");
/** 在工作项目录里建一个有一次提交的 git 仓库 */
function gitDir(s: ReturnType<typeof setup>, key: string) {
  const dir = s.work["workspace"].dir(s.work.proj(s.p.id)!, key);
  mkdirSync(dir, { recursive: true });
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  git("init", "-q"); git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

test("本地验证不通过：记在工作项上，带回失败输出", async () => {
  const s = setup();
  setDelivery(s, { testCmd: "echo 'FAILED tests/test_a.py::test_x'; exit 1" });
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", description: DESC, status: "backlog" });
  const sha = gitDir(s, v.key);
  const held = s.work.find(v.key);
  const r = await s.work["precheck"](held);
  assert.equal(r?.ok, false);
  assert.equal(held.precheck?.sha, sha, "调用方手里的对象也记上，之后保存不会覆盖");
  assert.match(r!.log, /FAILED tests\/test_a\.py::test_x/);
  assert.deepEqual({ sha: s.work.find(v.key).precheck?.sha, ok: s.work.find(v.key).precheck?.ok }, { sha, ok: false });
  assert.match(log(s, v.key), /❌ 本地验证未通过.*不启动验收/s);
});

test("不适用时返回空：没配命令、关掉了、没有工作目录", async () => {
  const s = setup();
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", description: DESC, status: "backlog" });
  gitDir(s, v.key);
  assert.equal(await s.work["precheck"](s.work.find(v.key)), null, "没配命令");
  setDelivery(s, { testCmd: "true", precheck: false });
  assert.equal(await s.work["precheck"](s.work.find(v.key)), null, "关掉了");
  setDelivery(s, { testCmd: "true" });
  const w = await s.work.create({ projectId: s.p.id, title: "另一张", description: DESC, status: "backlog" });
  assert.equal(await s.work["precheck"](s.work.find(w.key)), null, "没有工作目录");
});

test("验收前在同一提交上通过：合并门禁沿用结果，不再跑命令", async () => {
  const s = setup();
  const marker = join(s.root, "ran");
  setDelivery(s, { ci: "local", testCmd: `echo x >> ${marker}` });
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", description: DESC, status: "backlog" });
  const sha = gitDir(s, v.key);
  assert.equal((await s.work["precheck"](s.work.find(v.key)))?.ok, true);
  const i = s.work.find(v.key);
  i.pr = { number: 1, branch: "agent/pc-1", state: "open", checks: "passing", tests: null, local: "branch" } as never;
  s.store.docPut("issues", i.id, i);
  const ci = await s.work["localCi"](s.work.find(v.key), "按项目设置只做本地验证");
  assert.equal(ci.state, "passing");
  assert.equal(ci.sha, sha);
  assert.equal(execFileSync("wc", ["-l", marker], { encoding: "utf8" }).trim().split(/\s+/)[0], "1", "命令只跑了一次");
  assert.match(log(s, v.key), /验收前已在提交 .{7} 上通过，沿用结果/);
});

test("生命周期里：本地验证不通过就退回执行、不启动验收；修好后验证命令通过即算检查通过", async () => {
  const s = setup({ simulate: true });
  const qa = new QA(s.store, s.runtime, s.settings, (id) => s.work.proj(id), true, { stepMs: 2 });
  qa.forceFail = false;
  s.work.qa = qa;
  qas.push(qa);
  let calls = 0;
  const enq = qa.enqueue.bind(qa);
  let queued = 0;
  qa.enqueue = ((...a: Parameters<QA["enqueue"]>) => { queued++; return enq(...a); }) as never;
  s.work["precheck"] = (async () => (++calls === 1 ? { ok: false, cmd: "make test", log: "FAILED test_b" } : { ok: true, cmd: "make test", log: "" })) as never;
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", description: DESC, assignee: "developer", status: "todo" });
  const t0 = Date.now();
  while (!["in_review", "done"].includes(s.work.find(v.key).status)) { if (Date.now() - t0 > 20_000) throw new Error("等待超时"); await new Promise((r) => setTimeout(r, 20)); }
  const i = s.work.find(v.key);
  const tests = i.phases.filter((r) => r.phase === "test");
  assert.equal(tests[0].result, "fail");
  assert.equal(tests[0].note, "验收前的本地验证未通过");
  assert.equal(tests[0].qaRun, undefined, "第一次没有启动验收");
  assert.equal(tests.at(-1)!.result, "pass");
  assert.equal(queued, 0, "验证命令把关，不启动模型验收");
  assert.equal(i.cycle, 1, "没有开新一轮");
  for (const t of s.store.listTasks({})) s.runtime.cancel(t.id);
});
