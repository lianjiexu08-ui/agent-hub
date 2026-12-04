import {test} from 'node:test';
import assert from 'node:assert/strict';
const {backlogGroup:group,displayBoardStatus}=await import(new URL('../public/assets/backlog-groups.js',import.meta.url).href);
const p={delivery:{mode:'local'},sync:{source:'linear'},linear:{mode:'import',autoRun:{scope:'assignees',assignees:[{id:'ok'}],states:['backlog']}}};
const i={title:'实现本地接口',status:'backlog',assignee:'developer'};
test('待澄清是独立看板投影，不改真实状态；其他人工事项仍进入待处置',()=>{
 assert.equal(displayBoardStatus({status:'todo',humanBlock:{kind:'clarify'}},false),'clarify');
 assert.equal(displayBoardStatus({status:'in_review',humanBlock:{kind:'action'}},false),'human-block');
 assert.equal(displayBoardStatus({status:'todo',humanBlock:{kind:'authorize'}},false),'human-block');
 assert.equal(displayBoardStatus({status:'todo'},true),'in_progress');
 assert.equal(displayBoardStatus({status:'done',humanBlock:{kind:'clarify'}},false),'done');
});

test('待规划：来源闸门优先于旧意见；区别本地交付与提到 GitHub、远端负责人和 Hub 指派',()=>{
 const remote={...i,title:'回填 GitHub dev'};assert.equal(group(remote,p,{kind:'cancel'}),'remote');
 assert.equal(group({...i,title:'无需回填 GitHub dev'},p,undefined),'other');assert.equal(group(remote,{delivery:{mode:'pr'}},undefined),'other');
 const outside={...remote,linear:{assignee:{id:'outside'}}};assert.equal(group(outside,p,{kind:'clarify'}),'linear');
 assert.equal(group({...i,assignee:null,linear:{assignee:{id:'ok'}}},p,undefined),'linear');
 assert.equal(group({...i,linear:{assignee:{id:'ok'}}},p,{kind:'clarify'}),'clarify');
 assert.equal(group({...outside,title:i.title},{...p,sync:{source:'multica'}},{kind:'clarify'}),'clarify');
});
test('待规划：硬前置、扫描等证据、依赖已满足待复核、其他待分诊互不混淆',()=>{
 assert.equal(group({...i,deps:[{met:false}]},p,{kind:'cancel'}),'deps');
 for(const m of [{kind:'wait'},{kind:'recheck'}]) assert.equal(group(i,p,m),'evidence');
 for(const m of [null,{kind:'recheck',at:1},{kind:'queue'},{kind:'no-verdict'},{kind:'unknown'}]) assert.equal(group(i,p,m),'other');
 assert.equal(group(i,p,{kind:'cancel'}),'cancel');assert.equal(group({...i,activeRuns:1},p,{kind:'cancel'}),'other');
});
