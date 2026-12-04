import { createServer } from "node:http";
import { test } from "node:test";
import assert from "node:assert/strict";
import { cliErrorText, fromMultica, Multica } from "../src/multica.ts";
import { setupWork } from "./helpers.ts";

const id = (n: number) => `00000000-0000-4000-b000-${String(n).padStart(12, "0")}`;
const binding = { workspace: id(1), project: id(2), writeBack: false };
const issue = (n: number, status = "todo") => ({ id: id(n), project_id: binding.project, identifier: `MUL-${n}`, title: "筛选", status });
function setup(writeBack = false) {
  const { work } = setupWork({ simulate: true });
  const p = work.saveProject({ key: "MC", name: "接入测试", sync: { source: "multica" }, multica: { ...binding, writeBack } });
  return { work, p };
}
test("HTTP 项目链接、凭据校验、空间与分页项目及只读任务均不依赖 CLI", async (t) => {
  const server = createServer((req, res) => {
    const u = new URL(req.url!, 'http://localhost');
    if (req.headers.authorization !== 'Bearer demo-secret') { res.writeHead(401); return res.end(); }
    if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
    if (u.pathname === '/api/workspaces') return res.end(JSON.stringify([{id:id(1), name:'研发'}]));
    if (u.searchParams.get('workspace_id') === id(1)) {
      const offset = Number(u.searchParams.get('offset'));
      if (u.pathname === '/api/projects') return res.end(JSON.stringify({ projects:[{id:id(2+offset), workspace_id:id(1), title:`项目${offset}`} ], total:2 }));
      if (u.pathname === '/api/issues' && u.searchParams.get('project_id') === id(2)) return res.end(JSON.stringify({issues:[issue(4)]}));
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0,'127.0.0.1',r)); t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const { settings, work } = setupWork({ simulate:true });
  assert.equal(await settings.connectMultica(`${origin}/cloudrouter/projects/${id(2)}`, 'demo-secret'), 1);
  await assert.rejects(settings.connectMultica(origin,'wrong'), /Token 无效/);
  assert.equal(settings.multicaConnection()?.origin,origin);
  assert.deepEqual((await work.multicaClient.directory(id(1))).map(p => p.name), ['项目0', '项目1']);
  assert.deepEqual(await work.multicaClient.list(binding), [issue(4)]);
  assert.ok(!JSON.stringify(settings.get()).includes('demo-secret'));
  await assert.rejects(work.multicaClient.setStatus(binding, id(4), 'done'), /不能写回/);
  settings.disconnectMultica(); assert.equal(settings.multicaConnection(),null);
});

test("没连 HTTP 直连、服务器又没有 CLI：报错指向去哪配，不是让人去装 CLI", () => {
  const miss = Object.assign(new Error("spawn multica ENOENT"), { code: "ENOENT" });
  assert.match(cliErrorText(miss, false), /还没有连接 Multica：到「设置 → 集成与通知 → Multica」/);
  // 配了直连却仍回落到 CLI（写回状态等 CLI 专属路径）：这时确实是服务器缺 CLI
  assert.equal(cliErrorText(miss, true), "Hub 服务器未安装 multica CLI");
  // 装了 CLI 但调用失败（没登录、没权限、网络不通）：两种情况说法一致
  const failed = Object.assign(new Error("exit 1"), { code: 1 });
  for (const connected of [true, false]) assert.match(cliErrorText(failed, connected), /请检查登录、工作区权限和网络/);
});

test("目录选择显式限定工作区，不切换默认空间，只返回关联所需的名称和 ID", async () => {
  const cli = new Multica();
  cli.command = async (args) => {
    if (args[0] === "workspace") { assert.deepEqual(args, ["workspace", "list", "--output", "json"]); return JSON.stringify([{ id: id(1), name: "研发" }]); }
    assert.deepEqual(args, ["project", "list", "--workspace-id", id(1), "--output", "json"]);
    return JSON.stringify({ projects: [{ id: id(2), name: "平台", workspace_id: id(1), description: "略" }] });
  };
  assert.deepEqual(await cli.directory(), [{ id: id(1), name: "研发" }]);
  assert.deepEqual(await cli.directory(id(1)), [{ id: id(2), name: "平台" }]);
  await assert.rejects(cli.directory("invalid"), /无效/);
});

test("CLI 使用绑定的 UUID 和实际页长分页；拒绝跨项目或重复结果", async () => {
  const cli = new Multica(); const args: string[][] = [];
  cli.command = async (a) => { args.push(a); return JSON.stringify(args.length === 1 ? { issues: [issue(3)], has_more: true } : { issues: [issue(4)], has_more: false }); };
  assert.equal((await cli.list(binding)).length, 2);
  assert.ok(args.every((a) => a[a.indexOf("--project") + 1] === binding.project && a[a.indexOf("--workspace-id") + 1] === binding.workspace));
  assert.equal(args[1].at(-1), "1");
  cli.command = async () => JSON.stringify({ issues: [issue(3)], has_more: true });
  await assert.rejects(cli.list(binding), /分页重复/);
  cli.command = async () => JSON.stringify({ issues: [{ ...issue(3), project_id: id(123) }] });
  await assert.rejects(cli.list(binding), /非绑定项目/);
  await assert.rejects(cli.setStatus(binding, id(3), "done"), /不能写回/);
  cli.command = async (a) => { assert.deepEqual(a, ["issue", "status", id(3), "cancelled", "--workspace-id", binding.workspace]); return ""; };
  await cli.setStatus({ ...binding, writeBack: true }, id(3), "canceled");
});
test("后台持有旧项目快照时写回，不回滚用户刚选的来源和 Multica 绑定", () => {
  const {work} = setupWork({simulate:true});
  const p = work.saveProject({name:'切换',key:'MC',sync:{source:'linear'}});
  const stale = work.proj(p.id)!;
  work.saveProject({name:p.name,key:p.key,sync:{source:'multica'},multica:binding},p.id);
  work['saveProj'](stale);
  assert.equal(work.proj(p.id)?.sync.source,'multica'); assert.deepEqual(work.proj(p.id)?.multica,binding);
  work.saveProject({name:p.name,key:p.key,sync:{source:'linear'}},p.id);
  assert.equal(work.proj(p.id)?.sync.source,'linear');
});

test('Multica 单合并后停在待审核；人工提测通过才完成，打回只派一次修复', async()=>{
  const {work,p}=setup();work.setLead(p.id,{mode:'on_demand',acceptance:'lead'});
  let first='in_review',second='in_review';work.multicaClient.list=async()=>[issue(3,first),issue(4,second)];
  work.multicaClient.setStatus=async()=>assert.fail('只读项目不回写');await work.syncMultica(p.id);
  const ids=work.list(p.id).map(i=>i.id);const starts:number[]=[];work.startRun=async i=>{starts.push(i.id);return null;};
  for(const id of ids){const i=work.find(id);Object.assign(i,{assignee:'developer',title:'后端计算',lifecycleDone:true,pr:{number:0,branch:'agent/fix',local:'local',state:'merged',checks:'passing'}});work['save'](i);
    await work['leadAccept'](i,'合并后检查通过');await work['leadAccept'](i,'重复通知');assert.equal(work.find(id).status,'in_review');assert.ok(work.find(id).leadAccepted);
    assert.equal(work['track'](id,true)?.w.code,'lead-accepted');assert.equal(work.detail(id).activity.filter(c=>c.body.startsWith('✅ 负责人验收完成')).length,1);
  }
  assert.deepEqual(starts,[]);first='done';second='in_progress';await work.syncMultica(p.id);await work.syncMultica(p.id);
  assert.equal(work.find(ids[0]).status,'done');assert.equal(work.find(ids[1]).status,'todo');assert.equal(work.find(ids[1]).pr?.state,'open');assert.equal(work.find(ids[1]).leadAccepted,null);assert.deepEqual(starts,[ids[1]]);
});
test("只读同步：重复导入去重，未知状态不新建，不撤销本地变更，不写回", async () => {
  const { work, p } = setup(); let status = "todo";
  work.multicaClient.list = async () => [issue(3, status), issue(4, "custom")];
  work.multicaClient.setStatus = async () => { assert.fail("只读不能写回"); };
  assert.match(await work.syncMultica(p.id), /custom/); const [i] = work.list(p.id);
  assert.equal(i.multica?.identifier, "MUL-3"); assert.equal(i.assignee, null);
  await work.update(i.key, { status: "in_review" }); await work.syncMultica(p.id);
  assert.equal(work.list(p.id).length, 1); assert.equal(work.find(i.key).status, "in_review");
  status = "blocked"; await work.syncMultica(p.id); assert.equal(work.find(i.key).status, "in_review");
  status = "cancelled"; await work.syncMultica(p.id); assert.equal(work.find(i.key).status, "canceled");
  assert.equal(fromMultica("custom"), null);
});
test("双向同步：写回失败后可重试、不回声；同时修改以读到的新远端状态为准", async () => {
  const { work, p } = setup(true); let status = "todo", attempts = 0;
  work.multicaClient.list = async () => [issue(3, status)];
  work.multicaClient.setStatus = async (_b, _id, s) => { if (++attempts === 1) throw Error("拒绝"); status = s; };
  await work.syncMultica(p.id); const [i] = work.list(p.id);
  await work.update(i.key, { status: "in_review" }); await assert.rejects(work.syncMultica(p.id), /拒绝/);
  await work.syncMultica(p.id); await work.syncMultica(p.id); assert.equal(attempts, 2);
  await work.update(i.key, { status: "backlog" }); status = "done"; await work.syncMultica(p.id);
  assert.equal(work.find(i.key).status, "done"); assert.equal(attempts, 2);
});
test("同步时改来源，不导入之前请求的项目；禁止同一远端重复绑定", async () => {
  const { work, p } = setup();
  assert.throws(() => work.saveProject({ key: "MM", name: "另一个", multica: binding }), /已绑定/);
  let release!: () => void;
  work.multicaClient.list = async () => { await new Promise<void>((r) => { release = r; }); return [issue(3)]; };
  const run = work.syncMultica(p.id); await assert.rejects(work.syncMultica(p.id), /正在同步/);
  work.saveProject({ key: p.key, name: p.name, sync: { source: "manual" } }, p.id);
  release(); await assert.rejects(run, /变更/); assert.equal(work.list(p.id).length, 0);
});
