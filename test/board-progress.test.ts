import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setupWork} from './helpers.ts';

test('项目级补单摘要持久化；一张建议取消不算推进，人工补充后旧判断不再当作当前原因', async()=>{
 const {work,runtime,store}=setupWork({agents:['project-lead','developer']});
 const p=work.saveProject({name:'任务',key:'PG'});work.setLead(p.id,{mode:'on_demand'});
 const a=await work.create({projectId:p.id,title:'重复',status:'todo'}),b=await work.create({projectId:p.id,title:'实现接口',status:'backlog'});
 runtime.callAgent=async(_name,prompt)=>{const cards=JSON.parse(prompt.split('\n').at(-1)!) as {id:number}[];return {taskId:'scan',status:'completed',result:JSON.stringify(cards.map(c=>({id:c.id,verdict:c.id===a.id?'cancel':'start',role:'developer',reason:'有凭据'}))),error:null,timedOut:false};};
 await work.flowScanTick(p.id);
 let data=work.boardProgress(); assert.equal(data.rounds[p.id].todo?.advanced,0);assert.equal(data.rounds[p.id].todo?.checked,1);assert.equal(data.rounds[p.id].backlog?.advanced,1);
 assert.equal(data.marks[a.id]?.kind,'cancel');assert.equal(work.find(a.id).status,'todo');assert.equal(work.find(b.id).status,'todo');
 const mark=store.docGet('flow_scan_marks',a.id);delete mark.display;store.docPut('flow_scan_marks',a.id,mark);
 work.restoreBoardMarkLabels();assert.equal(work.boardProgress().marks[a.id]?.kind,'cancel');assert.equal(store.docGet('flow_scan_marks',a.id).sig,mark.sig);
 work.comment(a.id,'不是重复，新增验收条件');assert.equal(work.boardProgress().marks[a.id],undefined);
 await work.flowScanTick(p.id,new Set([a.id])); data=work.boardProgress();assert.equal(data.rounds[p.id].backlog?.advanced,1,'待办定点重试不能清除待规划上一轮统计');
 assert.ok(store.docList('board_rounds').length);
});

test('等待推进按相邻巡检实际离列推进去重：完成算推进，取消、删除和转人工阻塞不算',async()=>{
 const {work,store}=setupWork();const p=work.saveProject({name:'交接',key:'WT'});
 for (let n=0;n<3;n++){const it=await work.create({projectId:p.id,title:`等待${n}`,status:'backlog'});store.docPut('issues',it.id,{...work.find(it.id),status:'in_progress'});}
 work['invalidate']();await work.watch();const first=work.boardProgress().rounds[p.id]['flow-wait'];assert.equal(first?.advanced,null);
 const rows=work.list(p.id);for(const [k,v] of rows.entries())store.docPut('issues',v.id,{...work.find(v.id),...(k===0?{status:'done'}:k===1?{status:'canceled'}:{humanBlock:{at:'now',reason:'需要授权'}})});
 work['invalidate']();await work.watch();const last=work.boardProgress().rounds[p.id]['flow-wait'];assert.equal(last?.checked,3);assert.equal(last?.advanced,1);
});
