import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer, type AddressInfo} from 'node:net';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../src/db.ts';
import {setupWork,tmpWs} from './helpers.ts';
import {planKey} from '../src/work/staged-delivery.ts';

test('隔离 Hub 启动：中断评审回到等待重评，HTTP 手动扫描复用原单证据，不派开发也不取消卡片', {timeout:30000},async t=>{
  const dir=tmpWs('flow-http-'),db=join(dir,'fixture.db'),token=randomUUID();
  const f=setupWork({agents:['developer','project-lead','code-reviewer']});
  const p=f.work.saveProject({name:'fixture',key:'FH',delivery:{mode:'local',localPath:dir}});
  const add=async(title:string)=>f.work.find((await f.work.create({projectId:p.id,title,status:'backlog'})).id);
  const a=await add('原单'),b=await add('[OPS-13] 导入副本'),review=await add('重启时排在 Review');
  Object.assign(a,{status:'done',linear:{identifier:'OPS-13',state:'closed'}});
  Object.assign(b,{multica:{identifier:'CR-13',status:'backlog'}});
  Object.assign(review,{status:'in_review',lifecycleDone:true,assignee:'developer',pr:{state:'open',local:'local',branch:'fix',checks:'passing'}});
  const seed=new Store(db);const id=randomUUID();seed.docPut('projects',p.id,p);
  // 启动恢复测试不应被运行 CI 的宿主机实时内存波动拦截；生产内存保护由专项测试覆盖。
  seed.docPut('settings','global',{id:'global',memoryPolicy:{maxUsedPercent:100,minAvailableMb:0}});
  seed.insertTask({id,rootId:id,parentId:null,agent:'code-reviewer',source:'api',status:'pending',input:'fixture',result:null,error:null,hops:0,depth:0,priority:1,issueId:null,collaboration:{issueId:review.id,activity:'独立评审'}});
  review.localReview={reason:'等待独立 Review',reviewTask:id,reviewKey:planKey(review),reviewHead:'old-head'};
  for(const i of [a,b,review]) seed.docPut('issues',i.id,i);seed.db.close();
  const socket=createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');const port=(socket.address() as AddressInfo).port;await new Promise<void>(r=>socket.close(()=>r()));
  const hub=spawn(process.execPath,['src/index.ts'],{stdio:'ignore',env:{HOME:dir,SHELL:'/bin/false',PATH:'/usr/bin:/bin',HOST:'127.0.0.1',PORT:String(port),HUB_DB:db,HUB_DATA:dir,HUB_TOKEN:token,HUB_SIMULATE:'0'}});
  const exited=once(hub,'exit');t.after(async()=>{if(hub.exitCode===null)hub.kill();await exited;});
  const base=`http://127.0.0.1:${port}`,headers={Authorization:`Bearer ${token}`,'Content-Type':'application/json'};
  for(let n=0;n<160;n++){if((await fetch(base+'/health').catch(()=>null))?.ok)break;await delay(50);}
  assert.equal((await fetch(base+'/api/state')).status,401);
  const state=async()=>{const r=await fetch(base+'/api/state',{headers});assert.equal(r.status,200);return await r.json();};
  let s=await state();const row=()=>s.issues.find((i:{id:number})=>i.id===review.id);
  for(let n=0;n<20 && !row()?.localReview?.retryAt;n++){await delay(50);s=await state();}
  assert.equal(row().pr.state,'open');assert.ok(row().localReview.retryAt);assert.equal(row().localReview.reviewTask,undefined);
  const r=await fetch(base+'/api/rpc',{method:'POST',headers,body:JSON.stringify({method:'work.scanBacklog',args:[p.id]})});assert.equal(r.status,200);
  const scan=(await r.json()).result;assert.equal(scan.items[0].verdict,'clarify');assert.match(scan.items[0].reason,/OPS-13/);
  s=await state();assert.equal(s.boardProgress.marks[b.id]?.kind,'clarify');assert.equal(s.issues.find((i:{id:number})=>i.id===b.id).status,'backlog');assert.equal(s.boardRuns.length,0);
});
