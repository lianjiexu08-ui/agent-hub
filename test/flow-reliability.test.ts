import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {setupWork} from './helpers.ts';
import {planKey} from '../src/work/staged-delivery.ts';

async function fixture(){
  const f=setupWork({agents:['developer','project-lead',{name:'code-reviewer',runtime:'pi',cliModel:'fixture'}]});
  f.settings.patch({guard:{...f.settings.guard(),reviewer:{agent:'code-reviewer',size:true,paths:[]}}});
  const p=f.work.saveProject({name:'流程',key:'FR',delivery:{mode:'local',localPath:'/fixture'}});f.work.setLead(p.id,{mode:'on_demand',mergePolicy:'auto',acceptance:'human'});
  const add=async(title:string)=>f.work.find((await f.work.create({projectId:p.id,title,status:'backlog'})).id);
  return {...f,p,add};
}
test('手动扫描复用有效的建议取消；来源原单已合并的副本只核验证据，不进入开发',async()=>{
  const f=await fixture(),marked=await f.add('重复候选'),original=await f.add('原单'),copy=await f.add('[OPS-22] 导入的同一需求'),normal=await f.add('独立的新需求');
  f.work['stamp'](marked,[],undefined,undefined,'cancel');
  Object.assign(original,{status:'done',linear:{identifier:'OPS-22',state:'closed'}});f.work['save'](original);
  Object.assign(copy,{multica:{id:'copy',identifier:'CR-22',status:'backlog'}});f.work['save'](copy);
  f.settings.patch({paused:true});
  const responses=[marked,copy,normal].map(i=>({key:f.work.hubKey(i),verdict:'start',reason:'范围明确',waitFor:[]}));
  f.runtime.callAgent=async()=>({taskId:'scan',status:'completed',result:JSON.stringify(responses),error:null,timedOut:false});
  const scan=f.work.scanBacklog(f.p.id);while(scan.running)await delay(5);
  assert.equal(f.work.find(marked.id).status,'backlog');assert.equal(scan.items.find(s=>s.key===f.work.key(marked))?.verdict,'cancel');
  assert.equal(f.work.find(copy.id).assignee,null);assert.match(scan.items.find(s=>s.key===f.work.key(copy))!.reason,/OPS-22/);
  assert.equal(f.work.find(normal.id).status,'todo');assert.equal(f.work.find(original.id).status,'done');
});
test('手动和水位扫描共用核验门；原单重新打开后可以依据新证据重新分诊',async()=>{
  const f=await fixture(),a=await f.add('原单'),b=await f.add('[OPS-13] 副本');
  Object.assign(a,{status:'canceled',linear:{identifier:'OPS-13'}});f.work['save'](a);
  Object.assign(b,{multica:{identifier:'CR-71',status:'backlog'}});f.work['save'](b);
  let calls=0;f.runtime.callAgent=async()=>{calls++;return {taskId:'s',status:'completed',result:JSON.stringify([{id:b.id,verdict:'start',role:'developer',reason:'有独立验收范围'}]),error:null,timedOut:false};};
  await f.work.flowScanTick(f.p.id);assert.equal(calls,0);assert.equal(f.work.boardProgress().marks[b.id]?.kind,'clarify');
  const same=f.work.scanBacklog(f.p.id);while(same.running)await delay(5);assert.equal(calls,0);assert.match(same.items.find(v=>v.key===f.work.key(b))!.reason,/OPS-13/);
  a.status='in_progress';f.work['save'](a);await f.work.flowScanTick(f.p.id);assert.equal(calls,1);assert.equal(f.work.find(b.id).status,'todo');assert.equal(f.store.listTasks({issueId:b.id}).length,0);
});
test('原单在手动扫描的模型回复途中完成，旧 start 不能转待办',async()=>{
  const f=await fixture(),a=await f.add('原单'),b=await f.add('[OPS-14] 原单补充');
  Object.assign(a,{status:'in_progress',linear:{identifier:'OPS-14'}});f.work['save'](a);Object.assign(b,{multica:{identifier:'CR-72',status:'backlog'}});f.work['save'](b);
  let release!:()=>void;const gate=new Promise<void>(r=>release=r);f.runtime.callAgent=async()=>{await gate;return {taskId:'s',status:'completed',result:JSON.stringify([{key:f.work.key(b),verdict:'start',reason:'可以做'}]),error:null,timedOut:false};};
  const scan=f.work.scanBacklog(f.p.id);a.status='done';f.work['save'](a);release();while(scan.running)await delay(5);
  assert.equal(f.work.find(b.id).status,'backlog');assert.equal(scan.items.find(v=>v.key===f.work.key(b))?.verdict,'clarify');
});
test('旧流程：评审返工与哨兵同时开工，只准备、提交一个主任务，不多算一轮',async()=>{
  const f=await fixture(),i=await f.add('同步期间重复启动');Object.assign(i,{status:'todo',assignee:'developer',cycle:1,resumeFrom:'do'});f.work['save'](i);
  let release!:()=>void;const sync=new Promise<void>(r=>release=r);f.work['syncStatusRemote']=async()=>{await sync;return [];};
  const first=f.work.startRun(f.work.find(i.id),'资深评审'),second=f.work.startRun(f.work.find(i.id),'哨兵');release();
  try{const tasks=await Promise.all([first,second]);assert.equal(tasks.filter(Boolean).length,1);assert.equal(f.store.listTasks({issueId:i.id}).length,1);assert.equal(f.work.find(i.id).cycle,1);}
  finally{for(const t of f.store.listTasks({issueId:i.id}))f.runtime.cancel(t.id);}
});
test('经验归纳超时且从未开跑：撤销自己的排队任务，不留下无人消费的调用',async()=>{
  const f=await fixture(),i=await f.add('归纳');let id='';const wait=f.runtime.waitFor.bind(f.runtime);
  f.runtime.waitFor=async(taskId,ms)=>{if(ms===360000){id=taskId;return f.store.getTask(id)!;}return wait(taskId,ms);};
  // 归纳改成按小时批处理：事件先排队，flushLearning 时才起这一条协作运行
  f.work.learn(i,'检查','无回归用例');assert.equal(f.store.activeCollaborations().length,0,'排队期间不占协作名额');
  await f.work.flushLearning();try{assert.equal(f.store.getTask(id)?.status,'cancelled');}finally{f.runtime.cancel(id);}
});
test('队列原因从当前槽位投影：不等下次巡检、不延长交接期限',async()=>{
  const f=await fixture(),i=await f.add('计划');Object.assign(i,{assignee:'developer',status:'in_progress',phase:'do'});f.work['save'](i);
  const t=f.runtime.submit('developer','开发',{source:'issue',issueId:i.id});const {h}=f.work['track'](i.id,true)!;
  try{
    f.store.updateTask(t.id,{status:'running'});f.runtime['slotHandles'].set(t.id,{held:()=>true,release(){},reacquire:async()=>{}});
    const v=f.work.view(f.work.find(i.id));assert.doesNotMatch(v.wait!.reason,/排队/);assert.equal(v.wait!.due,h.due);
    f.runtime['slotHandles'].delete(t.id);f.runtime.resourceWait.set(t.id,'底座 pi');const q=f.work.view(i);assert.match(q.wait!.reason,/底座 pi/);assert.equal(q.live?.tone,'wait');
  }finally{f.runtime.cancel(t.id);}
});
async function pinnedFixture(status:'failed'|'completed',result:string|null){
  const f=await fixture(),i=await f.add('评审接管');f.workspace.head=async()=>'head';
  Object.assign(i,{assignee:'developer',status:'in_review',lifecycleDone:true,pr:{state:'open',branch:'fix',local:'local',checks:'passing',reviewed:false}});
  const t=f.runtime.submit('code-reviewer','评审',{source:'api',collaboration:{issueId:i.id,activity:'独立评审'}});f.store.updateTask(t.id,{status,result,error:status==='failed'?'interrupted by service restart':null});
  i.localReview={reason:'等待独立 Review',reviewTask:t.id,reviewKey:planKey(i),reviewHead:'head'};f.work['save'](i);f.work['track'](i.id,true);
  f.work.startRun=async()=>null;f.work.learn=()=>{};return {...f,i,t};
}
test('巡检不用新评审名额或到期时间即可消费重启前的退回；只交回一次',async()=>{
  const f=await pinnedFixture('completed','必须修正四舍五入。\n结论：需要修改');
  for(let k=0;k<2;k++) {const other=await f.add(`在途评审 ${k}`);const id=`active-review-${k}`;
    f.store.insertTask({...f.t,id,rootId:id,status:'pending',collaboration:{issueId:other.id,activity:'独立评审'}});
  }
  assert.match(f.work.view(f.work.find(f.i.id)).wait!.reason,/已结束.*结论/);
  await Promise.all([f.work.watch(),f.work.watch()]);await f.work.watch();
  assert.equal(f.work.find(f.i.id).status,'todo');assert.equal(f.work.find(f.i.id).reworkLog?.length,1);assert.equal(f.work.find(f.i.id).localReview?.reviewTask,undefined);
  assert.equal(f.store.listTasks({}).filter(t=>t.agent==='code-reviewer').length,3);assert.equal(f.store.activeCollaborations().length,2);
});
test('启动恢复复用已完成的独立通过结论；不绕过原有合并门禁或多派 reviewer',async()=>{
  const f=await pinnedFixture('completed','已核验。\n结论：通过');let merges=0;
  f.workspace.mergeLocal=async(_p,_k,_path,_base,_message,expected)=>{assert.equal(expected,'head');merges++;return {commit:'local-merge'};};
  f.work.resumeAfterRestart();for(let n=0;n<100 && f.work.find(f.i.id).pr?.state!=='merged';n++) await delay(5);
  assert.equal(merges,1);assert.equal(f.work.find(f.i.id).pr?.state,'merged');assert.equal(f.store.listTasks({}).filter(t=>t.agent==='code-reviewer').length,1);
});
test('暂停、人工阻塞、CI 红灯、过期需求或错误评审身份均不能消费为通过',async()=>{
  for(const mode of ['paused','blocked','ci','input','identity']){
    const f=await pinnedFixture('completed','结论：通过');let merges=0;f.workspace.mergeLocal=async()=>{merges++;return {commit:'not-allowed'};};
    const i=f.work.find(f.i.id);if(mode==='paused')f.settings.patch({paused:true});if(mode==='blocked')i.humanBlock={at:'now',reason:'需要人'};
    if(mode==='ci')i.pr!.checks='failing';if(mode==='input')i.description+=' changed';if(mode==='identity'){
      const t=f.runtime.submit('project-lead','decide',{source:'api',collaboration:{issueId:i.id,activity:'负责人决策'}});f.store.updateTask(t.id,{status:'completed',result:'结论：通过'});i.localReview!.reviewTask=t.id;
    }
    f.work['save'](i);await f.work.watch();assert.equal(merges,0,mode);assert.equal(f.work.find(i.id).localReview?.reviewedSha,undefined,mode);
    assert.equal(f.store.listTasks({}).filter(t=>t.agent==='code-reviewer').length,1,mode);
  }
});
test('重启中断、SHA 变化：摘下过期评审任务，退避等待新评审，不计返工或放行',async()=>{
  for(const st of ['failed','completed'] as const){const f=await pinnedFixture(st,'结论：通过');if(st==='completed')f.workspace.head=async()=>'changed';
    await f.work.watch();const i=f.work.find(f.i.id);assert.ok(i.localReview?.retryAt);assert.equal(i.localReview?.reviewTask,undefined);assert.equal(i.localReview?.reviewedSha,undefined);assert.equal(i.reworkLog?.length??0,0);assert.equal(i.pr?.state,'open');assert.equal(f.store.listTasks({}).length,1);
  }
});
