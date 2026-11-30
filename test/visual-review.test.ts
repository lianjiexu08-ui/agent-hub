/**
 * 视觉评审：前端工作项页面验收通过后，把截图交给评审智能体看成品。
 * 需要修改 → 带着意见回到执行阶段（同一次运行里）；通过 / 没有截图 / 不是前端单 / 次数用完 → 照常进入评审。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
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
const DESC = "订单列表页改版。\n\n验收标准：\n- 页面展示订单号、金额、状态三列\n- 空列表时有空状态提示\n- 1440 宽度下不出现横向滚动";

async function scenario(verdicts: string[], opt: { shots?: string[]; title?: string; visual?: Record<string, unknown>; noAgent?: boolean } = {}) {
  const store = new Store(":memory:");
  for (const name of ["developer", "frontend-dev", "tester", ...(opt.noAgent ? [] : ["ui-reviewer"])]) store.upsertAgent(AgentSchema.parse({ name, description: name }));
  const settings = new Settings(store);
  if (opt.visual) settings.patch({ qa: { visual: { on: true, agent: "ui-reviewer", max: 2, ...opt.visual } } as never });
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5, 15], reviewFailRate: 0 }), { maxConcurrency: 8, maxDepth: 3, maxHops: 3 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace("/tmp/agent-hub-test-ws", () => null), simulate: true });
  const qa = new QA(store, runtime, settings, (id) => work.proj(id), true, { stepMs: 2 });
  qa.forceFail = false;
  qa.shots = () => opt.shots ?? ["r1-1.png", "r1-2.png"];
  work.qa = qa;
  work.shotDir = "/tmp/shots";
  qas.push(qa);
  const asked: string[] = [];
  const real = runtime.callAgent.bind(runtime);
  runtime.callAgent = (async (a: string, input: string, o: never) => {
    if (a !== "ui-reviewer") return real(a, input, o);
    asked.push(input);
    return { taskId: "t", status: "completed", result: verdicts.shift() ?? "结论：通过", error: null, timedOut: false };
  }) as never;
  const p = work.saveProject({ name: "演示", key: "VR" });
  const v = await work.create({ projectId: p.id, title: opt.title ?? "订单列表页面样式改版", description: DESC, assignee: "frontend-dev", status: "todo" });
  const t0 = Date.now();
  while (work.find(v.key).status !== "in_review" && work.find(v.key).status !== "done") { if (Date.now() - t0 > 20_000) throw new Error("等待超时"); await new Promise((r) => setTimeout(r, 20)); }
  const out = { asked, i: work.find(v.key), log: work.detail(v.key).activity.map((a: { body: string }) => a.body).join("\n") };
  for (const t of store.listTasks({})) runtime.cancel(t.id);
  return out;
}

test("视觉评审通过：照常进入评审并交付", async () => {
  const s = await scenario(["看过了，层次清楚。\n结论：通过"]);
  assert.equal(s.asked.length, 1);
  assert.match(s.asked[0], /\/tmp\/shots\/r1-1\.png/);
  assert.match(s.log, /🎨 视觉评审通过/);
  assert.equal(s.i.visualFixes ?? 0, 0);
});

test("视觉评审需要修改：回到执行阶段，改完重新验收、复查后通过", async () => {
  const s = await scenario(["1. r1-1.png 表头和首行之间没有间距，改为 12px\n结论：需要修改", "上次的问题已改。\n结论：通过"]);
  assert.equal(s.asked.length, 2);
  assert.match(s.asked[1], /这是修改后的复查/);
  assert.equal(s.i.visualFixes, 1);
  assert.match(s.log, /🎨 视觉评审：需要修改，回到「执行」（第 1 次）/);
  assert.match(s.log, /表头和首行之间没有间距/);
});

test("一直要求修改：到次数后不再拦", async () => {
  const s = await scenario(["问题 A\n结论：需要修改", "问题 B\n结论：需要修改", "问题 C\n结论：需要修改"]);
  assert.equal(s.asked.length, 2);
  assert.equal(s.i.visualFixes, 2);
  assert.match(s.log, /视觉评审已经 2 次要求修改，这次不再拦/);
});

test("不适用的情况都跳过：没有截图、不是前端单、关闭、评审智能体不存在", async () => {
  assert.equal((await scenario([], { shots: [] })).asked.length, 0);
  assert.equal((await scenario([], { visual: { on: false } })).asked.length, 0);
  const none = await scenario([], { noAgent: true });
  assert.equal(none.asked.length, 0);
  assert.doesNotMatch(none.log, /🎨/);
});

test("评审没有给出结论：不拦，留言说明", async () => {
  const s = await scenario(["看了一半", "还是没写"]);
  assert.equal(s.asked.length, 2);
  assert.match(s.log, /视觉评审没有给出明确结论.*不拦/);
  assert.equal(s.i.visualFixes ?? 0, 0);
});
