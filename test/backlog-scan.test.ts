import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupWork } from './helpers.ts';

test('专用扫描角色复用运行路由，同项目去重；只推进可开工项，真实依赖优先于模型意见', async () => {
  const {work,store,settings,runtime} = setupWork({agents:[{name:'project-lead',runtime:'pi',cliModel:'fixture/test'},'developer']});
  settings.patch({paused:true}); // 防止待办自动开工，直接验证状态变化
  const p = work.saveProject({name:'扫描',key:'SC'});
  const add = (title:string,dependsOn:number[]=[])=>work.create({projectId:p.id,title,status:'backlog',dependsOn});
  const a=await add('可做'), b=await add('等上游',[a.id]), c=await add('缺需求');
  let calls=0;
  runtime.callAgent = async name=>{assert.equal(name,'backlog-scanner'); calls++;return {status:'completed',result:JSON.stringify([a,b,c].map(i=>({key:i.key,verdict:i.id===c.id?'clarify':'start',reason:i.id===c.id?'缺少验收标准':'需求明确',waitFor:[]}))),error:null,taskId:'scan',timedOut:false};};
  const scan=work.scanBacklog(p.id); assert.equal(scan,work.scanBacklog(p.id));assert.equal(scan.running,true);
  // 进度摘要随整体状态下发，界面不开弹窗也能看到扫到第几张
  const brief=()=>work.backlogScanProgress().find(x=>x.projectId===p.id)!;
  assert.deepEqual({running:brief().running,total:brief().total,judged:brief().judged},{running:true,total:3,judged:0});
  for(let n=0;n<100&&scan.running;n++)await new Promise(r=>setTimeout(r,5));
  assert.equal(scan.error,undefined);assert.equal(scan.running,false);assert.equal(calls,1);
  assert.equal(store.getAgent('backlog-scanner')?.cliModel,'fixture/test'); assert.equal(work.find(a.id).status,'todo');
  assert.equal(work.find(b.id).status,'backlog');assert.equal(work.find(c.id).status,'backlog');
  assert.match(work.detail(b.key).activity.map(x=>x.body).join('\n'),/依赖未满足：SC-1/);
  assert.match(work.detail(c.key).activity.map(x=>x.body).join('\n'),/需澄清：缺少验收标准/);
  const b2=brief();
  assert.deepEqual({running:b2.running,judged:b2.judged,moved:b2.moved,counts:b2.counts},{running:false,judged:3,moved:1,counts:{start:1,wait:1,clarify:1,cancel:0}});
  assert.deepEqual(b2.verdicts,{[a.key]:'start',[b.key]:'wait',[c.key]:'clarify'});
  assert.match(work.projects().find(x=>x.id===p.id)!.lead.activity.map(x=>x.text).join('\n'),/开始扫描待规划 3 张/);
});
