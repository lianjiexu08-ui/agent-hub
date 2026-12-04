import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setupWork} from './helpers.ts';
import {Automation} from '../src/automation.ts';

async function fixture(cap=2) {
  const ctx=setupWork({agents:['developer','project-lead']});
  const p=ctx.work.saveProject({name:'补单',key:'FS',flowScan:{backlogMax:cap,todoMax:cap}});
  ctx.work.setLead(p.id,{mode:'on_demand'});
  const add=(title:string,status='backlog')=>ctx.work.create({projectId:p.id,title,description:'实现 API 校验并补测试',status});
  const judged:number[][]=[];let start=false;
  ctx.runtime.callAgent=async(_name,prompt)=>{
    const cards=JSON.parse(prompt.split('\n').at(-1)!) as {id:number}[];judged.push(cards.map(x=>x.id));
    return {status:'completed',result:JSON.stringify(cards.map(x=>({id:x.id,verdict:start?'start':'clarify',reason:'测试判断',role:'developer'}))),error:null,timedOut:false,taskId:'scan'};
  };
  return {...ctx,p,add,judged,allow:()=>{start=true;}};
}
test('每轮最多检查 N 张：不以推进成功数计数；后续检查未判的单，不因自己的评论反复花钱',async()=>{
  const {work,p,add,judged}=await fixture();const i=await add('A');await add('B');await add('C');
  await work.flowScanTick(p.id);assert.deepEqual(judged.map(a=>a.length),[2]);
  await work.flowScanTick(p.id);assert.deepEqual(judged.map(a=>a.length),[2,1]);
  await work.flowScanTick(p.id);assert.equal(judged.length,2);
  work.comment(i.id,'已补充真正的验收条件');await work.flowScanTick(p.id);assert.deepEqual(judged[2],[i.id]);
});
test('补货只进待办不越级开工；待办齐备不调用模型，达到目标或逐轮检查上限立即停',async()=>{
  const {work,p,add,judged,allow}=await fixture(8);allow();work.saveProject({name:p.name,key:p.key,flowScan:{readyLow:2,readyTarget:3,runLow:1,runTarget:2,todoMax:1}},p.id);
  for(let j=0;j<7;j++)await add(`API ${j}`);
  await work.flowScanTick(p.id);assert.equal(judged.flat().length,3);assert.equal(work.list(p.id).filter(i=>i.status==='todo').length,3);
  const started:number[]=[];work.startRun=async(i)=>{started.push(i.id);return null;};
  await work.flowScanTick(p.id);assert.equal(started.length,1);assert.equal(judged.length,1);
});
test('扫描中不重复启动；返回前重新核对内容；超时计入上限且不在下一轮热重试',async()=>{
 const {work,p,add,runtime}=await fixture(1);const i=await add('旧条件');
 let finish!:()=>void;const wait=new Promise<void>(r=>{finish=r;});let calls=0;
 runtime.callAgent=async()=>{calls++;await wait;return {taskId:'fake',timedOut:false,status:'completed',result:JSON.stringify([{id:i.id,role:'developer',verdict:'start',reason:'旧输入可做'}]),error:null};};
 const run=work.flowScanTick(p.id);await new Promise(r=>setImmediate(r));await work.flowScanTick(p.id);assert.equal(calls,1);
 await work.update(i.id,{description:'已经换了需求'});finish();await run;assert.equal(work.find(i.id).status,'backlog');
 runtime.callAgent=async()=>{calls++;return {taskId:'fake',timedOut:false,status:'failed',result:null,error:'timeout'};};
 assert.equal((await work.flowScanTick(p.id)).errors,1);assert.equal((await work.flowScanTick(p.id)).backlog,0);assert.equal(calls,2);
});
test('排队超时的批次持久化一分钟期限；重启恢复定点重试，不等待五分钟、不扫描其他单',async(t)=>{
 const {work,store,p,add,runtime}=await fixture(1);const first=await add('先检查','todo');await add('不应在重试中扫描','backlog');
 const realInterval=globalThis.setInterval;
 t.mock.method(globalThis,'setInterval',((fn:()=>void,ms:number)=>realInterval(fn,ms).unref()) as typeof setInterval);
 let calls=0; const batches:number[][]=[];
 runtime.callAgent=async(_agent,prompt)=>{
   const cards=JSON.parse(prompt.split('\n').at(-1)!) as {id:number}[];batches.push(cards.map(c=>c.id));calls++;
   return calls===1 ? {taskId:'not-started',status:'pending',result:null,error:null,timedOut:true} : {taskId:'finished',status:'completed',result:JSON.stringify(cards.map(c=>({id:c.id,verdict:'clarify',reason:'需要需求依据'}))),error:null,timedOut:false};
 };
 const start=Date.now();const r=await work.flowScanTick(p.id);assert.equal(r.queueRetry,1);assert.equal(r.errors,0);assert.equal(calls,1);
 const due=store.flowScanQueueRetries();assert.equal(due.length,1);assert.equal(due[0].id,first.id);assert.ok(due[0].at>=start+60000 && due[0].at<=Date.now()+60000);
 // 用即将到期的持久化记录模拟重启，无需在测试中等待真实一分钟。
 const mark=store.docGet('flow_scan_marks',first.id);store.docPut('flow_scan_marks',first.id,{...mark,retryAt:Date.now()+60});
 new Automation(store,runtime,work,{} as never,{} as never,{sentinelMs:1e8,leadMs:1e8});
 for(let n=0;n<100&&calls<2;n++) await new Promise(res=>setTimeout(res,10));
 assert.deepEqual(batches,[[first.id],[first.id]]);assert.deepEqual(store.flowScanQueueRetries(),[]);
 assert.match(store.docGet('jobs','j_flow_scan').history[0].result,/排队重试/);
});
test('已开始判断的超时、无效回复不会触发一分钟重试',async()=>{
 const {work,runtime,store,p,add}=await fixture(1);await add('内容校验');
 runtime.callAgent=async()=>({taskId:'already-started',status:'running',result:null,error:null,timedOut:true});
 const r=await work.flowScanTick(p.id);assert.equal(r.errors,1);assert.equal(r.queueRetry,0);assert.deepEqual(store.flowScanQueueRetries(),[]);
});
test('自动判断依赖后不重问；只有被引用的上游满足才唤醒',async()=>{
 const {work,p,add,runtime}=await fixture(1);const i=await add('等上游');const dep=await add('前置条件');
 let calls=0;runtime.callAgent=async(_agent,prompt)=>{const cards=JSON.parse(prompt.split('\n').at(-1)!);calls++;return {taskId:'judge',timedOut:false,status:'completed',error:null,result:JSON.stringify(cards.map((c:{id:number})=>({id:c.id,verdict:c.id===i.id?'wait':'clarify',reason:'等验证',waitFor:c.id===i.id?[dep.id]:[]})))};};
 await work.flowScanTick(p.id);await work.flowScanTick(p.id);await work.flowScanTick(p.id);assert.equal(calls,2);
 await work.update(dep.id,{status:'done'});await work.flowScanTick(p.id);assert.equal(calls,3);
});
test('进行中在启动线及以上不开待办：同单 pending/running 去重，计入平台剩余容量',async()=>{
 const {work,store,p,add,judged}=await fixture(5);
 work.saveProject({name:p.name,key:p.key,flowScan:{runLow:1,runTarget:2}},p.id);
 const t=await add('待指派','todo');const active=await add('另一张占位','in_progress');
 store.activeIssueIds=()=>new Set([active.id]);await work.flowScanTick(p.id);assert.equal(judged.length,0);assert.equal(work.find(t.id).assignee,null);
 store.activeIssueIds=()=>new Set();work.memoryLow=()=>true;await work.flowScanTick(p.id);assert.equal(judged.length,0);
 work.memoryLow=()=>false;await work.flowScanTick(p.id);assert.deepEqual(judged,[[t.id]]);
});
test('两栏合计每轮最多十张；矛盾结论、非法等待条件和无效角色不能指派',async()=>{
 const {work,runtime,p,add}=await fixture(8);
 for(let n=0;n<8;n++) {await add(`实施 ${n}`,'todo');await add(`规划 ${n}`);}
 runtime.callAgent=async(_agent,prompt)=>{const cards=JSON.parse(prompt.split('\n').at(-1)!) as {id:number}[];
   const output=cards.flatMap((c,n)=>n%3===0 ? [{id:c.id,verdict:'start',reason:'可做',role:'developer'},{id:c.id,verdict:'wait',reason:'有依赖',role:'developer'}] : n%3===1 ? [{id:c.id,verdict:'start',reason:'可做',role:'developer',waitFor:{}}] : [{id:c.id,verdict:'start',reason:'可做',role:'unknown'}]);
   return {taskId:'scan',timedOut:false,status:'completed',error:null,result:JSON.stringify(output)};};
 const r=await work.flowScanTick(p.id);assert.equal(r.todo,8);assert.equal(r.backlog,2);assert.equal(r.started+r.moved,0);
 assert.ok(work.list(p.id).every(i=>!i.assignee));
});
test('Multica 本地指派与补单不因稍后同步而写回；远端 blocked 不猜映射',async()=>{
 const {work,p,allow}=await fixture(8);allow();
 const uuid=(n:number)=>`00000000-0000-4000-b000-${String(n).padStart(12,'0')}`;
 const binding={workspace:uuid(1),project:uuid(2),writeBack:true};
 work.saveProject({name:p.name,key:p.key,sync:{source:'multica'},multica:binding},p.id);
 let status='backlog';work.multicaClient.list=async()=>[{id:uuid(3),identifier:'MU-3',title:'接口',project_id:binding.project,status}];
 let writes=0;work.multicaClient.setStatus=async()=>{writes++;};await work.syncMultica(p.id);
 const [i]=work.list(p.id);status='blocked';await work.syncMultica(p.id);assert.equal((await work.flowScanTick(p.id)).backlog,0);
 status='backlog';await work.syncMultica(p.id);assert.equal((await work.flowScanTick(p.id)).moved,1);
 await work.syncMultica(p.id);assert.equal(writes,0);assert.equal(work.find(i.id).assignee,'developer');assert.equal(work.find(i.id).status,'todo');
});
test('人工确认仅取消当前项目点选的有效待办建议，保留原单历史且重复提交不再生效',async()=>{
 const {work,store,runtime,p,add}=await fixture(8);
 const a=await add('重复的镜像','todo'),b=await add('新证据','todo'),hidden=await add('筛选外','todo'),dep=await add('仍被依赖','todo');
 const orig=work.find(a.id);orig.multica={id:'m',workspace:'w',project:'p',identifier:'CR-5',status:'todo'};store.docPut('issues',a.id,orig);
 runtime.callAgent=async(_agent,prompt)=>({taskId:'s',status:'completed',result:JSON.stringify(JSON.parse(prompt.split('\n').at(-1)!).map((i:{id:number})=>({id:i.id,verdict:'cancel',reason:'已有原单'}))),error:null,timedOut:false});
 await work.flowScanTick(p.id);const marks=work.boardProgress().marks;
 const item=(id:number)=>({id,token:marks[id].cancelToken!});const requested=[a,b,dep].map(i=>item(i.id));assert.ok(requested.every(r=>r.token));
 work.comment(b.id,'有新的验收范围');await work.create({projectId:p.id,status:'backlog',title:'有下游依赖',dependsOn:[dep.id]});
 const wrong=work.saveProject({name:'隔离',key:'ISO'});assert.deepEqual(work.cancelSuggestedTodos(wrong.id,[item(a.id)]).canceled,[]);
 const result=work.cancelSuggestedTodos(p.id,requested);assert.deepEqual(result.canceled,[a.id]);assert.deepEqual(result.skipped.map(x=>x.id),[b.id,dep.id]);
 assert.equal(work.find(a.id).status,'canceled');assert.equal(work.find(a.id).multica?.scanLocalStatus,'canceled');assert.equal(work.find(a.id).multica?.status,'todo');assert.equal(work.find(hidden.id).status,'todo');
 const notes=()=>work.detail(a.id).activity.filter(n=>n.body.includes('确认扫描建议'));assert.equal(notes().length,1);assert.equal(work.cancelSuggestedTodos(p.id,[item(a.id)]).canceled.length,0);assert.equal(notes().length,1);
 assert.throws(()=>work.cancelSuggestedTodos(p.id,[]));assert.deepEqual(work.cancelSuggestedTodos(p.id,[{id:hidden.id,token:'0'.repeat(64)}]).canceled,[]);
});
test('待规划批量取消只处理本项目本栏仍可取消的选中卡，跨栏、过期、已接手及被依赖的均跳过',async()=>{
 const {work,runtime,p,store,add}=await fixture(8);
 const [a,changed,assigned,dep,hidden]=await Promise.all(['重复副本','已补证据','被接手','下游引用','筛选外'].map(title=>add(title)));
 const todo=await add('待办副本','todo');const mirror=work.find(a.id);mirror.multica={id:'m',workspace:'w',project:'p',identifier:'CR-7',status:'backlog'};store.docPut('issues',a.id,mirror);
 runtime.callAgent=async(_agent,q)=>({taskId:'scan',status:'completed',error:null,timedOut:false,result:JSON.stringify(JSON.parse(q.split('\n').at(-1)!).map(({id}:{id:number})=>({id,verdict:'cancel',reason:'已核对重复原单'})))});
 await work.flowScanTick(p.id);const data=work.boardProgress();assert.equal(data.supportsCancelBacklog,true);
 const entry=(i:{id:number})=>({id:i.id,token:data.marks[i.id].cancelToken!});const input=[a,changed,assigned,dep,todo].map(entry);assert.ok(input.every(x=>x.token));
 assert.deepEqual(work.cancelSuggestedTodos(p.id,[entry(a)]).canceled,[]);
 work.comment(changed.id,'新范围');store.docPut('issues',assigned.id,{...work.find(assigned.id),assignee:'developer'});
 await work.create({projectId:p.id,status:'backlog',title:'下游',dependsOn:[dep.id]});
 const other=work.saveProject({name:'其他项目',key:'OTH'});assert.deepEqual(work.cancelSuggestedBacklog(other.id,[entry(a)]).canceled,[]);
 const r=work.cancelSuggestedBacklog(p.id,input);assert.deepEqual(r.canceled,[a.id]);assert.deepEqual(r.skipped.map(x=>x.id),[changed.id,assigned.id,dep.id,todo.id]);
 assert.equal(work.find(hidden.id).status,'backlog');assert.equal(work.find(todo.id).status,'todo');assert.equal(work.find(a.id).multica?.status,'backlog');assert.equal(work.find(a.id).multica?.scanLocalStatus,'canceled');assert.equal(work.cancelSuggestedBacklog(p.id,[entry(a)]).canceled.length,0);
 assert.equal(work.detail(a.id).activity.filter(c=>c.body.includes('人工确认扫描建议：仅取消这张 Hub 待规划')).length,1);
});
test('仅在 Hub 取消：双向 Multica 后续同步不回写；在途协作和外部原单不可用批量按钮取消',async()=>{
 const {work,p,store,runtime}=await fixture(8);const uuid=(v:number)=>`00000000-0000-4000-b000-${String(v).padStart(12,'0')}`;
 const binding={workspace:uuid(1),project:uuid(2),writeBack:true};work.saveProject({name:p.name,key:p.key,sync:{source:'multica'},multica:binding},p.id);
 work.multicaClient.list=async()=>[3,4,5].map(n=>({id:uuid(n),identifier:`MC-${n}`,project_id:binding.project,title:`同源副本 ${n}`,status:'todo'}));let writes=0;work.multicaClient.setStatus=async()=>{writes++;};await work.syncMultica(p.id);
 runtime.callAgent=async(_a,prompt)=>({taskId:'fake',status:'completed',timedOut:false,error:null,result:JSON.stringify(JSON.parse(prompt.split('\n').at(-1)!).map((i:{id:number})=>({id:i.id,verdict:'cancel',reason:'重复'})))});
 await work.flowScanTick(p.id);const [a,b,d]=work.list(p.id),marks=work.boardProgress().marks;
 store.docPut('issues',d.id,{...work.find(d.id),github:{number:77,state:'open',syncedAt:null}});
 store.activeBoardTasks=()=>[{id:'test',agent:'tester',status:'pending',runtime:null,model:null,parentId:null,rootId:'test',issueId:b.id,activity:'跟进',boardScope:null,rootSource:'api'}];
 const r=work.cancelSuggestedTodos(p.id,[a,b,d].map(i=>({id:i.id,token:marks[i.id].cancelToken!})));assert.deepEqual(r.canceled,[a.id]);assert.equal(r.skipped.length,2);
 await work.syncMultica(p.id);assert.equal(writes,0);assert.equal(work.find(a.id).status,'canceled');assert.equal(work.find(b.id).status,'todo');assert.equal(work.find(d.id).status,'todo');
});
test('待办单轮上限独立计算，待办无变化不重判；暂停与人工阻塞不派发',async()=>{
 const {work,settings,store,p,add,judged}=await fixture(2);for(let j=0;j<4;j++)await add(`API ${j}`,'todo');
 const b=await add('需人工介入');store.docPut('issues',b.id,{...work.find(b.id),humanBlock:{at:'now',reason:'需授权'}});
 settings.patch({paused:true});await work.flowScanTick(p.id);assert.equal(judged.length,0);
 settings.patch({paused:false});await work.flowScanTick(p.id);await work.flowScanTick(p.id);await work.flowScanTick(p.id);assert.deepEqual(judged.map(a=>a.length),[2,2]);
 assert.throws(()=>work.saveProject({name:p.name,key:p.key,flowScan:{todoMax:0}},p.id));
 assert.throws(()=>work.saveProject({name:p.name,key:p.key,flowScan:{runTarget:3,runLow:4}},p.id));
});
