/**
 * 单会话流程：一个智能体一个会话做完，验证命令把关（不另起模型验收），合并前一次独立评审。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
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

const qas: QA[] = [];
after(() => qas.forEach((q) => q.stop()));
const DESC = "批量导入。\n\n验收标准：\n- 支持四列\n- 格式错误的行给出行号提示\n- 一次最多 500 行";

function setup(opt: { simulate?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "hub-single-"));
  const store = new Store(":memory:");
  for (const name of ["developer", "tester", "project-lead", "code-reviewer"]) store.upsertAgent(AgentSchema.parse({ name, description: name }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5, 15], reviewFailRate: 0 }), { maxConcurrency: 8, maxDepth: 3, maxHops: 3 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(root, () => null), simulate: opt.simulate ?? false });
  const p = work.saveProject({ name: "演示", key: "PC" });
  const pp = work.proj(p.id)!;
  pp.repo = { fullName: "x/y", defaultBranch: "main" };
  work["saveProj"](pp);
  return { root, store, settings, runtime, work, p };
}
const setDelivery = (s: ReturnType<typeof setup>, dv: Record<string, unknown>) => { const pp = s.work.proj(s.p.id)!; pp.delivery = { baseBranch: "", mode: "pr", localPath: "", afterMerge: "", ...dv } as never; s.work["saveProj"](pp); };
const log = (s: ReturnType<typeof setup>, key: string) => s.work.detail(key).activity.map((a: { body: string }) => a.body).join("\n");
/** 在工作项目录里建一个有一次提交的 git 仓库 */
function gitDir(s: ReturnType<typeof setup>, key: string) {
  const dir = s.work["workspace"].dir(s.work.proj(s.p.id)!, key);
  mkdirSync(dir, { recursive: true });
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  git("init", "-q"); git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}


function withQa(s: ReturnType<typeof setup>) {
  const qa = new QA(s.store, s.runtime, s.settings, (id) => s.work.proj(id), true, { stepMs: 2 });
  qa.forceFail = false;
  s.work.qa = qa;
  qas.push(qa);
  const enq = qa.enqueue.bind(qa);
  const n = { queued: 0 };
  qa.enqueue = ((...a: Parameters<QA["enqueue"]>) => { n.queued++; return enq(...a); }) as never;
  return n;
}
async function run(s: ReturnType<typeof setup>, key: string) {
  const t0 = Date.now();
  while (!["in_review", "done"].includes(s.work.find(key).status)) { if (Date.now() - t0 > 20_000) throw new Error("等待超时"); await new Promise((r) => setTimeout(r, 20)); }
  return s.work.find(key);
}
const stop = (s: ReturnType<typeof setup>) => { for (const t of s.store.listTasks({})) s.runtime.cancel(t.id); };

test("单会话流程：验证命令通过就算检查通过，不启动模型验收，也不请负责人分诊", async () => {
  const s = setup({ simulate: true });
  const n = withQa(s);
  setDelivery(s, { testCmd: "make test" });
  s.work.setLead(s.p.id, { mode: "on_demand" });
  s.work["precheck"] = (async () => ({ ok: true, cmd: "make test", log: "" })) as never;
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", description: DESC, assignee: "developer", status: "todo" });
  const i = await run(s, v.key);
  assert.deepEqual(i.phases.map((r) => `${r.phase}:${r.result}`), ["do:pass", "test:pass"]);
  assert.match(i.phases.at(-1)!.note ?? "", /验证命令 `make test` 通过/);
  assert.equal(n.queued, 0, "没有启动模型验收");
  const text = log(s, v.key);
    assert.doesNotMatch(text, /分诊：/);
  const input = s.store.listTasks({}).find((t) => t.agent === "developer")!.input;
  assert.match(input, /单会话交付流程/, "步骤来自技能");
  assert.match(input, /和 Hub 的约定（单会话流程）/);
  stop(s);
});

test("单会话流程：验证命令没过带着输出退回，修好后通过；全程不启动模型验收", async () => {
  const s = setup({ simulate: true });
  const n = withQa(s);
  setDelivery(s, { testCmd: "make test" });
  let calls = 0;
  s.work["precheck"] = (async () => (++calls === 1 ? { ok: false, cmd: "make test", log: "FAILED test_b" } : { ok: true, cmd: "make test", log: "" })) as never;
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", description: DESC, assignee: "developer", status: "todo" });
  const i = await run(s, v.key);
  const tests = i.phases.filter((r) => r.phase === "test");
  assert.deepEqual(tests.map((r) => r.result), ["fail", "pass"]);
  assert.equal(n.queued, 0);
  assert.equal(i.cycle, 1);
  stop(s);
});

test("单会话流程：项目没配验证命令时，仍由模型验收把关", async () => {
  const s = setup({ simulate: true });
  const n = withQa(s);
  
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", description: DESC, assignee: "developer", status: "todo" });
  const i = await run(s, v.key);
  assert.equal(n.queued, 1);
  stop(s);
});


test("开发智能体按单子内容挂技能：前端单带前端规范和视觉设计，后端单带后端规范", async () => {
  const s = setup();
  const fe = await s.work.create({ projectId: s.p.id, title: "首页按钮样式调整", description: DESC, status: "backlog" });
  const be = await s.work.create({ projectId: s.p.id, title: "导入接口加重试", description: "接口超时要重试。", status: "backlog" });
  const extra = (key: string) => s.work["systemExtra"]({ issueId: s.work.find(key).id, parentId: null } as never, { skills: ["git-pr-workflow"] });
  assert.match(extra(fe.key), /前端开发规范/);
  assert.match(extra(fe.key), /界面视觉设计/);
  assert.doesNotMatch(extra(fe.key), /后端开发规范/);
  assert.match(extra(be.key), /后端开发规范/);
  assert.doesNotMatch(extra(be.key), /前端开发规范/);
});
