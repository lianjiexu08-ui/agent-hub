/**
 * 验收（测试阶段）被重启打断：测试由 Hub 在 report_phase(do) 里跑，智能体汇报不了「测试」。
 * 恢复时退回执行阶段末尾，让智能体重新 report_phase(do) 触发验收，而不是让它「接着测试」然后提前收工。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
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

test("重启时正在验收：退回执行阶段，续跑提示要求重新 report_phase(do)", async () => {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "developer" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5000, 6000] }), { maxConcurrency: 1, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace("/tmp/agent-hub-test-ws", () => null), simulate: false });
  const p = work.saveProject({ name: "演示", key: "RT" });
  const v = await work.create({ projectId: p.id, title: "审计日志", status: "backlog" });
  const i = work.find(v.key);
  const t0 = new Date().toISOString();
  Object.assign(i, { status: "in_progress", assignee: "developer", cycle: 1, phase: "test", phases: [
    { phase: "do", cycle: 1, result: "pass", startedAt: t0, endedAt: t0, note: "" },
    { phase: "test", cycle: 1, result: "active", startedAt: t0, endedAt: null, note: "" },
  ] });
  store.docPut("issues", i.id, i);
  (work as unknown as { reconcile: () => void }).reconcile();
  const cur = work.find(v.key);
  assert.equal(cur.phase, "do");
  assert.equal(cur.retest, true);
  assert.equal(cur.phases.find((r) => r.phase === "test")?.result, "cancelled");
  const input = (work as unknown as { continueInput: (x: typeof cur) => string }).continueInput(cur);
  assert.match(input, /report_phase\(phase="do"\)/);
  assert.match(input, /不要重做执行阶段，也不要自己测试或汇报测试阶段/);
  assert.match(input, /超时设 1 小时/);
  // 不让 3 秒后的自动续跑真的拉起运行
  cur.status = "done";
  store.docPut("issues", cur.id, cur);
});

test("智能体换了底座 / 模型：旧会话接不上，不再拿旧会话续跑", async () => {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "developer", runtime: "pi", cliModel: "deepseek/deepseek-v4-pro" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5000, 6000] }), { maxConcurrency: 1, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace("/tmp/agent-hub-test-ws", () => null), simulate: false });
  const p = work.saveProject({ name: "演示", key: "RS" });
  const v = await work.create({ projectId: p.id, title: "x", status: "backlog" });
  const i = work.find(v.key);
  const task = { id: "t1", agent: "developer", issueId: i.id, parentId: null, source: "issue" } as never;
  Object.assign(i, { assignee: "developer", session: { id: "s-old", agent: "developer", cycle: 1, started: true, rt: "claude-code sonnet" } });
  store.docPut("issues", i.id, i);
  assert.equal(work.sessionFor(task), null, "换了底座：开新会话");
  Object.assign(i, { session: { id: "s-same", agent: "developer", cycle: 1, started: true, rt: "pi deepseek/deepseek-v4-pro" } });
  store.docPut("issues", i.id, i);
  assert.deepEqual(work.sessionFor(task), { id: "s-same", resume: true });
  Object.assign(i, { session: { id: "s-legacy", agent: "developer", cycle: 1, started: true } });
  store.docPut("issues", i.id, i);
  assert.deepEqual(work.sessionFor(task), { id: "s-legacy", resume: true }, "老数据没记底座：照旧接上");
});

test("测试阶段还没排上验收就被重启打断：重发的 report_phase(do) 重新走测试，不报「当前阶段是测试」", async () => {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "developer" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5000, 6000] }), { maxConcurrency: 1, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace("/tmp/agent-hub-test-ws", () => null), simulate: false });
  const enqueued: string[] = [];
  work.qa = {
    enqueue: (issue: { hubKey?: string; key: string }) => { enqueued.push(issue.hubKey ?? issue.key); return "qr_new"; },
    wait: async () => ({ passed: true, note: "验收 1/1 通过", cases: 1 }),
    runsFor: () => [],
    run: () => null,
  } as never;
  const p = work.saveProject({ name: "演示", key: "RQ" });
  const v = await work.create({ projectId: p.id, title: "审计日志", status: "backlog" });
  const i = work.find(v.key);
  const t0 = new Date().toISOString();
  // 测试阶段记录上没有 qaRun：重启时正在跑验收前的本地验证，验收还没排上
  Object.assign(i, { status: "in_progress", assignee: "developer", cycle: 1, phase: "test", reqConfirmed: true, phases: [
    { phase: "do", cycle: 1, result: "pass", startedAt: t0, endedAt: t0, note: "" },
    { phase: "test", cycle: 1, result: "active", startedAt: t0, endedAt: null, note: "" },
  ] });
  store.docPut("issues", i.id, i);
  const task = { id: "t-rq", agent: "developer", issueId: i.id, parentId: null, rootId: "t-rq", source: "issue" } as never;
  const out = await (work as unknown as { reportPhase: (t: unknown, x: unknown, s: AbortSignal) => Promise<string> })
    .reportPhase(task, { phase: "do", result: "pass", note: "做完了" }, new AbortController().signal);
  assert.doesNotMatch(out, /当前阶段是「测试」/);
  assert.deepEqual(enqueued, [work.hubKey(work.find(v.key))], "重新排了验收（按 Hub 内部编号）");
  const cur = work.find(v.key);
  assert.equal(cur.phases.filter((r) => r.phase === "test")[0].result, "cancelled", "中断的那次测试作废");
  cur.status = "done";
  store.docPut("issues", cur.id, cur);
});

test("测试已过、评审阶段记录还没建起来就被打断：智能体汇报评审结论时补上记录照常登记，不报「没有进行中的阶段」", async () => {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "developer" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5000, 6000] }), { maxConcurrency: 1, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace("/tmp/agent-hub-test-ws", () => null), simulate: false });
  const p = work.saveProject({ name: "演示", key: "RV" });
  const v = await work.create({ projectId: p.id, title: "对账窄表", status: "backlog" });
  const i = work.find(v.key);
  const t0 = new Date().toISOString();
  Object.assign(i, { status: "in_progress", assignee: "developer", cycle: 3, phase: null, reqConfirmed: true, phases: [
    { phase: "understand", cycle: 3, result: "pass", startedAt: t0, endedAt: t0, note: "" },
    { phase: "plan", cycle: 3, result: "pass", startedAt: t0, endedAt: t0, note: "" },
    { phase: "do", cycle: 3, result: "pass", startedAt: t0, endedAt: t0, note: "" },
    { phase: "test", cycle: 3, result: "pass", startedAt: t0, endedAt: t0, note: "合并前检查 4/4 通过" },
  ] });
  store.docPut("issues", i.id, i);
  const task = { id: "t-rv", agent: "developer", issueId: i.id, parentId: null, rootId: "t-rv", source: "issue" } as never;
  const report = (x: unknown) => (work as unknown as { reportPhase: (t: unknown, x: unknown, s: AbortSignal) => Promise<string> }).reportPhase(task, x, new AbortController().signal);
  const out = await report({ phase: "review", result: "fail", note: "c1 会丢账" });
  assert.doesNotMatch(out, /没有进行中的阶段/);
  const cur = work.find(v.key);
  const rv = cur.phases.find((r) => r.cycle === 3 && r.phase === "review");
  assert.equal(rv?.result, "fail", "评审结论登记上了");
  assert.match(rv!.note, /c1 会丢账/);
  // 测试阶段由 Hub 跑：不能这样补
  Object.assign(cur, { phase: null, phases: cur.phases.filter((r) => r.phase !== "review" && r.phase !== "understand" || r.cycle !== 3 || r.phase === "understand").slice(0, 3) });
  store.docPut("issues", cur.id, cur);
  await assert.rejects(report({ phase: "test", result: "pass", note: "x" }), /没有进行中的阶段/);
  const end = work.find(v.key); end.status = "done"; store.docPut("issues", end.id, end);
});

test("哨兵：智能体在等 Hub 做事（视觉评审、交付收尾）时算作等待，不当成无响应", async () => {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "developer" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5000, 6000] }), { maxConcurrency: 1, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace("/tmp/agent-hub-test-ws", () => null), simulate: false });
  const p = work.saveProject({ name: "演示", key: "HB" });
  const v = await work.create({ projectId: p.id, title: "x", status: "backlog" });
  const i = work.find(v.key);
  Object.assign(i, { status: "in_progress", assignee: "developer", cycle: 1, phase: "do", phases: [{ phase: "do", cycle: 1, result: "active", startedAt: new Date().toISOString(), endedAt: null, note: "" }] });
  store.docPut("issues", i.id, i);
  const t = runtime.submit("developer", "x", { source: "issue", issueId: i.id });
  store.updateTask(t.id, { status: "running" });
  const row = () => (work.health() as { key: string; testing: boolean }[]).find((x) => x.key === v.key)!;
  assert.equal(row().testing, false);
  let release!: () => void;
  const hold = new Promise<void>((r) => { release = r; });
  const op = (work as unknown as { op: (id: number, name: string, fn: () => Promise<void>) => Promise<void> }).op(i.id, "visual-review", () => hold);
  assert.equal(row().testing, true, "视觉评审期间算作等待");
  release(); await op;
  assert.equal(row().testing, false);
  runtime.cancel(t.id);
  const end = work.find(v.key); end.status = "done"; store.docPut("issues", end.id, end);
});

test("运行在等验收时结束（工具超时）：测试不记失败；验收还在跑的，下次汇报执行完成直接接上同一次验收", async () => {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "developer" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5000, 6000] }), { maxConcurrency: 1, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace("/tmp/agent-hub-test-ws", () => null), simulate: false });
  const runs: Record<string, { status: string }> = { qr_live: { status: "running" } };
  const enqueued: string[] = [];
  let resolveWait!: (v: unknown) => void;
  work.qa = {
    enqueue: () => { enqueued.push("x"); return "qr_new"; },
    wait: (id: string) => new Promise((r) => { if (id === "qr_live") resolveWait = r; }),
    runsFor: () => [],
    run: (id: string) => runs[id] ?? null,
  } as never;
  const p = work.saveProject({ name: "演示", key: "PQ" });
  const v = await work.create({ projectId: p.id, title: "成本对账页", status: "backlog" });
  const i = work.find(v.key);
  const t0 = new Date().toISOString();
  Object.assign(i, { status: "in_progress", assignee: "developer", cycle: 4, phase: "test", reqConfirmed: true, phases: [
    { phase: "do", cycle: 4, result: "pass", startedAt: t0, endedAt: t0, note: "" },
    { phase: "test", cycle: 4, result: "active", startedAt: t0, endedAt: null, note: "", qaRun: "qr_live" },
  ] });
  store.docPut("issues", i.id, i);
  const t = runtime.submit("developer", "x", { source: "issue", issueId: i.id });
  store.updateTask(t.id, { status: "completed", result: "我先停下" });
  await (work as unknown as { onRunFinished: (t: unknown) => Promise<void> }).onRunFinished(store.getTask(t.id));
  const cur = work.find(v.key);
  const tr = cur.phases.find((r) => r.phase === "test")!;
  assert.equal(tr.result, "cancelled", "测试没结论：不记失败");
  assert.match(tr.note, /验收 qr_live 还在进行/);
  assert.equal(cur.pendingQa, "qr_live");
  // 续跑：智能体重新汇报执行完成 → 接上 qr_live，不重新排队
  Object.assign(cur, { status: "in_progress", phase: "do", phases: [...cur.phases, { phase: "do", cycle: 4, result: "active", startedAt: t0, endedAt: null, note: "" }] });
  store.docPut("issues", cur.id, cur);
  const task = { id: "t-pq", agent: "developer", issueId: i.id, parentId: null, rootId: "t-pq", source: "issue" } as never;
  const pending = (work as unknown as { reportPhase: (t: unknown, x: unknown, s: AbortSignal) => Promise<string> }).reportPhase(task, { phase: "do", result: "pass", note: "已提交" }, new AbortController().signal);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(enqueued, [], "没有重新排验收");
  assert.equal(work.find(v.key).phases.at(-1)!.qaRun, "qr_live");
  resolveWait({ passed: false, note: "c1 有刷新竞态", cases: 4 });
  const out = await pending;
  assert.match(out, /c1 有刷新竞态|测试未通过/);
  const end = work.find(v.key); end.status = "done"; store.docPut("issues", end.id, end);
});

function leadSetup(answer: string | null) {
  const store = new Store(":memory:");
  for (const name of ["developer", "project-lead"]) store.upsertAgent(AgentSchema.parse({ name, description: name }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5000, 6000] }), { maxConcurrency: 1, maxDepth: 1, maxHops: 1 });
  const asked: string[] = [];
  (runtime as unknown as { callAgent: unknown }).callAgent = async (_a: string, input: string) => { asked.push(input); return answer == null ? { status: "failed", result: null, error: "boom" } : { status: "completed", result: answer }; };
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace("/tmp/agent-hub-test-ws", () => null), simulate: false });
  const enqueued: string[] = [];
  work.qa = {
    enqueue: () => { enqueued.push("x"); return "qr_again"; },
    wait: async () => ({ passed: false, note: "合并前检查 5/6 通过，1 条没验完（没发现缺陷）：要真实批次数据", cases: 6, onlyUnverified: true, unverified: ["c5"] }),
    runsFor: () => [], run: () => ({ status: "failed" }), failureReport: () => "◌ c5 没验完：需要 audit 4516 的真实探针",
  } as never;
  return { store, work, runtime, asked, enqueued };
}
async function unverifiedRun(answer: string | null) {
  const s = leadSetup(answer);
  const p = s.work.saveProject({ name: "演示", key: "LJ" });
  s.work.setLead(p.id, { mode: "on_demand" });
  const v = await s.work.create({ projectId: p.id, title: "判据误判", status: "backlog" });
  const i = s.work.find(v.key);
  const t0 = new Date().toISOString();
  Object.assign(i, { status: "in_progress", assignee: "developer", cycle: 3, phase: "test", reqConfirmed: true, testRetries: 2, phases: [
    { phase: "do", cycle: 3, result: "pass", startedAt: t0, endedAt: t0, note: "" },
    { phase: "test", cycle: 3, result: "active", startedAt: t0, endedAt: null, note: "", qaRun: "qr_3" },
  ] });
  s.store.docPut("issues", i.id, i);
  const task = { id: "t-lj", agent: "developer", issueId: i.id, parentId: null, rootId: "t-lj", source: "issue" } as never;
  const out = await (s.work as unknown as { awaitTest: (t: unknown, id: number, q: string, m: string, k: string, sig: AbortSignal) => Promise<string> }).awaitTest(task, i.id, "qr_3", "", v.key, new AbortController().signal);
  const cur = s.work.find(v.key);
  const done = () => { cur.status = "done"; s.store.docPut("issues", cur.id, cur); };
  return { ...s, out, cur, done, key: v.key };
}

test("补验用完仍没验完：交给项目负责人，放行就进评审（不退回开发、不交给人）", async () => {
  const r = await unverifiedRun("这条要 run 58 的真实探针，本机拿不到；同型回归 2/2 已覆盖修复逻辑，上线后由定时准入检测复核。\n决定：放行");
  assert.equal(r.asked.length, 1);
  assert.match(r.asked[0], /没有人会接手/);
  assert.match(r.out, /已进入「评审」阶段/);
  assert.equal(r.cur.phase, "review");
  assert.equal(r.cur.phases.find((x) => x.qaRun === "qr_3")!.result, "pass");
  assert.match(r.work.detail(r.key).activity.map((a: { body: string }) => a.body).join("\n"), /没验完的用例：放行/);
  assert.deepEqual(r.enqueued, [], "不再补验");
  r.done();
});

test("负责人退回：带着它的要求回到执行", async () => {
  const r = await unverifiedRun("可以从生产库导出 audit 4516 的脱敏探针做回放夹具，先补上这个。\n决定：退回");
  assert.equal(r.cur.phase, "do");
  assert.match(r.out, /导出 audit 4516 的脱敏探针/);
  assert.equal(r.cur.phases.find((x) => x.qaRun === "qr_3")!.result, "fail");
  r.done();
});

test("负责人没给出结论：按没发现缺陷放行，不交给人", async () => {
  const r = await unverifiedRun(null);
  assert.equal(r.cur.phase, "review");
  assert.match(r.work.detail(r.key).activity.map((a: { body: string }) => a.body).join("\n"), /按没发现缺陷放行/);
  r.done();
});

test("验收里依赖别的工作项的标准：挂到那张单上、出现在它的输入里；它交付后回头通知", async () => {
  const s = leadSetup("决定：放行");
  const p = s.work.saveProject({ name: "演示", key: "FU" });
  const src = await s.work.create({ projectId: p.id, title: "缓存失效误诊", status: "backlog" });
  const dep = await s.work.create({ projectId: p.id, title: "取证：回填真实审计数据", status: "backlog" });
  s.work.qa = {
    enqueue: () => "qr_x", runsFor: () => [], run: () => ({ status: "passed" }), failureReport: () => "",
    wait: async () => ({ passed: true, note: "合并前检查 6/6 通过，1 条依赖 " + dep.key, cases: 7, deferredTo: [{ title: "D3 在回归重跑里不再出现", dependsOn: dep.key, note: "同型回归 2/2 通过，缺真实逐轮 usage" }] }),
  } as never;
  const i = s.work.find(src.key);
  const t0 = new Date().toISOString();
  Object.assign(i, { status: "in_progress", assignee: "developer", cycle: 1, phase: "test", reqConfirmed: true, phases: [
    { phase: "do", cycle: 1, result: "pass", startedAt: t0, endedAt: t0, note: "" },
    { phase: "test", cycle: 1, result: "active", startedAt: t0, endedAt: null, note: "", qaRun: "qr_x" },
  ] });
  s.store.docPut("issues", i.id, i);
  const task = { id: "t-fu", agent: "developer", issueId: i.id, parentId: null, rootId: "t-fu", source: "issue" } as never;
  const out = await (s.work as unknown as { awaitTest: (t: unknown, id: number, q: string, m: string, k: string, sig: AbortSignal) => Promise<string> }).awaitTest(task, i.id, "qr_x", "", src.key, new AbortController().signal);
  assert.match(out, /已进入「评审」阶段/);
  const d = s.work.find(dep.key);
  assert.equal(d.followUps?.length, 1);
  assert.match(s.work.detail(dep.key).activity.map((a: { body: string }) => a.body).join("\n"), new RegExp(`${src.key} 有 1 条验收标准要用这张单取回的数据`));
  assert.match(s.work.detail(src.key).activity.map((a: { body: string }) => a.body).join("\n"), new RegExp(`已挂到 ${dep.key} 上`));
  const input = (s.work as unknown as { buildInput: (i: unknown) => string }).buildInput(d);
  assert.match(input, /别的工作项在等你的数据/);
  assert.match(input, /D3 在回归重跑里不再出现/);
  // 同一条不重复挂
  (s.work as unknown as { linkFollowUps: (a: number, b: string, c: unknown[]) => void }).linkFollowUps(i.id, "qr_y", [{ title: "D3 在回归重跑里不再出现", dependsOn: dep.key, note: "" }]);
  assert.equal(s.work.find(dep.key).followUps?.length, 1);
  // 被依赖的单交付：回头通知
  (s.work as unknown as { releaseDependents: (id: number) => void }).releaseDependents(d.id);
  assert.equal(s.work.find(dep.key).followUps![0].done, true);
  assert.match(s.work.detail(src.key).activity.map((a: { body: string }) => a.body).join("\n"), new RegExp(`依赖的 ${dep.key} 已交付`));
  assert.doesNotMatch((s.work as unknown as { buildInput: (i: unknown) => string }).buildInput(s.work.find(dep.key)), /别的工作项在等你的数据/);
  for (const k of [src.key, dep.key]) { const x = s.work.find(k); x.status = "done"; s.store.docPut("issues", x.id, x); }
});

test("负责人最终验收（本地交付）：页面验收通过即验收，Hub 里结束、不等人；Linear 留在 In Review", async () => {
  const s = leadSetup("决定：放行");
  const p = s.work.saveProject({ name: "演示", key: "LA" });
  s.work.setLead(p.id, { mode: "on_demand", acceptance: "lead" });
  const v = await s.work.create({ projectId: p.id, title: "对账页", status: "backlog" });
  const i = s.work.find(v.key);
  Object.assign(i, { status: "in_review", lifecycleDone: true, assignee: "developer", linear: { id: "lin-9", identifier: "ENG-9", url: "x", state: "open", syncedAt: new Date().toISOString() },
    pr: { number: 0, branch: "agent/la-1", state: "merged", checks: "passing", tests: null, local: "local" } });
  s.store.docPut("issues", i.id, i);
  let page = "failed";
  s.work.qa = { runsFor: () => [{ id: "qr_pm", status: page, trigger: "post-merge", cases: [] }], run: () => null, enqueue: () => "qr_pm2", wait: () => new Promise(() => {}) } as never;
  const la = s.work as unknown as { leadAccepts: (i: unknown) => boolean; leadAccept: (i: unknown, w: string) => Promise<void> };
  assert.equal(la.leadAccepts(s.work.find(v.key)), false, "页面验收没过：不验收");
  page = "passed";
  assert.equal(la.leadAccepts(s.work.find(v.key)), true);
  await la.leadAccept(s.work.find(v.key), "合并后页面验收通过");
  const cur = s.work.find(v.key);
  assert.equal(cur.status, "in_review", "Linear 上留在 In Review，Hub 状态跟它一致");
  assert.ok(cur.leadAccepted);
  assert.match(s.work.detail(v.key).activity.map((a: { body: string }) => a.body).join("\n"), /负责人验收完成.*Hub 这边结束/);
  assert.notEqual(s.work.view(cur).wait?.to, "human", "不再等人");
  assert.ok(!s.work.attention().some((a) => a.issue.key === v.key), "不进收件箱");
  assert.equal(la.leadAccepts(cur), false, "不重复验收");
  cur.status = "done"; s.store.docPut("issues", cur.id, cur);
});

async function defectRun(prevFails: number, architectAnswer: string | null) {
  const s = leadSetup(null);
  s.store.upsertAgent(AgentSchema.parse({ name: "architect", description: "architect" }));
  const asked: string[] = [];
  (s.runtime as unknown as { callAgent: unknown }).callAgent = async (_a: string, input: string) => { asked.push(input); return architectAnswer == null ? { status: "failed", result: null, error: "boom" } : { status: "completed", result: architectAnswer }; };
  const crit = "同窗合计自洽：渠道表合计 = 客户表合计";
  s.work.qa = {
    enqueue: () => "qr_n", runsFor: () => [], failureReport: () => "✕ c1 同窗合计自洽 → 同桶混缺价时两表不等",
    run: () => ({ status: "failed", cases: [{ title: crit, status: "failed", note: "同桶混缺价时两表不等", steps: [] }] }),
    wait: async () => ({ passed: false, note: "合并前检查 3/4 通过；「同窗合计自洽」未通过", cases: 4, onlyUnverified: false }),
  } as never;
  const p = s.work.saveProject({ name: "演示", key: "DR" });
  const v = await s.work.create({ projectId: p.id, title: "三维度对账端点", description: `## 验收标准\n- ${crit}（差额只出现在未归属行）\n- 权限：无 billing:read 返回 403`, status: "backlog" });
  const i = s.work.find(v.key);
  const t0 = new Date().toISOString();
  Object.assign(i, { status: "in_progress", assignee: "developer", cycle: 1, phase: "test", reqConfirmed: true, criterionFails: { [crit]: prevFails }, phases: [
    { phase: "do", cycle: 1, result: "pass", startedAt: t0, endedAt: t0, note: "" },
    { phase: "test", cycle: 1, result: "active", startedAt: t0, endedAt: null, note: "", qaRun: "qr_n" },
  ] });
  s.store.docPut("issues", i.id, i);
  const task = { id: "t-dr", agent: "developer", issueId: i.id, parentId: null, rootId: "t-dr", source: "issue" } as never;
  const out = await (s.work as unknown as { awaitTest: (t: unknown, id: number, q: string, m: string, k: string, sig: AbortSignal) => Promise<string> }).awaitTest(task, i.id, "qr_n", "", v.key, new AbortController().signal);
  const cur = s.work.find(v.key);
  const done = () => { cur.status = "done"; s.store.docPut("issues", cur.id, cur); };
  return { ...s, out, cur, asked, crit, key: v.key, done };
}

test("同一条标准第 2 次被打回：返工提示要求写不变量、从设计上保证、补覆盖测试", async () => {
  const r = await defectRun(1, null);
  assert.match(r.out, /已经第 2 次被打回/);
  assert.match(r.out, /不变量/);
  assert.match(r.out, /参数化或性质测试/);
  assert.equal(r.asked.length, 0, "还不找架构师");
  r.done();
});

test("同一条标准第 3 次被打回：交给架构师复核；缩小标准时改写描述里那一条", async () => {
  const r = await defectRun(2, "缺价混在同一桶时两种聚合数学上对不上。\n新标准：有价部分两表合计相等；缺价请求单列计数，不计入合计\n决定：缩小标准");
  assert.equal(r.asked.length, 1);
  assert.match(r.asked[0], /已经被测试用不同的反例打回 3 次/);
  assert.match(r.out, /架构师做了设计复核，结论是「缩小标准」/);
  assert.match(r.cur.description, /有价部分两表合计相等；缺价请求单列计数，不计入合计（architect 设计复核改写/);
  assert.match(r.cur.description, /权限：无 billing:read 返回 403/, "其他标准不动");
  assert.equal(r.cur.criterionFails![r.crit], 0, "改写后重新计数");
  assert.equal(r.cur.phase, "do");
  r.done();
});

test("架构师没给出结论：照常返工", async () => {
  const r = await defectRun(2, null);
  assert.match(r.out, /测试未通过/);
  assert.match(r.work.detail(r.key).activity.map((a: { body: string }) => a.body).join("\n"), /设计复核没有给出结论/);
  r.done();
});

test("智能体停下来等人拍板：Hub 替它问负责人，答复交回同一个会话接着做；ask_lead 工具当场答复", async () => {
  const s = leadSetup("c6 已转到 OPS-427 单独验收，本机验不了的不拦验收。直接汇报执行完成。");
  const p = s.work.saveProject({ name: "演示", key: "AL" });
  s.work.setLead(p.id, { mode: "on_demand" });
  const v = await s.work.create({ projectId: p.id, title: "缓存失效误诊", status: "backlog" });
  const i = s.work.find(v.key);
  const t0 = new Date().toISOString();
  Object.assign(i, { status: "in_progress", assignee: "developer", cycle: 4, phase: "do", reqConfirmed: true, phases: [{ phase: "do", cycle: 4, result: "active", startedAt: t0, endedAt: null, note: "" }] });
  s.store.docPut("issues", i.id, i);
  const task = { id: "t-al", agent: "developer", issueId: i.id, parentId: null, rootId: "t-al", source: "issue" } as never;
  const cont = (s.work as unknown as { continuation: (t: unknown, text: string) => Promise<string | null> }).continuation.bind(s.work);
  const more = await cont(task, "**需要负责人决定：谁能提供 D3 的原审计记录？** 若决定不让 c6 阻塞合并，请明确批准。按之前的决定未调用 report_phase(do)。");
  assert.equal(s.asked.length, 1, "问了负责人");
  assert.match(s.asked[0], /没有人参与|不要回答「等人」/);
  assert.match(more!, /项目负责人已经答复/);
  assert.match(more!, /c6 已转到 OPS-427/);
  assert.match(more!, /report_phase\(phase="do"\)/);
  // 普通的没走完：照常催，不问负责人
  const plain = await cont(task, "我改完了一部分。");
  assert.equal(s.asked.length, 1);
  assert.match(plain!, /ask_lead/);
  // ask_lead 工具
  const tool = (s.runtime as unknown as { extraTools: Map<string, { run: (raw: unknown, ctx: unknown) => Promise<{ content: string }> }> }).extraTools.get("ask_lead")!;
  const out = await tool.run({ question: "能不能放行 c6？" }, { task: { id: "t-al", issueId: i.id, parentId: null, rootId: "t-al" }, agent: { name: "developer" }, signal: new AbortController().signal });
  assert.match(out.content, /负责人答复（以这条为准）/);
  assert.equal(s.asked.length, 2);
  const cur = s.work.find(v.key); cur.status = "done"; s.store.docPut("issues", cur.id, cur);
});

test("规则重判：最近一次测试只差本机验不了的标准 → 改判通过、直接进评审；之后又交付过新代码的不动", async () => {
  const s = leadSetup(null);
  const p = s.work.saveProject({ name: "演示", key: "RJ" });
  const mk = async (title: string, extra: Record<string, unknown>) => {
    const v = await s.work.create({ projectId: p.id, title, status: "backlog" });
    const i = s.work.find(v.key); Object.assign(i, { status: "todo", assignee: "developer", reqConfirmed: true, ...extra }); s.store.docPut("issues", i.id, i); return v.key;
  };
  const t0 = new Date().toISOString();
  const a = await mk("只差本机验不了", { cycle: 4, phases: [
    { phase: "do", cycle: 4, result: "pass", startedAt: t0, endedAt: t0, note: "" },
    { phase: "test", cycle: 4, result: "fail", startedAt: t0, endedAt: t0, note: "6/7", qaRun: "qr_a" },
    { phase: "do", cycle: 4, result: "fail", startedAt: t0, endedAt: t0, note: "" },
  ] });
  const b = await mk("之后又交付过", { cycle: 2, phases: [
    { phase: "test", cycle: 2, result: "fail", startedAt: t0, endedAt: t0, note: "", qaRun: "qr_b" },
    { phase: "do", cycle: 2, result: "pass", startedAt: t0, endedAt: t0, note: "" },
  ] });
  s.work.qa = { rejudge: (id: string) => (id === "qr_a" || id === "qr_b" ? "合并前检查 6/6 通过，1 条本机验不了" : null), runsFor: () => [], run: () => null, enqueue: () => "x", wait: () => new Promise(() => {}) } as never;
  const starts: string[] = [];
  const real = s.work.startRun.bind(s.work);
  s.work.startRun = (async (i: { id: number }, by: string, o: { resume?: boolean }) => { starts.push(`${s.work.list().find((x) => x.id === i.id)!.key}:${o?.resume}`); return null; }) as never;
  const done = await s.work.rejudgeUnverified();
  assert.deepEqual(done, [a]);
  const ca = s.work.find(a);
  assert.equal(ca.phase, "review");
  assert.equal(ca.phases.find((r) => r.qaRun === "qr_a")!.result, "pass");
  assert.equal(ca.phases[2].result, "cancelled", "没验完退回执行的记录作废");
  assert.deepEqual(starts, [`${a}:true`]);
  assert.equal(s.work.find(b).phase ?? null, null, "之后又交付过新代码：不动");
  s.work.startRun = real;
  for (const k of [a, b]) { const x = s.work.find(k); x.status = "done"; s.store.docPut("issues", x.id, x); }
});
