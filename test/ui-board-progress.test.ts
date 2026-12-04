import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const summary=runInNewContext(readFileSync(new URL('../public/assets/board-progress.js',import.meta.url),'utf8')+'\nboardLaneProgress');
const now=Date.now(), p={id:'a',name:'项目A',lead:{mode:'on_demand'}};
const state={projects:[p,{id:'b'}],auto:{jobs:[{id:'j_flow_scan',on:true,nextAt:new Date(now+300000).toISOString(),history:[{result:'其他项目：待办检查 3、开工 2；待规划检查 8、转待办 0'}]},{id:'j_sentinel',on:true}],nextSentinelAt:now+60000},boardProgress:{rounds:{b:{todo:{at:now,checked:3,advanced:2}}},marks:{1:{kind:'queue',at:now+60000},2:{kind:'clarify'}}}};
test('无本项目记录不冒充上轮0；排队重试区别于普通巡检，未开启不显示将派单',()=>{
 const s=summary(state,p,'todo',[{id:1},{id:2}],[],now);assert.equal(s.last,'尚无逐栏记录');assert.match(s.reason,/等排队重试 1/);assert.match(s.reason,/需补充需求 1/);assert.match(s.next,/检查 .*最早重试/);
 const a=summary({...state,settings:{paused:true}},p,'todo',[{id:2}],[],now);assert.equal(a.next,'流转已暂停');assert.equal(a.reason,'需补充需求 1');
 assert.equal(summary(state,p,'done',[],[],now),null);
});
test('等待推进不混用补单时间，期限过去明确标为已到期',()=>{
 const s=summary(state,p,'flow-wait',[{id:3,wait:{due:new Date(now-1000).toISOString(),nextAction:'lead',reason:'独立评审没有放行'}}],[],now);
 assert.equal(s.reason,'等负责人裁定评审 1');assert.match(s.next,/巡检 .*1 张交接已到期/);
});
