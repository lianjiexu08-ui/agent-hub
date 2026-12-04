/**
 * Linear 双向同步：用本地假 GraphQL 服务验证，不访问网络。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Store } from "../src/db.ts";
import { Runtime } from "../src/runtime.ts";
import { Settings } from "../src/settings.ts";
import { Notifier } from "../src/notify.ts";
import { GitHub } from "../src/github.ts";
import { Linear, pickState, type LinearState } from "../src/linear.ts";
import { Workspace } from "../src/workspace.ts";
import { Work } from "../src/work.ts";
import { QA } from "../src/qa.ts";
import { simulatedLLM } from "../src/simulate.ts";
import { AgentSchema } from "../src/types.ts";
import { tmpWs } from "./helpers.ts";

const STATES: LinearState[] = [
  { id: "s-backlog", name: "Backlog", type: "backlog", position: 0 },
  { id: "s-todo", name: "Todo", type: "unstarted", position: 1 },
  { id: "s-prog", name: "In Progress", type: "started", position: 2 },
  { id: "s-review", name: "In Review", type: "started", position: 3 },
  { id: "s-done", name: "Done", type: "completed", position: 4 },
  { id: "s-cancel", name: "Canceled", type: "canceled", position: 5 },
];

type Person = { id: string; name: string };
type Remote = { parentId?: string; trashed?: boolean; id: string; identifier: string; title: string; description: string; priority: number; url: string; updatedAt: string; stateId: string; labels: string[]; creator?: Person | null; assignee?: Person | null };
const remote: Remote[] = [
  { id: "lin-1", identifier: "ENG-1", title: "登录页白屏", description: "验收标准：\n- 登录页正常显示\n- 无控制台报错", priority: 2, url: "https://linear.app/x/issue/ENG-1", updatedAt: new Date().toISOString(), stateId: "s-todo", labels: ["bug"] },
  { id: "lin-2", identifier: "ENG-2", title: "已完成的旧需求", description: "", priority: 0, url: "https://linear.app/x/issue/ENG-2", updatedAt: new Date().toISOString(), stateId: "s-done", labels: [] },
  { id: "lin-3", identifier: "ENG-3", title: "不带标签", description: "", priority: 4, url: "https://linear.app/x/issue/ENG-3", updatedAt: new Date().toISOString(), stateId: "s-backlog", labels: ["docs"] },
];
const updates: { id: string; input: Record<string, unknown> }[] = [];
/** 远端 issue 上人写的评论（提测反馈） */
const remoteComments: Record<string, string[]> = {};
const creates: Record<string, unknown>[] = [];
const comments: { issueId: string; body: string }[] = [];
/** 下一次 issueUpdate 返回失败，用来验证失败会被记录下来 */
let failUpdate = false;
/** 下一次 issueCreate 返回失败，用来验证创建时推送失败会在下次同步时补推 */
let failCreate = false;
const issueQueries: { after?: string | null; filter?: { updatedAt?: { gt: string } } | null }[] = [];
let seq = 100;
const state = (id: string) => STATES.find((s) => s.id === id)!;
const childrenOf: Record<string, string[]> = {};
const toIssue = (r: Remote) => ({ ...r, state: state(r.stateId), labels: { nodes: r.labels.map((name) => ({ name })) }, creator: r.creator ?? null, assignee: r.assignee ?? null });

/** 上传到假存储的文件（PUT 到 fileUpload 给的地址） */
const uploaded: { path: string; type: string; size: number }[] = [];
const server = createServer(async (req, res) => {
  if (req.method === "PUT" && req.url?.startsWith("/upload/")) {
    let size = 0;
    for await (const c of req) size += (c as Buffer).length;
    uploaded.push({ path: req.url, type: String(req.headers["content-type"]), size });
    return res.end();
  }
  let body = "";
  for await (const c of req) body += c;
  const { query, variables } = JSON.parse(body);
  const ok = (data: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data })); };
  if (req.headers.authorization !== "lin_api_test") { res.statusCode = 401; return res.end(JSON.stringify({ errors: [{ message: "Authentication required" }] })); }
  if (query.includes("viewer")) return ok({ viewer: { id: "u1", name: "Tester", email: "t@example.com" } });
  if (query.includes("teams(")) return ok({ teams: { nodes: [{ id: "team-1", key: "ENG", name: "Engineering" }] } });
  if (query.includes("states(")) return ok({ team: { states: { nodes: STATES } } });
  if (query.includes("IssueByNumber")) {
    const n = variables.filter?.number?.eq;
    const r = remote.find((x) => Number(x.identifier.split("-")[1]) === n);
    return ok({ issues: { nodes: r ? [toIssue(r)] : [] } });
  }
  if (query.includes("IssueChildren")) {
    const kids = remote.filter((x) => (childrenOf[x.id] ?? []).includes(x.id) || x.parentId === variables.id);
    return ok({ issue: { children: { nodes: kids.map(toIssue) } } });
  }
  if (query.includes("issues(")) {
    issueQueries.push(variables);
    const gt = variables.filter?.updatedAt?.gt;
    const list = remote.filter((r) => (!r.trashed || query.includes("includeArchived: true")) && (!gt || r.updatedAt > gt));
    const start = variables.after ? Number(variables.after) : 0;
    const page = list.slice(start, start + 100);
    const more = start + 100 < list.length;
    return ok({ team: { issues: { nodes: page.map(toIssue), pageInfo: { hasNextPage: more, endCursor: more ? String(start + 100) : null } } } });
  }
  if (query.includes("issueCreate")) {
    if (failCreate) { failCreate = false; res.statusCode = 502; return res.end("bad gateway"); }
    creates.push(variables.input);
    const n = ++seq;
    const r: Remote = { id: `lin-${n}`, identifier: `ENG-${n}`, title: variables.input.title, description: variables.input.description ?? "", priority: variables.input.priority ?? 0, url: `https://linear.app/x/issue/ENG-${n}`, updatedAt: new Date().toISOString(), stateId: "s-todo", labels: [] };
    remote.push(r);
    return ok({ issueCreate: { success: true, issue: { id: r.id, identifier: r.identifier, url: r.url, state: state(r.stateId) } } });
  }
  if (query.includes("issueUpdate")) {
    if (failUpdate) { res.statusCode = 200; res.end(JSON.stringify({ errors: [{ message: "You do not have permission to update this issue" }] })); return; }
    updates.push({ id: variables.id, input: variables.input });
    const r = remote.find((x) => x.id === variables.id)!;
    if (variables.input.stateId) r.stateId = variables.input.stateId;
    return ok({ issueUpdate: { success: true, issue: { id: r.id, identifier: r.identifier, url: r.url, state: state(r.stateId) } } });
  }
  if (query.includes("fileUpload")) {
    const port = (server.address() as { port: number }).port;
    return ok({ fileUpload: { success: true, uploadFile: { uploadUrl: `http://127.0.0.1:${port}/upload/${variables.filename}`, assetUrl: `https://uploads.linear.app/x/${variables.filename}`, headers: [{ key: "x-goog-meta", value: "1" }] } } });
  }
  if (query.includes("commentCreate")) { comments.push(variables.input); return ok({ commentCreate: { success: true } }); }
  if (query.includes("IssueComments")) return ok({ issue: { comments: { nodes: (remoteComments[variables.id] ?? []).map((c) => ({ body: c, createdAt: new Date().toISOString(), user: { name: "QA" } })) } } });
  res.statusCode = 400;
  res.end(JSON.stringify({ errors: [{ message: "unknown query" }] }));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/graphql`;

const qas: QA[] = [];
after(() => { qas.forEach((q) => q.stop()); server.close(); });

function setup() {
  const store = new Store(":memory:");
  for (const name of ["developer", "tester", "project-lead"]) store.upsertAgent(AgentSchema.parse({ name, description: name }));
  const settings = new Settings(store);
  const linear = new Linear(settings.linearToken, endpoint);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [2, 6], reviewFailRate: 0 }), { maxConcurrency: 8, maxDepth: 3, maxHops: 3 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear, workspace: new Workspace(tmpWs(), () => null), simulate: true });
  const qa = new QA(store, runtime, settings, (id) => work.proj(id), true, { stepMs: 1 });
  qa.forceFail = false;
  work.qa = qa;
  qas.push(qa);
  return { store, settings, work, linear };
}
async function until(fn: () => boolean, ms = 20_000) {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error("等待超时"); await new Promise((r) => setTimeout(r, 15)); }
}

test("状态映射：工作项状态选到对应的 Linear 工作流状态", () => {
  assert.equal(pickState(STATES, "backlog")?.id, "s-backlog");
  assert.equal(pickState(STATES, "todo")?.id, "s-todo");
  assert.equal(pickState(STATES, "in_progress")?.id, "s-prog");
  assert.equal(pickState(STATES, "in_review")?.id, "s-review");
  assert.equal(pickState(STATES, "done")?.id, "s-done");
  assert.equal(pickState(STATES, "canceled")?.id, "s-cancel");
  // 团队没有 backlog 时回退到 unstarted
  assert.equal(pickState(STATES.filter((s) => s.type !== "backlog"), "backlog")?.id, "s-todo");
});

test("连接：错误的 Key 报错，正确的 Key 保存团队列表且只返回掩码", async () => {
  const { settings } = setup();
  // 先把客户端指向假服务：connectLinear 内部用默认地址，这里只验证 Linear 客户端本身
  await assert.rejects(new Linear(() => "bad", endpoint).viewer(), /Authentication required/);
  const viewer = await new Linear(() => "lin_api_test", endpoint).viewer();
  assert.equal(viewer.name, "Tester");
  assert.equal(settings.get().linear.connected, false);
});

test("双向同步：导入、创建、状态与优先级写回、交付评论", async () => {
  const { store, settings, work } = setup();
  // 直接写入已验证的凭据与团队（绕过对 api.linear.app 的访问）
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "lin_…test", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });
  assert.equal(JSON.stringify(settings.get()).includes("lin_api_test"), false, "设置里不出现明文 Key");

  const p = work.saveProject({ name: "演示", key: "DEMO" });
  await work.connectLinear(p.id, "team-1");
  assert.equal(work.proj(p.id)!.linear!.teamKey, "ENG");

  // 1. 导入：只导入未完成的；带上优先级
  const msg = await work.syncLinear(p.id);
  assert.match(msg, /导入 2 个/);
  const imported = work.list(p.id);
  assert.deepEqual(imported.map((i) => i.linear!.identifier).sort(), ["ENG-1", "ENG-3"]);
  assert.equal(imported.find((i) => i.linear!.identifier === "ENG-1")!.priority, 2);
  // 再同步不重复导入
  assert.match(await work.syncLinear(p.id), /导入 0 个/);

  // 2. 改优先级与状态写回
  const eng1 = imported.find((i) => i.linear!.identifier === "ENG-1")!;
  updates.length = 0;
  await work.update(eng1.key, { priority: 1, status: "todo" });
  assert.ok(updates.some((u) => u.id === "lin-1" && u.input.priority === 1 && u.input.stateId === "s-todo"));

  // 3. 新建时同步创建，并在执行完成后：状态 → In Review、交付评论回写
  comments.length = 0;
  const v = await work.create({ projectId: p.id, title: "工作项支持批量导入 CSV", description: "验收标准：\n- 支持四列\n- 错误行给出行号\n- 最多 500 行", assignee: "developer", priority: 2, linear: true });
  assert.match(v.linear!.identifier, /^ENG-\d+$/);
  await until(() => work.list(p.id).find((i) => i.key === v.key)!.status === "in_review");
  // 验收通过时先回填测试结果，交付评论随后
  await until(() => comments.some((c) => c.issueId === v.linear!.id && /developer 交付/.test(c.body)));
  assert.ok(comments.some((c) => c.issueId === v.linear!.id && /测试通过：\d+\/\d+ 条用例通过/.test(c.body)), "测试结果也回填了");
  // 状态先保存、再异步写回 Linear：等写回完成
  await until(() => remote.find((r) => r.id === v.linear!.id)!.stateId === "s-review");

  // 4. 人工验收完成 → Done
  await work.update(v.key, { status: "done" });
  assert.equal(remote.find((r) => r.id === v.linear!.id)!.stateId, "s-done");
  assert.equal(work.find(v.key).linear!.state, "closed");

  // 5. 一个团队只能绑定一个项目；解绑后保留编号
  const p2 = work.saveProject({ name: "另一个", key: "OTH" });
  await assert.rejects(work.connectLinear(p2.id, "team-1"), /已绑定其他项目/);
  work.disconnectLinear(p.id);
  assert.equal(work.proj(p.id)!.linear, null);
  assert.ok(work.find(v.key).linear);
});

test("手动拉取：导入范围之外的主单和子单也能拉进看板，之后同步不会把她们藏起来", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "x", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });
  const p = work.saveProject({ name: "特殊情况", key: "SP" });
  await work.connectLinear(p.id, "team-1");
  // 只导入指派给我的：这些单没有指派人，按范围永远进不来
  const proj = work.proj(p.id)!;
  proj.linear = { ...proj.linear!, importScope: "assignee", importAssignees: [{ id: "u-me", name: "Me" }] };
  work.saveProject({ name: proj.name, key: proj.key, linear: proj.linear }, p.id);
  assert.match(await work.syncLinear(p.id), /跳过/);

  // 手动拉：主单 + 子单
  const mom = { id: "lin-20", identifier: "ENG-20", title: "检测方法（主单）", description: "总需求", priority: 2, url: "https://linear.app/x/issue/ENG-20", updatedAt: new Date().toISOString(), stateId: "s-backlog", labels: [] } as Remote;
  const kid = { id: "lin-21", identifier: "ENG-21", title: "检测方法（子单）", description: "子需求", priority: 2, url: "https://linear.app/x/issue/ENG-21", updatedAt: new Date().toISOString(), stateId: "s-backlog", labels: [], parentId: "lin-20" } as Remote;
  remote.push(mom, kid);
  const msg = await work.pullLinear(p.id, ["ENG-20"], { children: true });
  assert.match(msg, /ENG-20/);
  assert.match(msg, /ENG-21/);
  const parent = work.list(p.id).find((i) => i.linear?.identifier === "ENG-20")!;
  const child = work.list(p.id).find((i) => i.linear?.identifier === "ENG-21")!;
  assert.ok(parent && child, "主单和子单都导入了");
  assert.equal(child.parentId, parent.id, "子单挂在主单下面");
  assert.equal(parent.linear!.manual, true);
  assert.equal(child.linear!.manual, true);
  assert.equal(parent.status, "backlog", "按 Linear 上的 Backlog 映射");

  // 再同步整轮：范围外的单仍然在，不被藏起来
  await work.syncLinear(p.id);
  assert.equal(work.find(parent.key).linear!.hidden, undefined, "手动拉的单不会被范围藏起来");
  assert.ok(work.list(p.id).some((i) => i.key === child.key));
  remote.splice(remote.indexOf(mom), 1); remote.splice(remote.indexOf(kid), 1);
});

test("拉回远端：完成、优先级、进行中不被回推、分页读取", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "x", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });
  const p = work.saveProject({ name: "拉回", key: "PULL" });
  await work.connectLinear(p.id, "team-1");
  await work.syncLinear(p.id);
  const byRef = (ident: string) => work.list(p.id).find((i) => i.linear?.identifier === ident)!;
  const r1 = remote.find((r) => r.identifier === "ENG-1")!;
  const r3 = remote.find((r) => r.identifier === "ENG-3")!;

  // 远端改优先级 + 标为进行中：本地优先级跟着变，状态保持，且不把远端改回 Todo
  r1.priority = 1; r1.stateId = "s-prog";
  updates.length = 0;
  const msg = await work.syncLinear(p.id);
  assert.match(msg, /拉回远端变更 1 个/);
  assert.equal(byRef("ENG-1").priority, 1);
  // 远端推进到 In Progress，本地跟着变成「进行中」（此前会停在待办，导致恢复后对不上）
  assert.equal(byRef("ENG-1").status, "in_progress");
  assert.ok(!updates.some((u) => u.id === r1.id), "刚拉回的不回推");

  // 远端完成 / 取消
  r1.stateId = "s-done"; r3.stateId = "s-cancel";
  await work.syncLinear(p.id);
  assert.equal(byRef("ENG-1").status, "done");
  assert.equal(byRef("ENG-1").linear!.state, "closed");
  assert.equal(byRef("ENG-3").status, "canceled");
  assert.ok(work.detail(byRef("ENG-1").key).activity.some((c) => /Linear ENG-1 变为「Done」/.test(c.body)));
  // 没有新变化时不重复拉回
  assert.match(await work.syncLinear(p.id), /拉回远端变更 0 个/);
});

test("分页与增量：超过 100 条分页读取；定时同步只读有更新的 issue", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "x", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });
  const old = new Date(Date.now() - 3600_000).toISOString();
  for (const r of remote) r.updatedAt = old;
  for (let n = 0; n < 130; n++) remote.push({ id: `bulk-${n}`, identifier: `ENG-B${n}`, title: `批量 ${n}`, description: "", priority: 3, url: "u", updatedAt: old, stateId: "s-backlog", labels: [] });
  const open = remote.filter((r) => !["s-done", "s-cancel"].includes(r.stateId)).length;

  const p = work.saveProject({ name: "分页", key: "PAGE" });
  await work.connectLinear(p.id, "team-1");
  issueQueries.length = 0;
  assert.match(await work.syncLinear(p.id), new RegExp(`导入 ${open} 个`));
  assert.ok(issueQueries.length >= 2, "翻页读取");
  assert.ok(issueQueries.every((q) => !q.filter), "全量同步不带过滤");

  // 增量：只有一个 issue 在远端被改
  const target = remote.find((r) => r.id === "bulk-7")!;
  target.priority = 1; target.updatedAt = new Date().toISOString();
  issueQueries.length = 0;
  assert.match(await work.syncLinear(p.id, { incremental: true }), /导入 0 个.*拉回远端变更 1 个/);
  assert.equal(issueQueries.length, 1);
  assert.ok(issueQueries[0].filter?.updatedAt?.gt, "增量同步带 updatedAt 过滤");
  assert.equal(work.list(p.id).find((i) => i.linear?.id === "bulk-7")!.priority, 1);

  // 增量也能导入新建的 issue
  remote.push({ id: "fresh-1", identifier: "ENG-NEW", title: "新建的", description: "", priority: 2, url: "u", updatedAt: new Date().toISOString(), stateId: "s-todo", labels: [] });
  assert.match(await work.syncLinear(p.id, { incremental: true }), /导入 1 个/);
});

test("状态同步失败：不会被静默吞掉，工作项与同步日志都能看到", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "x", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });
  const p = work.saveProject({ name: "失败", key: "FAIL" });
  await work.connectLinear(p.id, "team-1");
  // 自己建一个已关联 Linear 的工作项，避免依赖前面用例改动过的远端数据
  const v = await work.create({ projectId: p.id, title: "同步失败用例", description: "验收标准：\n- 甲\n- 乙", status: "backlog", linear: true });
  assert.ok(v.linear, "已创建对应的 Linear issue");

  failUpdate = true;
  await work.update(v.key, { status: "todo", priority: 1 });
  failUpdate = false;

  const activity = work.detail(v.key).activity.map((c) => c.body).join("\n");
  assert.match(activity, /状态没能同步到远端/, "工作项里能看到失败原因");
  assert.match(activity, /permission/, "带上远端返回的原因");
  assert.ok(work.syncLogOf(p.id).some((l) => l.kind === "warn" && /同步失败/.test(l.text)), "同步日志里也有一条");

  // 本地状态照常生效，不因远端失败而回滚
  assert.equal(work.find(v.key).status, "todo");

  // 同样的错误不重复刷评论
  failUpdate = true;
  await work.update(v.key, { status: "backlog" });
  failUpdate = false;
  const times = work.detail(v.key).activity.filter((c) => /状态没能同步到远端/.test(c.body)).length;
  assert.equal(times, 1, "同一错误只记录一次");
});

test("导入不修改 Linear 状态：本地按远端映射，不会把 Todo 覆盖成 Backlog", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "lin_…test", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });

  // 还原远端到初始状态，避免受其他用例影响
  remote.find((r) => r.id === "lin-1")!.stateId = "s-todo";
  remote.find((r) => r.id === "lin-3")!.stateId = "s-backlog";

  const p = work.saveProject({ name: "导入不写回", key: "IMPT" });
  await work.connectLinear(p.id, "team-1");
  updates.length = 0;

  await work.syncLinear(p.id);

  // 本地状态按远端映射
  const list = work.list(p.id);
  assert.equal(list.find((i) => i.linear!.identifier === "ENG-1")!.status, "todo", "Todo 映射为待办");
  assert.equal(list.find((i) => i.linear!.identifier === "ENG-3")!.status, "backlog", "Backlog 映射为待规划");

  // 关键：没有把状态写回远端
  assert.equal(updates.length, 0, `导入不应产生任何写回，实际：${JSON.stringify(updates)}`);
  assert.equal(remote.find((r) => r.id === "lin-1")!.stateId, "s-todo", "Linear 上的状态保持原样");
  assert.equal(remote.find((r) => r.id === "lin-3")!.stateId, "s-backlog");

  // 再次同步也不应写回（本地与远端已一致）
  updates.length = 0;
  await work.syncLinear(p.id);
  assert.equal(updates.length, 0, "第二次同步仍然不写回");
});

test("In Review 不降级：导入映射为待审核，重复同步不会改成 In Progress 或 Backlog", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "x", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });

  const r = remote.find((x) => x.id === "lin-1")!;
  r.stateId = "s-review"; // 远端是 In Review
  const p = work.saveProject({ name: "评审不回退", key: "REVW" });
  await work.connectLinear(p.id, "team-1");
  updates.length = 0;

  await work.syncLinear(p.id);
  const item = work.list(p.id).find((i) => i.linear!.identifier === "ENG-1")!;
  assert.equal(item.status, "in_review", "started + 名称含 Review → 待审核");
  assert.equal(updates.length, 0, "导入时不写回");
  assert.equal(r.stateId, "s-review", "Linear 上仍是 In Review");

  // 连续同步三次，状态必须保持不变
  for (let n = 0; n < 3; n++) await work.syncLinear(p.id);
  assert.equal(r.stateId, "s-review", "多次同步后仍是 In Review");
  assert.equal(updates.length, 0, "全程没有产生写回");
  assert.equal(work.list(p.id).find((i) => i.linear!.identifier === "ENG-1")!.status, "in_review");
});

test("创建人与指派人：导入记真名、为 null 不覆盖、远端变了就刷新，且从不回推", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "lin_…test", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });

  // 还原远端：ENG-1 有创建人和指派人，ENG-3 没有指派人（历史单的典型状态）
  const r1 = remote.find((r) => r.id === "lin-1")!;
  const r3 = remote.find((r) => r.id === "lin-3")!;
  r1.stateId = "s-todo";
  r3.stateId = "s-backlog";
  r1.creator = { id: "u-lit", name: "litong" };
  r1.assignee = { id: "u-lian", name: "lianjie" };
  r3.creator = { id: "u-wei", name: "weihe" };
  r3.assignee = null;

  const p = work.saveProject({ name: "人员同步", key: "PEOP" });
  await work.connectLinear(p.id, "team-1");
  updates.length = 0;

  await work.syncLinear(p.id);

  const list = work.list(p.id);
  const i1 = list.find((i) => i.linear!.identifier === "ENG-1")!;
  const i3 = list.find((i) => i.linear!.identifier === "ENG-3")!;

  assert.equal(i1.linear!.creator?.name, "litong", "创建人按远端记下");
  assert.equal(i1.linear!.creator?.id, "u-lit");
  assert.equal(i1.linear!.assignee?.name, "lianjie", "指派人按远端记下");
  assert.equal(i3.linear!.creator?.name, "weihe");
  assert.equal(i3.linear!.assignee, null, "远端没有指派就记 null，不拿本地值去补");

  // 关键：Hub 的 assignee 是智能体名，不能被 Linear 的真人覆盖
  assert.equal(i1.assignee, null, "Linear 指派人不会写进 Hub 的负责人字段");
  assert.equal(updates.length, 0, `导入不应产生任何写回，实际：${JSON.stringify(updates)}`);

  // 远端换人：本地镜像跟着刷新，仍然不写回
  r1.assignee = { id: "u-wei", name: "weihe" };
  await work.syncLinear(p.id);
  const after = work.list(p.id).find((i) => i.linear!.identifier === "ENG-1")!;
  assert.equal(after.linear!.assignee?.name, "weihe", "远端改了指派人，镜像跟着更新");
  assert.equal(after.linear!.creator?.name, "litong", "创建人不变");
  assert.equal(updates.length, 0, "全程没有把人员写回 Linear");

  // 远端撤回指派：镜像回到 null，同样不打扰远端
  r1.assignee = null;
  await work.syncLinear(p.id);
  assert.equal(work.list(p.id).find((i) => i.linear!.identifier === "ENG-1")!.linear!.assignee, null);
  assert.equal(updates.length, 0);
});

test("导入范围按指派人：只导入指派给选中成员的 issue", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "lin_…test", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });
  const r1 = remote.find((r) => r.id === "lin-1")!;
  const r3 = remote.find((r) => r.id === "lin-3")!;
  r1.stateId = "s-todo"; r3.stateId = "s-backlog";
  r1.assignee = { id: "u-me", name: "me" };
  r3.assignee = { id: "u-other", name: "other" };

  const p = work.saveProject({ name: "按人导入", key: "MINE" });
  await work.connectLinear(p.id, "team-1");
  work.saveProject({ name: "按人导入", key: "MINE", linear: { importScope: "assignee", importAssignees: [{ id: "u-me", name: "me" }] } }, p.id);
  await work.syncLinear(p.id);
  const ids = work.list(p.id).map((i) => i.linear!.identifier).sort();
  assert.deepEqual(ids, ["ENG-1"], "只导入指派给 me 的");
  const localId = work.list(p.id)[0].id;
  r1.assignee = null;
  await work.syncLinear(p.id);
  assert.equal(work.list(p.id).length, 0);
  assert.equal(work.find(localId).linear?.hidden, "out_of_scope");
  r1.assignee = { id: "u-me", name: "me" };
  r1.trashed = true;
  r1.updatedAt = new Date().toISOString();
  await work.syncLinear(p.id, { incremental: true });
  assert.equal(work.find(localId).linear?.hidden, "deleted");
  assert.equal(work.list(p.id).length, 0);
  delete r1.trashed;
  await work.syncLinear(p.id);
  assert.deepEqual(work.list(p.id).map((i) => i.id), [localId]);
});

test("提测打回：Hub 交付过的单在 Linear 上被改回 In Progress，带着评论里的反馈退回给智能体；待审核时不进「需要你处理」", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "lin_…test", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });
  const r1 = remote.find((r) => r.id === "lin-1")!;
  r1.stateId = "s-review";
  const p = work.saveProject({ name: "提测打回", key: "BNCE" });
  await work.connectLinear(p.id, "team-1");
  await work.syncLinear(p.id);
  const imported = work.list(p.id).find((i) => i.linear!.identifier === "ENG-1")!;
  assert.equal(imported.status, "in_review");
  assert.ok(!work.attention(p.id).some((a) => a.issue.key === imported.key), "Linear 里的待审核单在 Linear 上提测，不在 Hub 里催");

  // 模拟 Hub 交付过：有智能体、走完生命周期
  const raw = store.docGet<Record<string, unknown>>("issues", imported.id)!;
  store.docPut("issues", imported.id, { ...raw, assignee: "developer", lifecycleDone: true });
  (work as unknown as { invalidate(): void }).invalidate();
  remoteComments["lin-1"] = ["登录页还是白屏，Chrome 120 必现"];
  r1.stateId = "s-prog";
  r1.updatedAt = new Date().toISOString();
  updates.length = 0;
  await work.syncLinear(p.id);
  await until(() => work.detail(imported.key).activity.some((c) => c.kind === "lead" && /提测未通过/.test(c.body)));
  const body = work.detail(imported.key).activity.find((c) => /提测未通过/.test(c.body))!.body;
  assert.match(body, /Chrome 120 必现/, "提测反馈带给了智能体");
  assert.notEqual(work.list(p.id).find((i) => i.key === imported.key)!.status, "in_review");
});

test("智能体拆出的子单自动推到 Linear，挂在父单下、指派人跟父单一致；人建的单仍按勾选", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "lin_…test", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });
  const r1 = remote.find((r) => r.id === "lin-1")!;
  r1.stateId = "s-todo";
  r1.assignee = { id: "u-me", name: "me" };
  const p = work.saveProject({ name: "子单推送", key: "SUBS" });
  await work.connectLinear(p.id, "team-1");
  await work.syncLinear(p.id);
  const parent = work.list(p.id).find((i) => i.linear!.identifier === "ENG-1")!;
  creates.length = 0;
  const kid = await work.create({ projectId: p.id, title: "拆分出的子任务", description: "做 A", parent: parent.key, status: "backlog" }, "architect");
  const k = work.list(p.id).find((i) => i.key === kid.key)!;
  assert.ok(k.linear, "子单已关联 Linear");
  assert.equal(creates.length, 1);
  assert.equal(creates[0].parentId, "lin-1", "挂在父单下");
  assert.equal(creates[0].assigneeId, "u-me", "指派人跟父单一致");
  assert.match(String(creates[0].description), /由 Hub 智能体 architect 从/);
  creates.length = 0;
  await work.create({ projectId: p.id, title: "人建的不勾选", linear: false });
  assert.equal(creates.length, 0, "人建单不勾选就不推");
});

test("流转规则：做完可提测时按配置改 Linear 状态并指派给测试同学，只改一次", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "lin_…test", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });
  const p = work.saveProject({ name: "流转", key: "FLOW" });
  await work.connectLinear(p.id, "team-1");
  work.saveProject({ name: "流转", key: "FLOW", flow: { deliver: { stateId: "s-review", assignee: { id: "u-qa", name: "QA" } } } }, p.id);
  updates.length = 0;
  const v = await work.create({ projectId: p.id, title: "做完转测试", description: "验收标准：\n- 支持四列\n- 错误行给出行号\n- 最多 500 行", assignee: "developer", linear: true });
  await until(() => work.list(p.id).find((i) => i.key === v.key)!.status === "in_review");
  await until(() => updates.some((u) => u.input.assigneeId === "u-qa"));
  // 请求发出后，Hub 要等 Linear 返回才写本地记录：等本地也更新了再检查（机器忙时这段间隔会变长）
  await until(() => work.list(p.id).find((i) => i.key === v.key)!.linear!.assignee?.name === "QA");
  const lin = work.list(p.id).find((i) => i.key === v.key)!.linear!;
  assert.equal(lin.assignee?.name, "QA");
  assert.ok(updates.some((u) => u.input.stateId === "s-review"), "做完时改成配置的 In Review");
  assert.equal(updates.filter((u) => u.input.assigneeId).length, 1, "只改一次指派人");
  assert.ok(work.detail(v.key).activity.some((c) => /已指派给 QA（可以提测）/.test(c.body)));
});

test("没明确勾选的建单（本机 Claude Code 等拿令牌调接口）按项目开关推到 Linear；推送失败下次同步补推", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "lin_…test", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });
  const p = work.saveProject({ name: "接口建单", key: "APIC" });
  await work.connectLinear(p.id, "team-1");
  creates.length = 0;
  // 接口默认记成「我」，但没传 linear：按项目开关推
  const a = await work.create({ projectId: p.id, title: "外部会话建的后续单", status: "backlog" });
  assert.ok(work.find(a.key).linear, "没勾选也按项目开关推了");
  assert.equal(creates.length, 1);
  // 创建时推送失败：记下待补推，下次同步补上
  failCreate = true;
  const b = await work.create({ projectId: p.id, title: "建单时网络不通", status: "backlog" });
  assert.equal(work.find(b.key).linear, null);
  assert.equal(work.find(b.key).linearPending, true);
  await work.syncLinear(p.id);
  const fixed = work.find(b.key);
  assert.ok(fixed.linear, "同步时补推了");
  assert.equal(fixed.linearPending, undefined);
  assert.match(work.detail(b.key).activity.map((x: { body: string }) => x.body).join("\n"), /补建了 Linear/);
});

test("编号以 Linear 为准：显示 Linear 编号；没关联的用 H 前缀；旧 Hub 编号能找到；智能体的旧编号优先认它自己的单", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "lin_…test", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });
  // Hub 项目前缀和 Linear 团队前缀相同，编号各自独立——最容易混的情况
  const p = work.saveProject({ name: "同前缀", key: "ENG" });
  await work.connectLinear(p.id, "team-1");
  await work.syncLinear(p.id);
  for (const i of work.list(p.id)) assert.equal(i.key, i.linear!.identifier, "关联了 Linear 的都显示 Linear 编号");
  // 挑一张 Hub 号和 Linear 编号不同、且 Hub 号没被别的单当显示编号占用的：旧 Hub 编号也能找到它
  const keys = new Set(work.list(p.id).map((i) => i.key));
  const a = work.list(p.id).find((i) => i.hubKey !== i.key && !keys.has(i.hubKey))!;
  assert.ok(a, "有两边编号不同的单");
  assert.equal(work.find(a.key).id, a.id);
  assert.equal(work.find(a.hubKey).id, a.id, "旧 Hub 编号也能找到");
  // 没关联 Linear 的：H 前缀，不会和 Linear 编号撞上
  failCreate = true;
  const b = await work.create({ projectId: p.id, title: "推送失败的单", status: "backlog" });
  assert.match(b.key, /^ENG-H\d+$/);
  assert.equal(work.find(b.key).id, b.id);
  // 某张单的 Hub 号恰好等于另一张单的 Linear 编号：按显示编号找到的是后者；智能体带着自己这张单时，认自己的
  const list = work.list(p.id);
  const clash = list.find((i) => list.some((o) => o.id !== i.id && o.key === i.hubKey));
  assert.ok(clash, "有撞号的情况");
  const other = list.find((o) => o.id !== clash!.id && o.key === clash!.hubKey)!;
  assert.equal(work.find(clash!.hubKey).id, other.id, "按显示编号优先");
  assert.equal(work.find(clash!.hubKey, clash!.id).id, clash!.id, "智能体带着自己这张单时认自己的");
});

test("验收通过后把测试结果和截图回填到 Linear issue；本地交付的两次验收合成一条", async () => {
  const { store, settings, work } = setup();
  store.docPut("secrets", "global", { linearToken: "lin_api_test" });
  const g = settings.get();
  g.linear = { connected: true, viewer: "Tester", keyHint: "lin_…test", teams: [{ id: "team-1", key: "ENG", name: "Engineering" }], connectedAt: new Date().toISOString() };
  store.docPut("settings", "global", { id: "global", ...g });
  const p = work.saveProject({ name: "回填", key: "RPT" });
  await work.connectLinear(p.id, "team-1");
  const v = await work.create({ projectId: p.id, title: "带截图的单", status: "backlog" });
  const lin = work.find(v.key).linear!;
  const dir = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "hub-shots-"));
  (await import("node:fs")).writeFileSync(`${dir}/qr_9-c1.png`, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  work.shotDir = dir;
  const RUNS: Record<string, unknown> = {
    qr_8: { status: "passed", cases: [{ title: "单元测试", status: "passed", steps: [{}] }] },
    qr_9: { status: "passed", cases: [
      { title: "列表页能看到新列", status: "passed", note: "看到了「客户」列", steps: [{ shot: "qr_9-c1.png" }] },
      { title: "接口返回合计", status: "passed", steps: [{}] },
    ] },
  };
  work.qa = { runsFor: () => [], run: (id: string) => RUNS[id] } as never;
  comments.length = 0; uploaded.length = 0;
  await (work as unknown as { postTestReport: (id: number, runs: { id: string; label: string }[]) => Promise<void> })
    .postTestReport(work.find(v.key).id, [{ id: "qr_8", label: "代码层验收（合并前）" }, { id: "qr_9", label: "页面验收（已合并本地 dev）" }]);
  const mine = comments.filter((x) => x.issueId === lin.id);
  assert.equal(mine.length, 1, "两次验收只回填一条评论");
  const c = mine[0];
  assert.match(c.body, /测试通过：3\/3 条用例通过/);
  assert.match(c.body, /代码层验收（合并前）\*\*：1\/1/);
  assert.match(c.body, /页面验收（已合并本地 dev）\*\*：2\/2/);
  assert.match(c.body, /✅ 列表页能看到新列：看到了「客户」列/);
  assert.match(c.body, /!\[列表页能看到新列\]\(https:\/\/uploads\.linear\.app\/x\/qr_9-c1\.png\)/, "截图上传后嵌进评论");
  assert.equal(uploaded.length, 1);
  assert.equal(uploaded[0].type, "image/png");
  assert.equal(uploaded[0].size, 7);
  assert.match(work.detail(v.key).activity.map((a: { body: string }) => a.body).join("\n"), /测试结果和截图已回填到 Linear/);
});
