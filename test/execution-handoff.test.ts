import { test } from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {setupWork} from './helpers.ts';

test('人工执行交接只授权单次接手；等原 CLI 和工作目录退出，不回写状态，不改全局角色',async()=>{
  const f=setupWork({agents:['planner','code-reviewer','project-lead',{name:'developer',runtime:'pi',cliModel:'original'}]});
  const cheap={runtime:'pi',model:'cheap'};
  const p=f.work.saveProject({name:'handover',key:'HO',delivery:{mode:'local',localPath:'/fixture',staged:{execution:cheap,strong:cheap,review:cheap,alternate:cheap}}});
  p.repo={fullName:'test/local'}; f.store.docPut('projects',p.id,p);
  const v=await f.work.create({projectId:p.id,title:'已定的实现',status:'backlog'}),i=f.work.find(v.id);
  Object.assign(i,{status:'in_progress',assignee:'developer',cycle:2}); f.work['enterPhase'](i,'do'); f.work['save'](i);
  const dir=f.workspace.dir(p,f.work.hubKey(i)); mkdirSync(`${dir}/.git`,{recursive:true}); writeFileSync(`${dir}/draft`,'unfinished');
  let alive=true,clean=false;const routes:string[]=[];
  f.runtime.cli={available:()=>true,acquire:async()=>()=>{},writerFence:()=>()=>!alive,run:async(_t,a,ctx)=>{
    routes.push(a.cliModel); await new Promise(r=>ctx.signal.addEventListener('abort',r,{once:true})); await delay(5); clean=true;return {result:'interrupted'};
  }};
  const old=f.runtime.submit('developer','first',{source:'issue',issueId:i.id});
  try {
    for(let n=0;!routes.length && n<100;n++)await delay(5);
    const go=(pid=p.id,id=old.id,m='cheap')=>f.work.handoffExecution(pid,i.id,id,'pi',m);
    for(const args of [['wrong'],[p.id,'stale'],[p.id,old.id,'not-granted']]) await assert.rejects(go(...args));
    for(const patch of [{phase:'test'},{humanBlock:{at:'now',reason:'人确认'}},{boost:{at:'now',reason:'困难',to:'strong'}}]) {
      f.work['save']({...i,...patch} as typeof i);await assert.rejects(go());f.work['save'](i);
    }
    assert.deepEqual(routes,['original']);const started=go();await assert.rejects(go());
    await delay(20);assert.equal(clean,true);assert.deepEqual(routes,['original']);alive=false;
    const {task}=await started;for(let n=0;routes.length<2 && n<50;n++)await delay(5);
    assert.deepEqual(routes,['original','cheap']);assert.equal(f.store.getTask(task)?.route?.steps.at(-1)?.model,'cheap');assert.equal(f.store.getTask(old.id)?.status,'cancelled');
    const cur=f.work.find(i.id);assert.equal(cur.phase,'do');assert.equal(cur.status,'in_progress');assert.equal(cur.cycle,2);assert.deepEqual(cur.phases,i.phases);assert.equal(cur.staged,undefined);
    assert.equal(f.store.getAgent('developer')?.cliModel,'original');assert.equal(readFileSync(`${dir}/draft`,'utf8'),'unfinished');await assert.rejects(go());
  } finally {alive=false;for(const t of f.store.listTasks({status:'running'}))f.runtime.cancel(t.id);}
});
