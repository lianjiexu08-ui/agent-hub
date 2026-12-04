import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setupWork} from './helpers.ts';

test('内置 API 两张单都标记 running，但并发为一时只占一个槽，另一个在排队',async()=>{
  let unblock!:()=>void;const gate=new Promise<void>(r=>{unblock=r;});
  const {runtime,store}=setupWork({agents:['dev'],maxConcurrency:1,llm:{create:async()=>{await gate;return {stop_reason:'end_turn',content:[{type:'text',text:'ok'}],usage:{input_tokens:1,output_tokens:1}} as never;}}});
  const tasks=[1,2].map(issueId=>runtime.submit('dev','测试',{issueId}));
  try {
    for(let n=0;n<100 && !runtime.boardRuns().some(t=>t.slot==='busy');n++)await new Promise(r=>setTimeout(r,5));
    assert.deepEqual(tasks.map(t=>store.getTask(t.id)?.status),['running','running']);
    assert.deepEqual(runtime.boardRuns().map(t=>t.slot).sort(),['busy','queued']);
  } finally {unblock();await Promise.all(tasks.map(t=>runtime.waitFor(t.id,3000)));}
});

test('看板槽位：让槽的主运行不是占用，协作/子任务由自身实际模型计算，批次有独立展示范围',async()=>{
  const {runtime,store}=setupWork({agents:[{name:'dev',runtime:'pi',cliModel:'x/dev'},{name:'lead',runtime:'pi',cliModel:'x/lead'}]});
  let resume!:()=>void;const gate=new Promise<void>(r=>{resume=r;});let started!:()=>void;const ready=new Promise<void>(r=>{started=r;});
  runtime.cli={acquire:async()=>()=>{},run:async(t)=>{if(t.agent==='dev')await runtime.waiting(t.id,async()=>{started();await gate;});else await gate;return {result:'ok'};}};
  const d=runtime.submit('dev','private text',{issueId:7});await ready;
  const child=runtime.submit('lead','private text',{parent:d,source:'delegate'});
  const batch=runtime.submit('lead','private text',{boardScope:{projectId:'p1',column:'todo',issueIds:[8,9],activity:'判断待办能否开工'}});
  const collab=runtime.submit('lead','private text',{collaboration:{issueId:11,activity:'独立评审'}});
  for(let n=0;n<100 && store.getTask(collab.id)?.status!=='running';n++)await new Promise(r=>setTimeout(r,5));
  try {
    const rows=runtime.boardRuns();const get=(id:string)=>rows.find(x=>x.id===id)!;
    assert.equal(get(d.id).slot,'idle');assert.equal(get(child.id).slot,'busy');assert.equal(get(child.id).issueId,7);
    assert.equal(get(child.id).model,'x/lead');assert.equal(get(batch.id).boardScope?.projectId,'p1');
    assert.equal(get(collab.id).activity,'独立评审');assert.equal(get(collab.id).issueId,11);
    assert.equal(JSON.stringify(rows).includes('private text'),false);
  }finally{resume();await Promise.all([d,child,batch,collab].map(t=>runtime.waitFor(t.id,3000)));}
  assert.deepEqual(runtime.boardRuns(),[]);
});
