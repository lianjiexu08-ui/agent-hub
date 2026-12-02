/**
 * 拆单第三步：开工前按文件边界排队——要改的文件正被别的单改着就等它合并，合并后自动开始。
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
import { classify } from "../src/handoff.ts";
import { tmpWs } from "./helpers.ts";

const qas: QA[] = [];
after(() => qas.forEach((q) => q.stop()));
function setup() {
  const store = new Store(":memory:");
  for (const name of ["developer", "tester"]) store.upsertAgent(AgentSchema.parse({ name, description: name }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5, 15], reviewFailRate: 0 }), { maxConcurrency: 8, maxDepth: 3, maxHops: 3 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(tmpWs(), () => null), simulate: true });
  const qa = new QA(store, runtime, settings, (id) => work.proj(id), true, { stepMs: 2 });
  work.qa = qa; qas.push(qa);
  const p = work.saveProject({ name: "演示", key: "FQ" });
  return { store, runtime, work, p };
}
const scope = (...files: string[]) => ({ modify: files, add: [], keep: [] });
/** 一张正在改 files 的单（进行中，不真的跑） */
async function busy(s: ReturnType<typeof setup>, title: string, files: string[], extra: Record<string, unknown> = {}) {
  const v = await s.work.create({ projectId: s.p.id, title, status: "backlog", scope: scope(...files) });
  const i = s.work.find(v.key);
  Object.assign(i, { status: "in_progress", assignee: "developer", ...extra });
  s.store.docPut("issues", i.id, i);
  return v.key;
}
const stopAll = (s: ReturnType<typeof setup>) => { s.work.pauseStarts = true; for (const t of s.store.listTasks({})) s.runtime.cancel(t.id); };

test("要改的文件正被别的单改着：排队，交接显示在等它；它合并后自动开始", async () => {
  const s = setup();
  const a = await busy(s, "A", ["src/api/tickets.py"]);
  const b = await s.work.create({ projectId: s.p.id, title: "B", status: "backlog", scope: scope("src/api/tickets.py", "src/b.ts") });
  await s.work.update(b.key, { status: "todo", assignee: "developer" });
  await new Promise((r) => setTimeout(r, 30));
  const held = s.work.find(b.key);
  assert.equal(held.status, "todo", "没有开始");
  assert.deepEqual({ on: held.hold?.on, files: held.hold?.files }, { on: [a], files: ["src/api/tickets.py"] });
  const w = s.work.view(held).wait!;
  assert.equal(w.code, "files");
  assert.match(w.reason, new RegExp(`正被 ${a} 改着`));
  assert.match(s.work.detail(b.key).activity.map((x: { body: string }) => x.body).join("\n"), /等它合并后自动开始/);
  await s.work.update(a, { status: "done" });
  await new Promise((r) => setTimeout(r, 50));
  assert.notEqual(s.work.find(b.key).status, "todo", "A 完成后 B 开始了");
  assert.match(s.work.detail(b.key).activity.map((x: { body: string }) => x.body).join("\n"), /要改的文件空出来了/);
  stopAll(s);
});

test("已交付但还没合并的单也占着文件；已合并的不占", async () => {
  const s = setup();
  const a = await busy(s, "A", ["src/x.ts"], { status: "in_review", pr: { number: 1, branch: "b", state: "open", checks: "passing", tests: null } });
  const b = await s.work.create({ projectId: s.p.id, title: "B", status: "backlog", scope: scope("src/x.ts") });
  assert.deepEqual(s.work["fileBlockers"](s.work.find(b.key)).map((x: { key: string }) => x.key), [a]);
  const i = s.work.find(a); i.pr!.state = "merged"; s.store.docPut("issues", i.id, i);
  assert.deepEqual(s.work["fileBlockers"](s.work.find(b.key)), []);
});

test("不排队的情况：没有拆单范围的单、依赖关系已经管着的、别的项目的、目录与文件不相交的", async () => {
  const s = setup();
  const a = await busy(s, "A", ["src/api"]);
  const plain = await s.work.create({ projectId: s.p.id, title: "没有范围", status: "backlog" });
  assert.deepEqual(s.work["fileBlockers"](s.work.find(plain.key)), []);
  const dep = await s.work.create({ projectId: s.p.id, title: "依赖 A", status: "backlog", scope: scope("src/api/x.py"), dependsOn: [a] });
  assert.deepEqual(s.work["fileBlockers"](s.work.find(dep.key)), []);
  const q = s.work.saveProject({ name: "别的", key: "OT" });
  const other = await s.work.create({ projectId: q.id, title: "别的项目", status: "backlog", scope: scope("src/api/x.py") });
  assert.deepEqual(s.work["fileBlockers"](s.work.find(other.key)), []);
  const apart = await s.work.create({ projectId: s.p.id, title: "不相交", status: "backlog", scope: scope("src/apix.ts") });
  assert.deepEqual(s.work["fileBlockers"](s.work.find(apart.key)), [], "src/api 和 src/apix.ts 不相交");
  const inside = await s.work.create({ projectId: s.p.id, title: "目录里", status: "backlog", scope: scope("src/api/y.py") });
  assert.equal(s.work["fileBlockers"](s.work.find(inside.key)).length, 1, "目录下的文件算重叠");
});

test("挡着的单不在了（取消等）但没被唤醒：交接判为孤儿，巡检会接着推", async () => {
  const s = setup();
  const a = await busy(s, "A", ["src/x.ts"]);
  const b = await s.work.create({ projectId: s.p.id, title: "B", status: "backlog", scope: scope("src/x.ts") });
  await s.work.update(b.key, { status: "todo", assignee: "developer" });
  await new Promise((r) => setTimeout(r, 20));
  const i = s.work.find(a); i.status = "canceled"; s.store.docPut("issues", i.id, i);
  s.work["invalidate"](); // 直接改了库，清掉缓存
  const w = classify(s.work["facts"](s.work.find(b.key)));
  assert.equal(w.code, "orphan-start");
  stopAll(s);
});
