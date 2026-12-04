import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setupWork} from './helpers.ts';
import {readPlan,stageRouting,type StagePolicy} from '../src/work/staged-delivery.ts';
import type {Task} from '../src/types.ts';
const cli=(model:string)=>({runtime:'pi',model});
const policy:StagePolicy={strong:cli('strong'),alternate:cli('alternate'),execution:cli('low-cost'),review:cli('independent')};
const plan={decision:'ready',difficulty:'normal',highRisk:false,reason:'已有接口',scope:'补导出',exclude:'不改鉴权',acceptance:'npm test'};
async function fixture(){
 const s=setupWork({simulate:true,agents:['developer','planner','code-reviewer','project-lead'].map(name=>({name,runtime:'pi',cliModel:'ordinary',allowedModels:[cli('generic-fallback')]}))});
 const p=s.work.saveProject({name:'demo',key:'SD',delivery:{mode:'local',localPath:'/fixture',staged:policy}});
 const v=await s.work.create({projectId:p.id,title:'导出',description:'x',status:'backlog'});const i=s.work.find(v.key);Object.assign(i,{status:'todo',assignee:'developer'});s.store.docPut('issues',i.id,i);
 return {...s,p,i,cur:()=>s.work.find(v.key)};
}
const sleep=(n=10)=>new Promise(r=>setTimeout(r,n));
test('规划主任务→持久化计划→普通单执行；不同阶段不并持槽、不扩大全局授权',async()=>{
 const f=await fixture(),seen:string[]=[];let release!:()=>void;const parked=new Promise<void>(r=>release=r);
 f.runtime.cli={run:async(t,a)=>{seen.push(`${t.agent}:${a.cliModel}`);if(t.agent==='developer') {assert.match(t.input,/补导出/);await parked;}return {result:t.agent==='planner'?JSON.stringify(plan):'ok',transcript:[]};}};
 const first=await f.work.startRun(f.i,'test');assert.equal(first!.agent,'planner');assert.equal((await f.runtime.invokeTool(first!.id,'update_issue',{issue:f.i.id,status:'canceled'})).isError,true);await f.runtime.waitFor(first!.id);
 try{for(let n=0;n<60&&seen.length<2;n++)await sleep();assert.deepEqual(seen,['planner:strong','developer:low-cost']);assert.equal(f.cur().staged?.lane,'execute');assert.equal(f.cur().cycle,1);assert.equal(f.cur().phases.find(r=>r.phase==='plan')?.result,'pass');assert.equal(f.work.activeIssues().length,1);assert.equal(f.store.getAgent('developer')?.allowedModels?.length,1);
 const root={agent:'developer',issueId:f.i.id,source:'issue',parentId:null} as Task;const item=f.cur();item.staged!.plan!.highRisk=true;assert.deepEqual(stageRouting(item,root)?.models,[policy.execution]);assert.equal(stageRouting(item,{...root,source:'api',issueId:null}),null);
 }finally{for(const t of f.store.listTasks({status:'running'}))f.runtime.cancel(t.id);release();}
});
test('执行层只认项目执行模型：难度、返工都不改派；规划与独立评审不降级',async()=>{
 const f=await fixture(),i=f.cur();const root={agent:'developer',source:'issue',parentId:null,issueId:i.id} as Task;
 const set=(difficulty:string,highRisk?:boolean,only=true)=>{
   const mode=only?'difficulty':'conservative';const out=readPlan(JSON.stringify({...plan,difficulty,highRisk}),mode);assert.ok(out?.decision==='ready');
   i.staged={policy,executionMode:mode,lane:'execute',plan:out};return stageRouting(i,root)!;
 };
 for(const level of ['simple','normal']) for(const flag of [true,false,undefined]) {
   const r=set(level,flag);assert.deepEqual(r.models,[policy.execution]);assert.match(r.reason,/只按难度/);assert.match(r.reason,/强制使用项目执行模型/);
   // 分阶段的单不再按返工升级模型：执行层固定用项目执行模型，返工要修的是需求理解与规划
   assert.equal(f.work.canBoost(i),false);
 }
 i.boost={reason:'返工',at:'now',to:'strong'};assert.deepEqual(stageRouting(i,root)?.models,[policy.execution]);delete i.boost;
 assert.deepEqual(stageRouting(i,{...root,issueId:null,source:'api',agent:'code-reviewer',collaboration:{issueId:i.id,activity:'独立评审'}})?.models,[policy.review]);
 for(const flag of [true,false,undefined]) assert.deepEqual(set('hard',flag).models,[policy.execution]);
 assert.deepEqual(set('normal',true,false).models,[policy.execution]);
 for(const difficulty of ['unknown',null,undefined]) assert.equal(readPlan(JSON.stringify({...plan,difficulty}),'difficulty'),null);
});
test('复杂工单只有在项目允许且有完整设计交接时下放；执行与复核读到同样的方案',async()=>{
 const f=await fixture(),i=f.cur(),t={agent:'developer',source:'issue',parentId:null,issueId:i.id} as Task;
 const d={prd:'导出 PRD v2 AC4',decision:'统一采用稳定排序和既有分页接口',steps:[{file:'src/export.ts',change:'按 ID 打破平局'}],checks:[{scenario:'两个相同时间戳',expected:'按 ID 升序返回且无重复'}],openDecisions:[]};
 const choose=(design:unknown,mode:'conservative'|'difficulty'|'planned'='planned')=>{
   const p=readPlan(JSON.stringify({...plan,difficulty:'hard',highRisk:true,design}),mode);assert.ok(p?.decision==='ready');i.staged={policy,executionMode:mode,lane:'execute',plan:p};return stageRouting(i,t)!;
 };
 assert.deepEqual(choose(d).models,[policy.execution]);assert.equal(f.work.canBoost(i),false);
 assert.match(f.work['buildInput'](i),/导出 PRD v2 AC4[\s\S]*src\/export.ts[\s\S]*按 ID 升序/);
 for(const bad of [null,undefined,{...d,prd:''},{...d,steps:[]},{...d,steps:[{file:'**/*',change:'all'}]},{...d,checks:[]},{...d,openDecisions:['尚未定接口']}]) {
   assert.equal(readPlan(JSON.stringify({...plan,difficulty:'hard',highRisk:true,design:bad}),'planned'),null,'复杂单缺完整设计交接按规划不合格退回');
 }
 for(const mode of ['difficulty','conservative'] as const) assert.deepEqual(choose(d,mode).models,[policy.execution]);
 choose(d);i.boost={reason:'二次返工',at:'now',to:'strong'};assert.deepEqual(stageRouting(i,t)?.models,[policy.execution]);
});
test('项目切换派单口径不干扰在跑规划；下次执行按难度，后台项目旧快照不会冲掉新偏好',async()=>{
 const f=await fixture();let finishPlan!:()=>void,finishDev!:()=>void;
 const planner=new Promise<void>(r=>finishPlan=r),developer=new Promise<void>(r=>finishDev=r);
 const seen:string[]=[];
 f.runtime.cli={run:async(t,a)=>{seen.push(`${t.agent}:${a.cliModel}`);await(t.agent==='planner'?planner:developer);return {result:t.agent==='planner'?JSON.stringify({...plan,highRisk:true}):'ok',transcript:[]};}};
 const first=await f.work.startRun(f.i,'test');
 try {
   for(let n=0;n<80&&!seen.length;n++)await sleep();assert.deepEqual(seen,['planner:strong']);
   const stale=f.work.proj(f.p.id)!; f.work.saveProject({name:f.p.name,key:f.p.key,delivery:{executionMode:'difficulty'}},f.p.id);f.work['saveProj'](stale);
   assert.equal(f.work.proj(f.p.id)?.delivery?.executionMode,'difficulty');assert.equal(f.cur().staged?.executionMode,'conservative');
   finishPlan();await f.runtime.waitFor(first!.id);for(let n=0;n<80&&seen.length<2;n++)await sleep();
   assert.deepEqual(seen,['planner:strong','developer:low-cost']);assert.equal(f.cur().staged?.plan?.highRisk,true);assert.equal(f.cur().staged?.executionMode,'difficulty');
 } finally {for(const t of f.store.listTasks({status:'running'}))f.runtime.cancel(t.id);finishPlan();finishDev();}
});
test('澄清留在规划，不派执行；运行过的单不切换流程',async()=>{
 const f=await fixture();f.runtime.cli={run:async()=>({result:JSON.stringify({decision:'clarify',question:'缺少导出字段清单'}),transcript:[]})};
 const first=await f.work.startRun(f.i,'test');await f.runtime.waitFor(first!.id);await sleep();assert.match(f.cur().humanBlock!.reason,/字段/);assert.equal(f.cur().staged?.lane,'plan');assert.equal(f.store.listTasks({}).length,1);
 const old=f.cur();delete old.staged;old.humanBlock=null;old.cycle=2;f.store.docPut('issues',old.id,old);const t=await f.work.startRun(old,'retry');assert.equal(t!.agent,'developer');assert.equal(f.cur().staged,undefined);f.runtime.cancel(t!.id);
 assert.equal(readPlan(JSON.stringify({...plan,highRisk:undefined})),null);
});
test('规划过程中改需求不会交给开发，未判为普通也不默认派给低成本模型',async()=>{
 const f=await fixture();let release!:()=>void;const wait=new Promise<void>(r=>release=r);
 f.runtime.cli={run:async()=>{await wait;return {result:JSON.stringify(plan),transcript:[]};}};
 const t=await f.work.startRun(f.i,'test');await f.work.update(f.i.id,{description:'现在需要迁移账本数据'});release();await f.runtime.waitFor(t!.id);await sleep();assert.equal(f.cur().staged?.plan,undefined);assert.equal(f.store.listTasks({}).filter(t=>t.agent==='developer').length,0);assert.match(f.cur().staged!.reason!,/输入已变化/);
});
test('独立评审仅借用项目显式许可的备用模型，主模型忙时一次评审即可完成',async()=>{
 const f=await fixture(),i=f.cur();i.status='in_review';i.lifecycleDone=true;i.staged={policy,lane:'execute',plan:readPlan(JSON.stringify(plan)) as never};i.pr={number:0,local:'local',branch:'x',state:'open',checks:'passing',tests:'ok',additions:1,deletions:0,files:1};f.store.docPut('issues',i.id,i);
 f.work.saveProject({name:f.p.name,key:f.p.key,delivery:{reviewAlternate:cli('second-reviewer')}},f.p.id);
 f.workspace.head=async()=>'tested-commit';const seen:string[]=[];
 f.runtime.cli={busy:(_rt,m)=>m==='independent',run:async(t,a)=>{seen.push(`${t.agent}:${a.cliModel}`);assert.equal(t.issueId,null);assert.equal(t.parentId,null);return {result:'看过本地差异与测试\n结论：通过',transcript:[]};}};
 assert.equal(await f.work['seniorReview'](i,'test'),'pass');assert.deepEqual(seen,['code-reviewer:second-reviewer']);
 const x=f.cur();assert.equal(x.staged?.reviewedSha,'tested-commit');const review=f.store.getTask(x.staged!.reviewTask!)!;assert.match(review.route!.steps.at(-1)!.reason,/空闲/);
 assert.deepEqual(stageRouting(x,{...review,id:'unrelated'})?.models,[policy.review]);assert.equal(stageRouting(x,{...review,agent:'project-lead'}),null);
});
test('复用独立评审；无明确意见留待 Review，重试不求负责人决定；只认可同一提交',async()=>{
 const f=await fixture();const i=f.cur();i.staged={policy,lane:'execute',plan:readPlan(JSON.stringify(plan)) as never};i.status='in_review';i.lifecycleDone=true;i.pr={number:0,local:'local',branch:'x',state:'open',checks:'passing',tests:'ok',additions:1,deletions:0,files:1};f.store.docPut('issues',i.id,i);
 let sha='abc',reply='不知道',calls=0;f.workspace.head=async()=>sha;
 f.runtime.cli={run:async(_t,a)=>{calls++;assert.equal(a.cliModel,policy.review.model);return {result:reply,transcript:[]};}};
 const review=()=>f.work['seniorReview'](f.cur(),'test');assert.equal(await review(),'deferred');assert.equal(f.cur().seniorSkipped,false);assert.equal(f.cur().staged?.lane,'review');assert.equal(f.work['track'](i.id,true)?.w.code,'stage-review');assert.equal(await review(),'deferred');assert.equal(calls,1);
 const x=f.cur();delete x.staged!.retryAt;f.store.docPut('issues',x.id,x);reply='checked diff\n结论：通过';assert.equal(await review(),'pass');assert.equal(f.cur().staged?.reviewedSha,'abc');assert.equal(await review(),'pass');assert.equal(calls,2);sha='new';await assert.rejects(f.work['merge'](f.cur(),'test'),/没有通过/);
});
test('规划连续不合格：不下放执行，三次后停下要人补需求',async()=>{
 const f=await fixture();
 f.work.saveProject({name:f.p.name,key:f.p.key,delivery:{executionMode:'planned'}},f.p.id);
 const bad=JSON.stringify({...plan,difficulty:'hard',highRisk:true});
 f.runtime.cli={run:async()=>({result:bad,transcript:[]})};
 for(let n=1;n<=3;n++){
   const t=await f.work.startRun(f.cur(),'plan');assert.equal(t!.agent,'planner');
   await f.runtime.waitFor(t!.id);
   const x=f.cur();
   assert.equal(x.staged?.lane,'plan');
   assert.equal(f.store.listTasks({}).filter(t=>t.agent==='developer').length,0);
   if(n<3){assert.match(x.staged!.reason!,/规划没有有效结论/);assert.equal(x.humanBlock,undefined);assert.equal(x.staged?.planTries,n);}
   else {assert.match(x.humanBlock!.reason,/规划连续 3 次/);assert.equal(x.staged?.planTries,3);}
 }
});
