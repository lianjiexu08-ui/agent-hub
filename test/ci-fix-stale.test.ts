/**
 * 交回修 CI 后，智能体没有新提交就汇报完成：通常要退回。
 * 但那次失败已经不算数（项目改为本地验证 / GitHub 没启动 job）时放行；同一提交退回 2 次后也放行，交给门禁重新验证，不来回打转。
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
import { tmpWs } from "./helpers.ts";

function setup(opt: { local?: boolean; infra?: boolean }) {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "developer" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5000, 6000] }), { maxConcurrency: 1, maxDepth: 1, maxHops: 1 });
  const workspace = new Workspace(tmpWs(), () => null);
  (workspace as unknown as { head: () => Promise<string> }).head = async () => "abc1234";
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace, simulate: false });
  const p = work.saveProject({ name: "演示", key: "CF", ...(opt.local ? { delivery: { ci: "local", testCmd: "true" } } : {}) });
  return { work, store, p };
}
async function report(opt: { local?: boolean; infra?: boolean }, times = 1) {
  const { work, store, p } = setup(opt);
  const v = await work.create({ projectId: p.id, title: "x", status: "backlog" });
  const i = work.find(v.key);
  const t0 = new Date().toISOString();
  Object.assign(i, { status: "in_progress", assignee: "developer", cycle: 1, phase: "do", ciFixSha: "abc1234",
    pr: { number: 5, branch: "b", state: "open", checks: "pending", tests: null, additions: 1, deletions: 0, files: 1, ci: { state: "failing", sha: "abc1234", failed: ["backend"], pending: [], checkedAt: t0, source: "checks", ...(opt.infra ? { infra: "spending limit" } : {}) } },
    phases: [{ phase: "do", cycle: 1, result: "active", startedAt: t0, endedAt: null, note: "" }] });
  store.docPut("issues", i.id, i);
  const out: string[] = [];
  for (let n = 0; n < times; n++) {
    out.push(await (work as unknown as { reportPhase: (t: unknown, x: unknown, s: AbortSignal) => Promise<string> }).reportPhase({ id: "t", agent: "developer", issueId: i.id }, { phase: "do", result: "pass", note: "done" }, new AbortController().signal).catch((e) => String(e)));
  }
  const cur = work.find(v.key);
  cur.status = "done";
  store.docPut("issues", cur.id, cur);
  return out;
}

test("CI 真失败、没有新提交：退回", async () => {
  const [r] = await report({});
  assert.match(r, /没有任何修复/);
});

test("项目改为本地验证后，旧的 GitHub CI 失败不再拦", async () => {
  const [r] = await report({ local: true });
  assert.doesNotMatch(r, /没有任何修复/);
});

test("那次 CI 是 GitHub 没启动 job：不拦", async () => {
  const [r] = await report({ infra: true });
  assert.doesNotMatch(r, /没有任何修复/);
});

test("同一个提交退回 2 次后放行，交给门禁重新验证", async () => {
  const rs = await report({}, 3);
  assert.match(rs[0], /没有任何修复/);
  assert.match(rs[1], /没有任何修复/);
  assert.doesNotMatch(rs[2], /没有任何修复/);
});
