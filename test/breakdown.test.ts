/**
 * 目标拆单：解析、规则校验（文件重叠、依赖、检查方式、大小）、分批，以及不合格时带着问题重拆。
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
import { Assistant } from "../src/assistant.ts";
import { simulatedLLM } from "../src/simulate.ts";
import { AgentSchema } from "../src/types.ts";
import { extractCriteria } from "../src/quality.ts";
import { parsePlan, planDescription, planLayers, validatePlan, type PlanItem } from "../src/breakdown.ts";
import { tmpWs } from "./helpers.ts";

const item = (o: Partial<PlanItem> & { files?: string[] }): PlanItem => ({
  title: o.title ?? "一张单", goal: o.goal ?? "交付一件事", notes: "",
  scope: o.scope ?? { modify: o.files ?? ["src/a.ts"], add: [], keep: [] },
  criteria: o.criteria ?? [{ text: "能用", check: "cmd", how: "npm test" }],
  size: o.size ?? 100, dependsOn: o.dependsOn ?? [],
});

test("校验：同时开发的两张单改同一个文件 → 不通过；加了依赖（含间接依赖）就可以", () => {
  const two = [item({ title: "A", files: ["src/api/tickets.py"] }), item({ title: "B", files: ["src/api/tickets.py", "src/b.ts"] })];
  const r = validatePlan(two);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /第 1 项和第 2 项会同时开发，但都要改 src\/api\/tickets\.py/);
  assert.deepEqual(validatePlan([two[0], { ...two[1], dependsOn: [1] }]).errors, []);
  // 目录和目录下的文件也算重叠
  assert.equal(validatePlan([item({ files: ["src/api"] }), item({ files: ["src/api/x.py"] })]).errors.length, 1);
  // 间接依赖：3 依赖 2，2 依赖 1，1 和 3 改同一个文件不冲突
  assert.deepEqual(validatePlan([item({ files: ["x.ts"] }), item({ files: ["y.ts"], dependsOn: [1] }), item({ files: ["x.ts"], dependsOn: [2] })]).errors, []);
});

test("校验：检查方式、测试文件在范围里、大小上限、依赖只能指向前面", () => {
  const r = validatePlan([
    item({ criteria: [{ text: "能导入", check: "" as never, how: "" }] }),
    item({ title: "测试不在范围", files: ["src/b.ts"], criteria: [{ text: "能导出", check: "test", how: "test/export.test.ts::导出" }] }),
    item({ title: "太大", files: ["src/c.ts"], size: 900 }),
    item({ title: "依赖后面", files: ["src/d.ts"], dependsOn: [5] }),
  ]);
  assert.ok(r.errors.some((e) => /没有写检查方式/.test(e)));
  assert.ok(r.errors.some((e) => /test\/export\.test\.ts 不在这张单的会改或新增文件里/.test(e)));
  assert.ok(r.errors.some((e) => /预计改动 900 行，超过上限 400 行/.test(e)));
  assert.ok(r.errors.some((e) => /依赖第 5 项：只能依赖排在它前面的项/.test(e)));
  const ok = validatePlan([item({ scope: { modify: ["src/b.ts"], add: ["test/export.test.ts"], keep: [] }, criteria: [{ text: "能导出", check: "test", how: "test/export.test.ts::导出" }] })]);
  assert.deepEqual(ok.errors, []);
});

test("校验：会改的文件在仓库里不存在只提示，不打回", () => {
  const r = validatePlan([item({ files: ["src/nope.ts"] })], (f) => f !== "src/nope.ts");
  assert.deepEqual(r.errors, []);
  assert.match(r.warnings[1][0], /src\/nope\.ts 在仓库里不存在/);
});

test("分批：按依赖分层，同一批同时开始", () => {
  assert.deepEqual(planLayers([{ dependsOn: [] }, { dependsOn: [1] }, { dependsOn: [1] }, { dependsOn: [2, 3] }, { dependsOn: [] }]), [[1, 5], [2, 3], [4]]);
});

test("解析：取最后一个 json 代码块；写成描述后验收标准能被逐条识别", () => {
  const text = "先看了代码。\n```json\n{\"items\":[]}\n```\n改一下：\n```json\n{\"items\":[{\"title\":\"筛选\",\"goal\":\"列表按状态筛选\",\"scope\":{\"modify\":[\"./src/list.ts/\"],\"add\":[],\"keep\":[\"详情页\"]},\"criteria\":[{\"text\":\"只返回 open\",\"check\":\"test\",\"how\":\"t.py::x\"},{\"text\":\"下拉框样式一致\",\"check\":\"judge\",\"how\":\"对比现有控件\"}],\"size\":150,\"depends_on\":[]}]}\n```";
  const p = parsePlan(text)!;
  assert.equal(p.items.length, 1);
  assert.deepEqual(p.items[0].scope.modify, ["src/list.ts"], "路径去掉 ./ 和结尾的 /");
  const d = planDescription(p.items[0]);
  assert.match(d, /## 范围/);
  assert.deepEqual(extractCriteria(d).length, 2, "开发和检查读到的验收标准就是这两条");
  assert.match(d, /只返回 open（检查：测试 · t\.py::x）/);
  assert.equal(parsePlan("没有 json"), null);
});

const qas: { stop(): void }[] = [];
after(() => qas.forEach((q) => q.stop()));
function setup() {
  const store = new Store(":memory:");
  for (const name of ["developer", "planner", "project-lead"]) store.upsertAgent(AgentSchema.parse({ name, description: name }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5, 15] }), { maxConcurrency: 8, maxDepth: 3, maxHops: 3 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(tmpWs(), () => null), simulate: true });
  const p = work.saveProject({ name: "演示", key: "BD" });
  const pp = work.proj(p.id)!;
  pp.repo = { fullName: "x/y", defaultBranch: "main" };
  work["saveProj"](pp);
  return { store, settings, runtime, work, p };
}
const json = (items: unknown[]) => "```json\n" + JSON.stringify({ items }) + "\n```";
const raw = (title: string, files: string[], dependsOn: number[] = []) => ({ title, goal: title, scope: { modify: files, add: [], keep: [] }, criteria: [{ text: "能用", check: "cmd", how: "npm test" }], size: 100, depends_on: dependsOn });

test("拆单：第一次文件重叠被打回，带着问题重拆，第二次通过", async () => {
  const s = setup();
  const asked: string[] = [];
  const answers = [json([raw("A", ["src/x.ts"]), raw("B", ["src/x.ts"])]), json([raw("A", ["src/x.ts"]), raw("B", ["src/x.ts"], [1])])];
  s.runtime.callAgent = (async (_a: string, input: string) => { asked.push(input); return { taskId: "", status: "completed", result: answers.shift() ?? "", error: null, timedOut: false }; }) as never;
  const r = await s.work.breakdown(s.p.id, "工单列表支持筛选");
  assert.equal(r.attempts, 2);
  assert.deepEqual(r.errors, []);
  assert.equal(r.agent, "planner");
  assert.deepEqual(r.layers, [[1], [2]]);
  assert.match(asked[0], /^【目标拆单】/);
  assert.match(asked[1], /没有通过 Hub 的检查[\s\S]*都要改 src\/x\.ts/);
});

test("拆单：重拆两次仍不合格，带着问题交回（不无限重试）", async () => {
  const s = setup();
  let n = 0;
  s.runtime.callAgent = (async () => { n++; return { taskId: "", status: "completed", result: json([raw("A", ["src/x.ts"]), raw("B", ["src/x.ts"])]), error: null, timedOut: false }; }) as never;
  const r = await s.work.breakdown(s.p.id, "目标");
  assert.equal(n, 3);
  assert.equal(r.items.length, 2);
  assert.ok(r.errors.length);
});

test("拆单：项目没有仓库时不拆", async () => {
  const s = setup();
  const q = s.work.saveProject({ name: "无仓库", key: "NR" });
  await assert.rejects(s.work.breakdown(q.id, "目标"), /没有绑定仓库/);
});

test("管家：breakdown_goal 在后台拆单，完成后计划卡片出现在对话里；没有仓库的项目改用 propose_plan", async () => {
  const s = setup();
  const a = new Assistant(s.store, s.runtime, s.work, s.settings, () => simulatedLLM({ delayMs: [1, 2] }), true);
  const tool = (name: string, input: unknown) => (a as unknown as { butlerTool: (n: string, i: unknown, c: unknown[]) => Promise<string> }).butlerTool(name, input, []);
  const reply = await tool("breakdown_goal", { project: "BD", goal: "工单列表支持按状态筛选" });
  assert.match(reply, /已交给拆单智能体/);
  const t0 = Date.now();
  while (!a.conversation().some((m) => m.card?.type === "plan")) { if (Date.now() - t0 > 10_000) throw new Error("等待超时"); await new Promise((r) => setTimeout(r, 20)); }
  const card = a.conversation().find((m) => m.card?.type === "plan")!.card!;
  assert.equal(card.items.length, 3);
  assert.deepEqual(card.layers, [[1], [2, 3]]);
  assert.ok(card.items[0].checks.length && card.items[0].scope.modify.length);
  assert.match(card.items[0].description, /## 验收标准/);
  s.work.saveProject({ name: "无仓库", key: "NR" });
  assert.match(await tool("breakdown_goal", { project: "NR", goal: "x" }), /改用 propose_plan/);
});

test("目标页：并发提交被拒，拆单失败留下可见原因并释放项目", async () => {
  const s = setup();
  const a = new Assistant(s.store, s.runtime, s.work, s.settings, () => simulatedLLM(), true);
  let fail!: (e: Error) => void;
  s.work.breakdown = () => new Promise((_resolve, reject) => { fail = reject; });
  a.breakdownGoal("BD", "按状态筛选");
  assert.deepEqual(a.breakdownProgress(), [{ projectId: s.p.id, goal: "按状态筛选" }]);
  assert.throws(() => a.breakdownGoal("BD", "另一个目标"), /正在生成/);
  fail(new Error("读取仓库失败"));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(a.breakdownProgress(), []);
  assert.equal(a.conversation().at(-1)?.breakdownError?.projectId, s.p.id);
  assert.match(a.conversation().at(-1)!.text, /读取仓库失败/);
});

test("创建：计划里的范围与检查方式存进工作项", async () => {
  const s = setup();
  const v = await s.work.create({ projectId: s.p.id, title: "筛选", description: "x", status: "backlog", scope: { modify: ["src/a.ts"], add: [], keep: [] }, checks: [{ text: "能用", check: "cmd", how: "npm test" }] });
  const i = s.work.find(v.key);
  assert.deepEqual(i.scope?.modify, ["src/a.ts"]);
  assert.equal(i.checks?.[0].check, "cmd");
});

test("拆单进行中，PLAN 工作目录不会被定期清扫回收", async () => {
  const s = setup();
  const removed: string[] = [];
  const ws = s.work["workspace"] as unknown as { keys: (p: unknown) => string[]; remove: (p: unknown, k: string) => Promise<boolean> };
  ws.keys = () => ["PLAN"];
  ws.remove = async (_p, k) => { removed.push(k); return true; };
  let release!: () => void;
  s.runtime.callAgent = (async () => { await new Promise<void>((r) => (release = r)); return { taskId: "", status: "completed", result: json([raw("A", ["src/x.ts"])]), error: null, timedOut: false }; }) as never;
  const run = s.work.breakdown(s.p.id, "目标");
  await new Promise((r) => setTimeout(r, 20));
  await s.work.sweepWorkspaces();
  assert.deepEqual(removed, [], "使用中不回收");
  release();
  await run;
  await s.work.sweepWorkspaces();
  assert.deepEqual(removed, ["PLAN"], "用完之后可以回收");
});
