/**
 * 旧流程留下的阶段（需求理解 / 计划 / 评审）在单会话流程里收口：
 * report_phase(do) 不再和「评审在会话里完成、不用汇报」互相推诿，而是作废旧阶段、进入执行。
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

function setup() {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "developer", description: "developer" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5000, 6000] }), { maxConcurrency: 1, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(tmpWs(), () => null), simulate: false });
  const p = work.saveProject({ name: "演示", key: "LG" });
  return { store, work, p };
}

test("旧流程留下的「评审」active：report_phase(do) 收口进入执行，不再互相推诿", async () => {
  const { store, work, p } = setup();
  const v = await work.create({ projectId: p.id, title: "x", status: "backlog" });
  const i = work.find(v.key);
  const t0 = new Date().toISOString();
  Object.assign(i, {
    status: "in_progress", assignee: "developer", cycle: 6, phase: "review", reqConfirmed: true,
    phases: [
      { phase: "do", cycle: 6, result: "pass", startedAt: t0, endedAt: t0, note: "做完了" },
      { phase: "test", cycle: 6, result: "pass", startedAt: t0, endedAt: t0, note: "检查通过" },
      { phase: "review", cycle: 6, result: "active", startedAt: t0, endedAt: null, note: "" },
    ],
  });
  store.docPut("issues", i.id, i);
  const task = { id: "t-lg", agent: "developer", issueId: i.id, parentId: null, rootId: "t-lg", source: "issue" } as never;
  const out = await (work as unknown as { reportPhase: (t: unknown, x: unknown, s: AbortSignal) => Promise<string> })
    .reportPhase(task, { phase: "do", result: "pass", note: "执行完成" }, new AbortController().signal);

  assert.doesNotMatch(out, /当前阶段是「评审」/);
  assert.doesNotMatch(out, /请先完成它再汇报/);
  const cur = work.find(v.key);
  assert.equal(cur.phases.filter((r) => r.phase === "review").at(-1)!.result, "cancelled", "旧的评审阶段作废");
  assert.equal(cur.phases.filter((r) => r.phase === "do").at(-1)!.result, "pass", "按汇报进入执行并完成");
  assert.equal(cur.phase, null, "没有验证命令时走完检查、收口");
  assert.equal(cur.lifecycleDone, true);
});

test("旧流程留下的「需求理解」active：report_phase(do) 同样收口，不要求先报需求理解", async () => {
  const { store, work, p } = setup();
  const v = await work.create({ projectId: p.id, title: "y", status: "backlog" });
  const i = work.find(v.key);
  const t0 = new Date().toISOString();
  Object.assign(i, {
    status: "in_progress", assignee: "developer", cycle: 1, phase: "understand", reqConfirmed: true,
    phases: [{ phase: "understand", cycle: 1, result: "active", startedAt: t0, endedAt: null, note: "" }],
  });
  store.docPut("issues", i.id, i);
  const task = { id: "t-lg2", agent: "developer", issueId: i.id, parentId: null, rootId: "t-lg2", source: "issue" } as never;
  const out = await (work as unknown as { reportPhase: (t: unknown, x: unknown, s: AbortSignal) => Promise<string> })
    .reportPhase(task, { phase: "do", result: "pass", note: "执行完成" }, new AbortController().signal);

  assert.doesNotMatch(out, /当前阶段是「需求理解」/);
  const cur = work.find(v.key);
  assert.equal(cur.phases.filter((r) => r.phase === "understand").at(-1)!.result, "cancelled");
  assert.equal(cur.phases.filter((r) => r.phase === "do").at(-1)!.result, "pass", "按汇报进入执行并完成");
  assert.equal(cur.phase, null, "没有验证命令时走完检查、收口");
  assert.equal(cur.lifecycleDone, true);
});

test("主动报 review 仍提示在会话内完成（单会话流程的守卫不变）", async () => {
  const { store, work, p } = setup();
  const v = await work.create({ projectId: p.id, title: "z", status: "backlog" });
  const i = work.find(v.key);
  const t0 = new Date().toISOString();
  Object.assign(i, {
    status: "in_progress", assignee: "developer", cycle: 1, phase: "do", reqConfirmed: true,
    phases: [{ phase: "do", cycle: 1, result: "active", startedAt: t0, endedAt: null, note: "" }],
  });
  store.docPut("issues", i.id, i);
  const task = { id: "t-lg3", agent: "developer", issueId: i.id, parentId: null, rootId: "t-lg3", source: "issue" } as never;
  const out = await (work as unknown as { reportPhase: (t: unknown, x: unknown, s: AbortSignal) => Promise<string> })
    .reportPhase(task, { phase: "review", result: "pass", note: "评审通过" }, new AbortController().signal);

  assert.match(out, /不用向 Hub 汇报/);
});
