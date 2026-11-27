/**
 * tester 报「没验完」与「发现缺陷」要区别对待：没验完不退回开发（它没东西可改），补验一次就好。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";
import { Runtime } from "../src/runtime.ts";
import { Settings } from "../src/settings.ts";
import { QA } from "../src/qa.ts";
import { simulatedLLM } from "../src/simulate.ts";

const qas: QA[] = [];
after(() => qas.forEach((q) => q.stop()));

const CASES = (...sts: (string | null)[]) => sts.map((status, n) => ({
  id: `c${n + 1}`, criterion: n, kind: "browser", title: `标准${n + 1}`, mutates: [], status,
  note: status === "unverified" ? "环境缺数据，没能验" : status === "failed" ? "点保存报 500" : "没问题", steps: [],
}));

function run(cases: unknown[], id = "qr_1") {
  const store = new Store(":memory:");
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [1, 2] }), { maxConcurrency: 1, maxDepth: 1, maxHops: 1 });
  const qa = new QA(store, runtime, new Settings(store), () => undefined, true, { stepMs: 1 });
  qas.push(qa);
  store.docPut("qa_runs", id, {
    id, issueKey: "OPS-9", title: "t", projectId: "p", pr: null, hotfix: false, priority: 0, status: "running", trigger: "post-merge",
    browser: "b-1", env: "http://127.0.0.1:8100", account: null, mutates: [], queuedAt: "", wait: null, cursor: null, simulated: false, cases,
  });
  return { qa, store, id };
}

test("只有「没验完」没有缺陷：标 onlyUnverified，说明里写清没发现缺陷", async () => {
  const { qa, id } = run(CASES("passed", "passed", "unverified"));
  qa["finish"](qa.run(id)!);
  const res = await qa.wait(id);
  assert.equal(res.passed, false, "没验完不能算通过");
  assert.equal(res.onlyUnverified, true);
  assert.deepEqual(res.unverified, ["c3"]);
  assert.match(res.note, /2\/3 通过，1 条没验完（没发现缺陷）/);
  assert.match(qa.failureReport(id), /◌ c3 标准3（没验完，不是发现缺陷）/);
});

test("有一条真失败：不算 onlyUnverified，照常按缺陷处理", async () => {
  const { qa, id } = run(CASES("passed", "unverified", "failed"));
  qa["finish"](qa.run(id)!);
  const res = await qa.wait(id);
  assert.equal(res.onlyUnverified, false);
  assert.match(res.note, /未通过：点保存报 500/);
});

test("全通过：照常通过", async () => {
  const { qa, id } = run(CASES("passed", "passed"));
  qa["finish"](qa.run(id)!);
  const res = await qa.wait(id);
  assert.equal(res.passed, true);
  assert.equal(res.onlyUnverified, false);
});
