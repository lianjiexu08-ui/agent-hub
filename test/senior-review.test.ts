/**
 * 资深评审代替人放行：只因改动超过行数上限被拦时，交给设置里的评审智能体看整个 PR；
 * 通过就自动合并，需要修改就带着意见交回开发；没开这个设置时照旧等人。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { Store } from "../src/db.ts";
import { Runtime } from "../src/runtime.ts";
import { Settings } from "../src/settings.ts";
import { Notifier } from "../src/notify.ts";
import { GitHub } from "../src/github.ts";
import { Linear } from "../src/linear.ts";
import { Work } from "../src/work.ts";
import { reworkCount } from "../src/work/core.ts";
import { simulatedLLM } from "../src/simulate.ts";
import { AgentSchema } from "../src/types.ts";
import { OfflineWorkspace, tmpWs } from "./helpers.ts";
import { join } from "node:path";

async function scenario(verdict: string | null | string[], files = ["backend/app/x.py"], opt: { preset?: Record<string, unknown>; conflict?: boolean; dirty?: boolean; accept?: "human" | "lead"; reReview?: boolean; infra?: boolean; dv?: Record<string, unknown> } = {}) {
  const merged: number[] = [];
  const srv = createServer((req, res) => {
    const send = (d: unknown, code = 200) => { res.statusCode = code; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(d)); };
    const url = req.url ?? "";
    if (url === "/repos/x/y") return send({ full_name: "x/y", default_branch: "main" });
    if (url === "/repos/x/y/pulls/50") return send({ merge_commit_sha: null, base: { ref: "main" }, head: { sha: "h1" }, mergeable: !(opt.conflict || opt.dirty) });
    if (url.startsWith("/repos/x/y/actions/workflows")) return send({ total_count: 1 });
    if (url.startsWith("/repos/x/y/compare/")) return send({ behind_by: 0 });
    if (opt.infra && url.includes("/check-runs/7/annotations")) return send([{ message: "The job was not started because recent account payments have failed or your spending limit needs to be increased." }]);
    if (opt.infra && url.includes("/check-runs")) return send({ check_runs: [{ id: 7, name: "backend", status: "completed", conclusion: "failure", html_url: "https://github.com/x/y/actions/runs/99/job/7", output: { annotations_count: 1 } }] });
    if (url.includes("/check-runs")) return send({ check_runs: opt.conflict ? [] : [{ name: "backend", status: "completed", conclusion: "success" }] });
    if (url.startsWith("/repos/x/y/pulls/50/files")) return send(files.map((filename) => ({ filename })));
    if (url === "/repos/x/y/pulls/50/merge") { merged.push(50); return send({ merged: true }); }
    send({}, 404);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const store = new Store(":memory:");
  for (const n of ["developer", "code-reviewer"]) store.upsertAgent(AgentSchema.parse({ name: n, description: n }));
  const settings = new Settings(store);
  if (verdict !== null) settings.patch({ guard: { ...settings.guard(), reviewer: { agent: "code-reviewer", size: true, paths: ["**/migrations/**"] } } });
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5000, 6000] }), { maxConcurrency: 2, maxDepth: 1, maxHops: 1 });
  const asked: string[] = [];
  const answers = Array.isArray(verdict) ? [...verdict] : null;
  runtime.callAgent = async (_a: string, input: string) => { asked.push(input); return { taskId: "t", status: "completed", result: (answers ? answers.shift() : verdict as string | null) ?? "", error: null, timedOut: false }; };
  const github = new GitHub(() => "tok", `http://127.0.0.1:${(srv.address() as { port: number }).port}`);
  const wsRoot = tmpWs();
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github, linear: new Linear(() => null), workspace: new OfflineWorkspace(wsRoot, () => null), simulate: false });
  work.memAvailable = () => null;
  const p = work.saveProject({ name: "演示", key: "SR" });
  await work.connectRepo(p.id, "x/y");
  if (opt.dv) { const pp = work.proj(p.id)!; pp.delivery = { baseBranch: "", mode: "pr", localPath: "", afterMerge: "", ...opt.dv } as never; work["saveProj"](pp); mkdirSync(join(wsRoot, "worktrees/x__y/SR-1"), { recursive: true }); }
  work.setLead(p.id, { mode: "on_demand", mergePolicy: "auto", ...(opt.accept ? { acceptance: opt.accept } : {}) });
  const v = await work.create({ projectId: p.id, title: "推送", status: "backlog" });
  const i = work.find(v.key);
  Object.assign(i, { status: "in_review", assignee: "developer", lifecycleDone: true, pr: { number: 50, branch: "agent/sr-1", state: "open", checks: "passing", tests: "1/1", additions: 2000, deletions: 0, files: 3 } }, opt.preset ?? {});
  store.docPut("issues", i.id, i);
  await work["afterDeliver"](work.find(v.key));
  await new Promise((r) => setTimeout(r, 50));
  if (opt.reReview) { await work.reReview(v.key); await new Promise((r) => setTimeout(r, 80)); }
  const out = { work, merged, asked, i: work.find(v.key), log: work.detail(v.key).activity.map((a: { body: string }) => a.body).join("\n") };
  // 收尾：不再开始新运行（比如「交回开发」会接着起一轮），并取消在跑的，否则模拟模型会一轮轮跑下去、进程退不出
  work.pauseStarts = true;
  for (const t of store.listTasks({})) runtime.cancel(t.id);
  setTimeout(() => { for (const t of store.listTasks({})) runtime.cancel(t.id); }, 50).unref();
  srv.close();
  srv.closeAllConnections();
  return out;
}

test("改动超限、资深评审通过：自动合并", async () => {
  const s = await scenario("看过了，没有阻塞问题。\n结论：通过");
  assert.deepEqual(s.merged, [50]);
  assert.equal(s.asked.length, 1);
  assert.match(s.asked[0], /PR #50.*超过自动合并上限/s);
  assert.match(s.log, /资深评审通过/);
});

test("资深评审需要修改：不合并，交回开发", async () => {
  const s = await scenario("1. 迁移编号冲突\n结论：需要修改");
  assert.deepEqual(s.merged, []);
  assert.equal(reworkCount(s.i, "senior"), 1);
  assert.equal(s.i.status, 'in_progress');
  assert.equal(s.i.phase, 'do');
  assert.equal(s.i.phases.at(-1)?.result, 'active');
  assert.match(s.log, /需要修改，已交回 developer/);
});

test("允许的受保护路径（迁移）也由资深评审放行；其余受保护路径仍要人", async () => {
  const ok = await scenario("结论：通过", ["backend/migrations/versions/0008.py"]);
  assert.deepEqual(ok.merged, [50]);
  const ci = await scenario("结论：通过", [".github/workflows/ci.yml"]);
  assert.deepEqual(ci.merged, [], ".github 仍然要人确认");
  assert.equal(ci.asked.length, 0);
  assert.match(ci.i.pr!.guard ?? "", /受保护路径 \.github/);
});

test("没开资深评审：照旧等人确认", async () => {
  const s = await scenario(null);
  assert.deepEqual(s.merged, []);
  assert.equal(s.asked.length, 0);
  assert.match(s.i.pr!.guard ?? "", /超过自动合并上限/);
});

test("评审最后一行漏了结论：带着原文再问一次，按第二次的结论处理", async () => {
  const s = await scenario(["看过了，没有阻塞问题。", "补充核实完毕。\n结论：通过"]);
  assert.equal(s.asked.length, 2);
  assert.match(s.asked[1], /最后一行没有写结论/);
  assert.match(s.asked[1], /看过了，没有阻塞问题/);
  assert.deepEqual(s.merged, [50]);
});

test("评审两次都没有结论：交给人，不合并", async () => {
  const s = await scenario(["看了一半", "还是没写"]);
  assert.equal(s.asked.length, 2);
  assert.deepEqual(s.merged, []);
  assert.match(s.log, /没有给出明确结论/);
});

test("通过后因冲突 / CI 被交回、修好再交付：不受次数限制，照常评审", async () => {
  // 之前一次「需要修改」+ 一次「通过」（老数据计为 2）；只有「需要修改」才计次
  const s = await scenario("结论：通过", undefined, { preset: { reworkLog: [{ kind: "senior", at: "" }] } });
  assert.equal(s.asked.length, 1);
  assert.deepEqual(s.merged, [50]);
  assert.equal(reworkCount(s.i, "senior"), 1, "通过不计次");
});

test("已经两次要求修改：不再自动评审，并留言说明原因", async () => {
  const s = await scenario("结论：通过", undefined, { preset: { reworkLog: [{ kind: "senior", at: "" }, { kind: "senior", at: "" }] } });
  assert.equal(s.asked.length, 0);
  assert.deepEqual(s.merged, []);
  assert.match(s.log, /已经 2 次要求修改，这次不再自动评审/);
});

test("PR 与主干冲突导致 CI 没跑：不干等也不当成「CI 没有运行」交给人，直接交回开发解决冲突", async () => {
  const s = await scenario("结论：通过", undefined, { conflict: true });
  assert.equal(s.asked.length, 0);
  assert.deepEqual(s.merged, []);
  assert.equal(reworkCount(s.i, "conflict"), 1);
  assert.equal(s.i.status, 'in_progress');
  assert.equal(s.i.phase, 'do');
  assert.match(s.log, /GitHub 不会在冲突的 PR 上运行 CI/);
  assert.doesNotMatch(s.i.pr?.guard ?? "", /CI 没有运行/);
});

test("CI 通过但 PR 已经与主干冲突：先交回解决冲突，不浪费一次资深评审", async () => {
  const s = await scenario("结论：通过", undefined, { dirty: true });
  assert.equal(s.asked.length, 0);
  assert.deepEqual(s.merged, []);
  assert.equal(reworkCount(s.i, "conflict"), 1);
  assert.match(s.log, /与主干冲突，已安排 developer 合并主干/);
});

test("最终验收交给负责人：合并后直接完成，并留言可事后抽查", async () => {
  const s = await scenario("结论：通过", undefined, { accept: "lead" });
  assert.deepEqual(s.merged, [50]);
  assert.equal(s.i.status, "done");
  assert.match(s.log, /由负责人验收完成/);
});

test("默认由人验收：合并后停在等人验收", async () => {
  const s = await scenario("结论：通过");
  assert.deepEqual(s.merged, [50]);
  assert.equal(s.i.status, "in_review");
});

test("评审次数用完交给人后，人可以让资深评审再看一次：通过就自动合并", async () => {
  const s = await scenario("结论：通过", undefined, { preset: { reworkLog: [{ kind: "senior", at: "" }, { kind: "senior", at: "" }] }, reReview: true });
  assert.equal(s.asked.length, 1);
  assert.deepEqual(s.merged, [50]);
  assert.match(s.log, /重新做一次资深评审/);
});

test("CI 因 GitHub 账户额度没启动：不交回开发修，拦下来说明原因", async () => {
  const s = await scenario("结论：通过", undefined, { infra: true });
  assert.deepEqual(s.merged, []);
  assert.equal(reworkCount(s.i, "ci"), 0, "不浪费返工次数");
  assert.equal(s.asked.length, 0);
  assert.match(s.i.pr!.ci!.infra ?? "", /spending limit/);
  assert.match(s.i.pr!.guard ?? "", /CI 没能启动.*不是代码问题/);
});

test("GitHub CI 没能启动、配置了本地验证命令：改用本地验证，通过就照常合并", async () => {
  const s = await scenario("结论：通过", undefined, { infra: true, dv: { testCmd: "echo all-green" } });
  assert.equal(s.i.pr!.ci!.source, "local");
  assert.deepEqual(s.merged, [50]);
  assert.match(s.log, /GitHub CI 没能启动.*改为本地验证/);
  assert.match(s.log, /本地验证通过/);
});

test("只用本地验证：不看 GitHub CI；本地失败交回开发，带上失败日志", async () => {
  const s = await scenario("结论：通过", undefined, { dv: { ci: "local", testCmd: "echo 'FAILED tests/test_x.py::test_a'; exit 1" } });
  assert.deepEqual(s.merged, []);
  assert.equal(reworkCount(s.i, "ci"), 1);
  assert.equal(s.i.status, 'in_progress');
  assert.equal(s.i.phase, 'do');
  assert.match(s.log, /本地验证没有通过/);
  assert.match(s.log, /FAILED tests\/test_x\.py::test_a/);
});

const smallPr = () => ({ number: 50, branch: "agent/sr-1", state: "open", checks: "passing", tests: "1/1", additions: 20, deletions: 0, files: 1 });
test("单会话流程：没被护栏拦下的单，合并前也做一次独立评审，通过后合并", async () => {
  const s = await scenario("没有必须修改的问题。\n结论：通过", ["src/a.ts"], { preset: { single: true, express: true, pr: smallPr() } });
  assert.equal(s.asked.length, 1);
  assert.match(s.asked[0], /单会话流程.*你是合并前唯一的独立检查/s);
  assert.deepEqual(s.merged, [50]);
  assert.match(s.log, /独立评审，结论通过/);
});

test("单会话流程：独立评审要求修改就交回开发，不合并", async () => {
  const s = await scenario("1. 漏了空值处理\n结论：需要修改", ["src/a.ts"], { preset: { single: true, express: true, pr: smallPr() } });
  assert.deepEqual(s.merged, []);
  assert.equal(s.i.status, 'in_progress');
  assert.equal(s.i.phase, 'do');
});

test("单会话流程：被护栏拦下已经做过资深评审的，不重复评审", async () => {
  const s = await scenario("结论：通过", ["src/a.ts"], { preset: { single: true, express: true } });
  assert.equal(s.asked.length, 1);
  assert.deepEqual(s.merged, [50]);
});

test("拆单检查：独立评审看到逐条检查情况，对评审判断类逐条给结论并记下", async () => {
  const checks = [
    { text: "接口返回 429", check: "test", how: "tests/t.py::test_429" },
    { text: "样式一致", check: "judge", how: "对比现有控件" },
  ];
  const checkResults = [{ status: "pass", note: "已写，验证命令通过", at: "", by: "test" }, { status: "pending", note: "合并前由独立评审判断", at: "", by: "review" }];
  const s = await scenario("标准 2：不通过 — 没用统一的下拉组件\n结论：需要修改", ["src/a.ts"], { preset: { pr: smallPr(), checks, checkResults } });
  assert.match(s.asked[0], /标准 1：接口返回 429（测试 · tests\/t\.py::test_429） —— 已通过/);
  assert.match(s.asked[0], /标准 2：样式一致（评审判断 · 对比现有控件） —— 待判断/);
  assert.equal(s.i.checkResults![0]!.status, "pass", "已通过的不被评审覆盖");
  assert.equal(s.i.checkResults![1]!.status, "fail");
  assert.match(s.i.checkResults![1]!.note, /没用统一的下拉组件/);
});
