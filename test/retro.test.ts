/**
 * 每周复盘（issue #10）：收集返工、交给负责人归类并起草技能修改；没有返工不调模型；
 * 批准后技能更新且不再标记为内置，驳回不改。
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
import { parseRetro } from "../src/retro.ts";
import { tmpWs } from "./helpers.ts";

const REPLY = `归纳如下。
\`\`\`json
{"summary":"两次都是改了接口没改调用方。","categories":[{"name":"改接口没改调用方","count":2,"keys":["RT-1"],"agents":["developer"],"models":[],"skillFit":true,"note":""}],
 "proposals":[{"skill":"git-pr-workflow","isNew":false,"category":"改接口没改调用方","reason":"加一条检查","before":"x","after":"提交前搜索所有调用方并一起修改。"}],"followUp":[]}
\`\`\``;

async function setup() {
  const store = new Store(":memory:");
  for (const n of ["developer", "project-lead"]) store.upsertAgent(AgentSchema.parse({ name: n, description: n, skills: n === "developer" ? ["git-pr-workflow"] : [] }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5, 15] }), { maxConcurrency: 2, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(tmpWs(), () => null), simulate: true });
  const p = work.saveProject({ name: "演示", key: "RT" });
  work.setLead(p.id, { mode: "on_demand" });
  const asked: string[] = [];
  runtime.callAgent = (async (_a: string, q: string) => { asked.push(q); return { taskId: "t", status: "completed", result: REPLY, error: null, timedOut: false }; }) as never;
  return { store, settings, work, p, asked };
}
async function addRework(s: Awaited<ReturnType<typeof setup>>) {
  const v = await s.work.create({ projectId: s.p.id, title: "接口改版", status: "backlog", assignee: "developer" });
  const i = s.work.find(v.key);
  const t = new Date().toISOString();
  i.phases = [{ cycle: 1, phase: "review", result: "fail", note: "改了 /api/a 的返回结构，前端调用方没改", startedAt: t, endedAt: t }] as never;
  s.store.docPut("issues", i.id, i);
  s.work["addComment"](i.id, "code-reviewer", "lead", "🔍 资深评审：需要修改，已交回 developer\n\n1. 调用方没跟着改\n结论：需要修改");
  return v.key;
}

test("没有返工：跳过，不调模型", async () => {
  const s = await setup();
  const r = await s.work.runRetro(s.p.id);
  assert.equal(r.status, "skipped");
  assert.equal(s.asked.length, 0);
});

test("有返工：交给负责人，提示里有返工记录和技能全文；结果保存，改动前的原文取当前技能", async () => {
  const s = await setup();
  await addRework(s);
  const r = await s.work.runRetro(s.p.id);
  assert.equal(r.status, "done");
  assert.equal(r.events, 2);
  assert.match(s.asked[0], /\[评审未通过\] RT-1/);
  assert.match(s.asked[0], /\[资深评审退回\] RT-1/);
  assert.match(s.asked[0], /### git-pr-workflow/);
  assert.equal(r.proposals.length, 1);
  assert.equal(r.proposals[0].before, s.settings.skill("git-pr-workflow")!.instructions);
  assert.equal(s.work.retros(s.p.id)[0].id, r.id);
});

test("批准：技能更新、不再标记为内置；驳回：不改；处理过的不能再处理", async () => {
  const s = await setup();
  await addRework(s);
  const r = await s.work.runRetro(s.p.id);
  s.work.decideProposal(r.id, "p1", true, "提交前搜索所有调用方并一起修改（人改过）。");
  const sk = s.settings.skill("git-pr-workflow")!;
  assert.equal(sk.instructions, "提交前搜索所有调用方并一起修改（人改过）。");
  assert.match(sk.createdBy, /^复盘/);
  assert.throws(() => s.work.decideProposal(r.id, "p1", false), /已经处理过/);
  // 下一次复盘只看上次之后的返工，并把上次批准的修改带给负责人回看
  await addRework(s);
  await s.work.runRetro(s.p.id);
  assert.match(s.asked[1], /上次复盘已批准的修改[\s\S]*改接口没改调用方/);
});

test("解析：最多 3 条，缺正文的丢掉，坏 json 返回空", () => {
  const props = Array.from({ length: 5 }, (_, n) => ({ skill: `s${n}`, after: n === 0 ? "" : "x" }));
  const p = parseRetro("```json\n" + JSON.stringify({ summary: "s", proposals: props }) + "\n```")!;
  assert.equal(p.proposals.length, 2, "前 3 条里第一条没有正文");
  assert.equal(parseRetro("```json\n{坏的\n```"), null);
  assert.equal(parseRetro("没有代码块"), null);
});
