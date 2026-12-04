import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupWork } from './helpers.ts';
import { downKind } from '../src/transient.ts';

async function fixture() {
  const f=setupWork({agents:['developer','project-lead',{name:'code-reviewer',runtime:'pi',cliModel:'review'}]});
  f.settings.patch({guard:{...f.settings.guard(),reviewer:{agent:'code-reviewer',size:true,paths:[]}}});
  const p=f.work.saveProject({name:'local',key:'RR',delivery:{mode:'local',localPath:'/fixture'}});
  f.work.setLead(p.id,{mode:'on_demand'});
  async function add() {
    const v=await f.work.create({projectId:p.id,title:'核验本地改动',status:'backlog'}),i=f.work.find(v.id);
    Object.assign(i,{status:'in_review',lifecycleDone:true,assignee:'developer',pr:{local:'local',number:0,branch:'fix',state:'open',reviewed:true,checks:'passing',tests:'ok',files:2,additions:3,deletions:0}});
    f.work['save'](i);return i;
  }
  f.workspace.head=async()=>'sha-one';return {...f,add,p};
}
test('本地旧单：会话限流不立即再撞，持久化复核期限，不消耗返工次数',async()=>{
 const f=await fixture(),i=await f.add();let calls=0;f.runtime.cli={run:async()=>{calls++;throw Error('429: session_limit_error: Session concurrency limit reached');}};
 const run=()=>f.work['seniorReview'](f.work.find(i.id),'核验');assert.equal(await run(),'deferred');assert.equal(calls,1);assert.equal(await run(),'deferred');assert.equal(calls,1);
 const item=f.work.find(i.id);assert.ok(item.localReview?.retryAt);assert.equal(item.staged,undefined);assert.equal(item.reworkLog?.length??0,0);assert.equal(f.work['track'](i.id,true)?.w.code,'stage-review');
 assert.equal(downKind('429 session_limit_error Session concurrency limit reached'),'并发超限');
});
test('第二次返工后按提交和需求复核；同一版本不空转，负责人批准不能替代通过结论',async()=>{
 const f=await fixture(),i=await f.add();let sha='new',calls=0,verdict='修正金额精度\n结论：需要修改';f.workspace.head=async()=>sha;
 i.reworkLog=[{kind:'senior',at:'old'},{kind:'senior',at:'old'}];i.mergeApproved={by:'project-lead',at:'old'};f.work['save'](i);
 f.work.startRun=async()=>null;f.runtime.cli={run:async()=>{calls++;return {result:verdict,transcript:[]};}};
 const review=()=>f.work['seniorReview'](f.work.find(i.id),'复核');assert.equal(await review(),'returned');assert.equal(calls,1);
 const returned=f.work.find(i.id);returned.status='in_review';returned.lifecycleDone=true;
 // 第二次同版本复核前，这份反馈已经按新流程尝试过全新会话；不能再次重启。
 if(returned.reviewFeedback) returned.reviewFeedback.freshSession=true;f.work['save'](returned);
 assert.equal(await review(),'skip');assert.equal(calls,1);sha='fixed';verdict='已验证精度\n结论：通过';assert.equal(await review(),'pass');assert.equal(calls,2);
 assert.equal(await review(),'pass');assert.equal(calls,2);sha='changed-again';await assert.rejects(f.work['merge'](f.work.find(i.id),'test'),/独立 Review/);
});
test('历史遗留：只接回有系统证据的限流或返工，不接管人工阻塞和其他护栏',async()=>{
 const f=await fixture(),a=await f.add(),b=await f.add(),c=await f.add();
 for(const i of [a,b,c]) {i.seniorSkipped=true;i.pr!.guard='独立评审没有放行';f.work['save'](i);}
 f.work['addComment'](a.id,'system','system','🔍 资深评审没有给出明确结论（429 避让期），交给你决定');
 f.work.comment(b.id,'🔍 资深评审没有给出明确结论（429）');
 c.humanBlock={at:new Date().toISOString(),reason:'需授权'};f.work['save'](c);
 const before=f.work.find(a.id);assert.equal(f.work['track'](a.id,true)?.w.code,'stage-review');assert.deepEqual(f.work.find(a.id),before);
 assert.equal(f.work['track'](b.id,true)?.w.code,'guard-other');assert.equal(f.work['track'](c.id,true)?.w.code,'human-block');
 const h=f.store.handoffOpen(a.id)!;f.store.handoffPatch(h.id,{due:new Date(0).toISOString()});
 f.work['afterDeliver']=async i=>{assert.ok(i.localReview);assert.equal(i.pr?.guard,null);assert.equal(i.staged,undefined);};
 assert.equal(await f.work.watch(),1);assert.equal(f.work.find(a.id).status,'in_review');assert.equal(f.work.find(c.id).pr?.guard,'独立评审没有放行');
});
test('旧单端到端：从历史交接定点复核，沿用原评审角色，只有新结论可合并指定 SHA',async()=>{
 const f=await fixture(),i=await f.add();f.work.setLead(f.p.id,{mode:'on_demand',mergePolicy:'auto',acceptance:'human'});
 i.pr!.guard='独立评审没有放行';i.seniorSkipped=true;i.mergeApproved={at:'旧裁定',by:'project-lead'};f.work['save'](i);
 f.work['addComment'](i.id,'system','system','🔍 资深评审没有给出明确结论（session_limit_error），交给你决定');
 const decisions:string[]=[];f.runtime.cli={run:async(t,a)=>{decisions.push(t.agent+':'+a.cliModel);return {result:'核验本地差异和测试通过\n结论：通过',transcript:[]};}};
 let merged:string|undefined;f.workspace.mergeLocal=async(_p,_k,_local,_base,_msg,expected)=>{merged=expected;return {commit:'fixture-merge'};};
 const h=f.work['track'](i.id,true)!.h;f.store.handoffPatch(h.id,{due:new Date(0).toISOString()});await f.work.watch();
 assert.deepEqual(decisions,['code-reviewer:review']);assert.equal(merged,'sha-one');assert.equal(f.work.find(i.id).pr?.state,'merged');assert.equal(f.work.find(i.id).staged,undefined);
});
test('评审期间人工阻塞，迟到的通过结论不能覆盖阻塞或合并',async()=>{
 const f=await fixture(),i=await f.add();let entered!:()=>void,release!:()=>void;const start=new Promise<void>(r=>entered=r),wait=new Promise<void>(r=>release=r);
 f.runtime.cli={run:async()=>{entered();await wait;return {result:'结论：通过',transcript:[]};}};
 const review=f.work['seniorReview'](i,'test');await start;const cur=f.work.find(i.id);cur.humanBlock={at:new Date().toISOString(),reason:'核对审批'};f.work['save'](cur);release();assert.equal(await review,'deferred');assert.equal(f.work.find(i.id).localReview?.reviewedSha,undefined);assert.equal(f.work.find(i.id).humanBlock?.reason,'核对审批');
});
test('到期决策：先派最老的两张，不等慢模型；重叠巡检不重复认领',async()=>{
 const f=await fixture(),items=await Promise.all([f.add(),f.add(),f.add()]);
 for(const [k,i] of items.entries()) {i.pr!.guard='超过自动合并上限';f.work['save'](i);const h=f.work['track'](i.id,true)!.h;f.store.handoffPatch(h.id,{due:new Date(Date.now()-(k+1)*60_000).toISOString()});}
 let release!:()=>void;const pending=new Promise<void>(r=>release=r);const calls:number[]=[];
 f.work['leadDecide']=async i=>{calls.push(i.id);await pending;return true;};
 try{await Promise.race([f.work.watch(true,true),new Promise((_,reject)=>setTimeout(()=>reject(Error('巡检被模型阻塞')),250).unref())]);assert.deepEqual(calls,[items[2].id,items[1].id]);await f.work.watch(true,true);assert.equal(calls.length,2);}finally{release();}
});
