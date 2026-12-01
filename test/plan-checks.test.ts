/**
 * 拆单第二步：验收标准按检查方式逐条出结果——命令逐条跑、测试核对写了没有、
 * 评审判断由独立评审逐条给结论，没通过的带着结果交回开发。
 */
import { test, after } from "node:test";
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
import { QA } from "../src/qa.ts";
import { simulatedLLM } from "../src/simulate.ts";
import { AgentSchema } from "../src/types.ts";
import { parseJudgements, testRef } from "../src/breakdown.ts";

const qas: QA[] = [];
after(() => qas.forEach((q) => q.stop()));
function setup(simulate = false) {
  const root = mkdtempSync(join(tmpdir(), "hub-checks-"));
  const store = new Store(":memory:");
  for (const name of ["developer", "tester"]) store.upsertAgent(AgentSchema.parse({ name, description: name }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5, 15], reviewFailRate: 0 }), { maxConcurrency: 8, maxDepth: 3, maxHops: 3 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(root, () => null), simulate });
  const p = work.saveProject({ name: "演示", key: "PK" });
  const pp = work.proj(p.id)!;
  pp.repo = { fullName: "x/y", defaultBranch: "main" };
  work["saveProj"](pp);
  return { root, store, settings, runtime, work, p };
}
const CHECKS = [
  { text: "ssrf.py 已删除", check: "cmd" as const, how: "test ! -e app/ssrf.py" },
  { text: "冷却期内返回 429", check: "test" as const, how: "tests/test_hooks.py::test_cooldown" },
  { text: "列表能筛选", check: "page" as const, how: "打开列表 → 筛选" },
  { text: "样式一致", check: "judge" as const, how: "对比现有控件" },
];
function workdir(s: ReturnType<typeof setup>, key: string) {
  const dir = s.work["workspace"].dir(s.work.proj(s.p.id)!, key);
  mkdirSync(join(dir, "app"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

test("解析：测试引用、评审逐条结论", () => {
  assert.deepEqual(testRef("tests/a.py::TestX::test_y"), { file: "tests/a.py", name: "test_y" });
  assert.deepEqual(testRef("./test/a.test.ts"), { file: "test/a.test.ts", name: "" });
  const j = parseJudgements("看过了。\n标准 2：通过 — 用例覆盖了冷却\n标准 4：不通过 — 下拉框没用统一组件\n结论：需要修改");
  assert.deepEqual([...j.keys()], [2, 4]);
  assert.equal(j.get(4)!.pass, false);
  assert.match(j.get(4)!.why, /统一组件/);
});

test("逐条检查：命令没过、测试没写 → 记为没通过；页面和评审类留待后面", async () => {
  const s = setup();
  const v = await s.work.create({ projectId: s.p.id, title: "推送限流", description: "x", status: "backlog", checks: CHECKS });
  const dir = workdir(s, v.key);
  writeFileSync(join(dir, "app/ssrf.py"), "x");
  const r = await s.work["runPlannedChecks"](s.work.find(v.key), true);
  assert.deepEqual(r!.failed, [0, 1]);
  const res = s.work.find(v.key).checkResults!;
  assert.deepEqual(res.map((x) => x?.status), ["fail", "fail", "pending", "pending"]);
  assert.match(res[1]!.note, /没有找到测试文件 tests\/test_hooks\.py/);
  assert.match(r!.report, /1\. ssrf\.py 已删除（命令）/);
});

test("逐条检查：修好后通过；没有验证命令时测试类待评审核对", async () => {
  const s = setup();
  const v = await s.work.create({ projectId: s.p.id, title: "推送限流", description: "x", status: "backlog", checks: CHECKS });
  const dir = workdir(s, v.key);
  writeFileSync(join(dir, "tests/test_hooks.py"), "def test_cooldown():\n    pass\n");
  const ok = await s.work["runPlannedChecks"](s.work.find(v.key), true);
  assert.deepEqual(ok!.failed, []);
  assert.deepEqual(s.work.find(v.key).checkResults!.map((x) => x?.status), ["pass", "pass", "pending", "pending"]);
  await s.work["runPlannedChecks"](s.work.find(v.key), null);
  assert.equal(s.work.find(v.key).checkResults![1]!.status, "pending", "没有验证命令：写了但不知道过没过");
  writeFileSync(join(dir, "tests/test_hooks.py"), "def test_other():\n    pass\n");
  const miss = await s.work["runPlannedChecks"](s.work.find(v.key), true);
  assert.match(s.work.find(v.key).checkResults![1]!.note, /里没有用例 test_cooldown/);
  assert.deepEqual(miss!.failed, [1]);
});

test("没有拆单检查的单不受影响", async () => {
  const s = setup();
  const v = await s.work.create({ projectId: s.p.id, title: "普通单", description: "x", status: "backlog" });
  workdir(s, v.key);
  assert.equal(await s.work["runPlannedChecks"](s.work.find(v.key), true), null);
});

test("生命周期里：验收标准检查没过就交回执行，带着逐条结果；修好后检查通过", async () => {
  const s = setup(true);
  const qa = new QA(s.store, s.runtime, s.settings, (id) => s.work.proj(id), true, { stepMs: 2 });
  s.work.qa = qa;
  qas.push(qa);
  let calls = 0;
  s.work["precheck"] = (async () => ({ ok: true, cmd: "make test", log: "" })) as never;
  s.work["runPlannedChecks"] = (async () => (++calls === 1 ? { failed: [0], report: "1. ssrf.py 已删除（命令）\n`test ! -e app/ssrf.py` 没通过" } : { failed: [], report: "" })) as never;
  const v = await s.work.create({ projectId: s.p.id, title: "推送限流", description: "x", assignee: "developer", status: "todo", checks: CHECKS });
  const t0 = Date.now();
  while (!["in_review", "done"].includes(s.work.find(v.key).status)) { if (Date.now() - t0 > 20_000) throw new Error("等待超时"); await new Promise((r) => setTimeout(r, 20)); }
  const i = s.work.find(v.key);
  const tests = i.phases.filter((r) => r.phase === "test");
  assert.deepEqual(tests.map((r) => r.result), ["fail", "pass"]);
  assert.match(tests[0].note, /1 条验收标准的检查没通过/);
  for (const t of s.store.listTasks({})) s.runtime.cancel(t.id);
});
