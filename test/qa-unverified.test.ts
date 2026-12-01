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

test("tester 判断本机验不了、其余都通过：没发现缺陷就按通过，不补验", async () => {
  const { qa, id } = run(CASES("passed", "passed", "unverified"));
  qa["finish"](qa.run(id)!);
  const res = await qa.wait(id);
  assert.equal(res.passed, true, "代码层面没问题，验不了的不拦");
  assert.match(res.note, /2\/3 通过，1 条本机验不了（没发现缺陷，按通过处理）/);
});

test("测试没跑起来 / 一条都没验过：没验完不能算通过，照常补验", async () => {
  const cs = CASES("passed", "unverified"); cs[1].note = "测试智能体没有汇报这条用例（没验完，补验即可）";
  const a = run(cs, "qr_infra");
  a.qa["finish"](a.qa.run("qr_infra")!);
  const r1 = await a.qa.wait("qr_infra");
  assert.equal(r1.passed, false);
  assert.equal(r1.onlyUnverified, true);
  assert.match(a.qa.failureReport("qr_infra"), /◌ c2 标准2（没验完，不是发现缺陷）/);
  const b = run(CASES("unverified", "unverified"), "qr_none");
  b.qa["finish"](b.qa.run("qr_none")!);
  assert.equal((await b.qa.wait("qr_none")).passed, false, "一条都没验过");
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

/** 直接调 report_case 工具（和 tester 调用时一样） */
async function report(qa: QA, store: Store, id: string, input: Record<string, string>) {
  const r = qa.run(id)!; r.taskId = "t-" + id; store.docPut("qa_runs", id, r);
  const tool = (qa as unknown as { runtime: { extraTools: Map<string, { run: (raw: unknown, ctx: unknown) => Promise<{ content: string; isError?: boolean }> }> } }).runtime.extraTools.get("report_case")!;
  return tool.run(input, { task: { id: "t-" + id, parentId: null } });
}

test("合并前检查：页面类标准报 deferred，不算没通过、不算没验完，说明里写留到合并后", async () => {
  const { qa, store, id } = run(CASES("passed", null), "qr_ck");
  const r = qa.run(id)!; r.stage = "check"; r.trigger = "lifecycle"; store.docPut("qa_runs", id, r);
  const out = await report(qa, store, id, { case_id: "c2", status: "deferred", note: "要在页面上看显示效果" });
  assert.ok(!out.isError, out.content);
  qa["finish"](qa.run(id)!);
  const res = await qa.wait(id);
  assert.equal(res.passed, true, "deferred 不拦合并");
  assert.equal(res.onlyUnverified, false);
  assert.match(res.note, /合并前检查 1\/1 通过，1 条留到合并后的页面验收/);
});

test("合并后的页面验收不能报 deferred：这是最后一道", async () => {
  const { qa, store, id } = run(CASES("passed", null), "qr_pm");
  const out = await report(qa, store, id, { case_id: "c2", status: "deferred", note: "x" });
  assert.equal(out.isError, true);
  assert.match(out.content, /只能在合并前检查里用/);
});

test("验收超时：从测试任务真正开始跑算起（排队不计）；超时停掉，没汇报的用例记为没验完，可以补验", async () => {
  const { qa, store, id } = run(CASES("passed", null), "qr_to");
  const r = qa.run(id)!;
  r.taskId = "t-timeout"; r.startedAt = new Date(Date.now() - 90 * 60_000).toISOString();
  store.docPut("qa_runs", id, r);
  const cancelled: string[] = [];
  (qa as unknown as { runtime: { cancel: (id: string) => void } }).runtime.cancel = (tid) => { cancelled.push(tid); };
  // 测试任务还在排队等名额：排了 90 分钟也不算超时
  const task = { id: "t-timeout", status: "pending" } as Record<string, unknown>;
  const realGet = store.getTask.bind(store);
  store.getTask = ((tid: string) => (tid === "t-timeout" ? task : realGet(tid))) as never;
  qa.tick();
  assert.deepEqual(cancelled, [], "还没开始跑，不计时");
  assert.equal(qa.run(id)!.runningAt, undefined);
  // 开始跑了：记下开始时间
  task.status = "running";
  qa.tick();
  assert.ok(qa.run(id)!.runningAt, "开始跑时记下时间");
  // 真正跑满 40 分钟才停
  const r2 = qa.run(id)!; r2.runningAt = new Date(Date.now() - 41 * 60_000).toISOString(); store.docPut("qa_runs", id, r2);
  qa.tick();
  assert.deepEqual(cancelled, ["t-timeout"]);
  assert.equal(qa.run(id)!.timedOut, true);
  qa["finishReal"](qa.run(id)!, { status: "cancelled", error: "cancelled" } as never);
  const res = await qa.wait(id);
  assert.equal(res.onlyUnverified, true, "超时不算发现缺陷");
  assert.match(res.note, /验收超过 40 分钟还没做完/);
});

test("测试智能体没跑起来（余额不足等）或没汇报就结束：没给结论的用例记为没验完，不算发现缺陷", async () => {
  for (const [st, err, re] of [["failed", "429 insufficient_quota", /测试运行失败：429/], ["completed", null, /没有汇报这条用例/], ["cancelled", "cancelled", /测试运行已取消/]] as const) {
    const { qa, id } = run(CASES("passed", null, null), `qr_inf_${st}`);
    qa["finishReal"](qa.run(id)!, { status: st, error: err } as never);
    const res = await qa.wait(id);
    assert.equal(res.onlyUnverified, true, `${st}：不是缺陷`);
    assert.deepEqual(res.unverified, ["c2", "c3"]);
    assert.match(qa.run(id)!.cases[1].note!, re);
  }
});

test("依赖别的工作项：deferred + depends_on 不算没验完、不补验；校验编号；合并后页面验收不允许", async () => {
  const issues: Record<string, { key: string; hubKey: string; status: string }> = {
    "OPS-427": { key: "OPS-427", hubKey: "OPS-545", status: "in_progress" },
    "OPS-100": { key: "OPS-100", hubKey: "OPS-100", status: "done" },
    "OPS-9": { key: "OPS-9", hubKey: "OPS-9", status: "in_progress" },
  };
  const { qa, store, id } = run(CASES("passed", null), "qr_dep");
  const r = qa.run(id)!; r.trigger = "lifecycle"; store.docPut("qa_runs", id, r);
  qa.resolveIssue = (ref) => issues[ref] ?? null;
  const bad = async (dep: string, re: RegExp) => { const o = await report(qa, store, id, { case_id: "c2", status: "deferred", note: "x", depends_on: dep }); assert.equal(o.isError, true, dep); assert.match(o.content, re); };
  await bad("OPS-999", /找不到工作项/);
  await bad("OPS-9", /不能是这张单自己/);
  await bad("OPS-100", /已经完成/);
  const ok = await report(qa, store, id, { case_id: "c2", status: "deferred", note: "同型回归通过，缺真实批次", depends_on: "OPS-427" });
  assert.ok(!ok.isError, ok.content);
  qa["finish"](qa.run(id)!);
  const res = await qa.wait(id);
  assert.equal(res.passed, true);
  assert.equal(res.onlyUnverified, false);
  assert.match(res.note, /1 条依赖 OPS-427/);
  assert.deepEqual(res.deferredTo, [{ title: "标准2", dependsOn: "OPS-427", note: "同型回归通过，缺真实批次" }]);
  // 合并后的页面验收：不能再往外推
  const pm = run(CASES("passed", null), "qr_dep_pm");
  pm.qa.resolveIssue = (ref) => issues[ref] ?? null;
  const o = await report(pm.qa, pm.store, "qr_dep_pm", { case_id: "c2", status: "deferred", note: "x", depends_on: "OPS-427" });
  assert.equal(o.isError, true);
  assert.match(o.content, /最后一道/);
});
