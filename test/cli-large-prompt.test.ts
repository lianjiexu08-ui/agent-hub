import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {execFileSync} from 'node:child_process';
import { createHash } from 'node:crypto';
import { CliRunner } from '../src/cli.ts';
import { AgentSchema, type Task } from '../src/types.ts';
import { setupWork,tmpWs } from './helpers.ts';

test('Pi print 大正文通过文件描述符完整送入进程，不触发单参数 E2BIG；小正文仍走原模板',async()=>{
 const {settings}=setupWork(),dir=tmpWs(),bin=join(dir,'pi');execFileSync('git',['init','-q',dir]);
 writeFileSync(bin,`#!${process.execPath}\nconst fs=require('fs'),c=require('crypto'),a=process.argv.slice(2);const input=a.includes('short')?'short':fs.readFileSync(0,'utf8');console.log(JSON.stringify({type:'result',result:c.createHash('sha256').update(input).digest('hex')}));`,{mode:0o700});
 const rt=settings.get().runtimes;settings.patch({runtimes:{...rt,pi:{...rt.pi,template:`${bin} -p --append-system-prompt {system} {prompt}`}}});
 const agent=AgentSchema.parse({name:'dev',description:'test',runtime:'pi',cliModel:'offline'});
 const runner=new CliRunner(settings,{tmpDir:dir,hubUrl:()=>'',cwdFor:()=>dir});
 for(const [idx,input] of ['short','需求文档'.repeat(30000)].entries()) {
   const task={id:`large-${idx}`,input,agent:agent.name,parentId:null,rootId:`large-${idx}`,source:'api'} as Task;
   const r=await runner.run(task,agent,{system:'test system',signal:new AbortController().signal,heartbeat:()=>{}});assert.equal(r.result,createHash('sha256').update(input).digest('hex'));
 }
});

test('Claude Code print 大正文同样走 stdin，超大 system 不再留在 argv',async()=>{
 const {settings}=setupWork(),dir=tmpWs(),bin=join(dir,'claude');execFileSync('git',['init','-q',dir]);
 writeFileSync(bin,`#!${process.execPath}\nconst fs=require('fs'),c=require('crypto');const input=fs.readFileSync(0,'utf8');console.log(JSON.stringify({type:'result',result:c.createHash('sha256').update(input).digest('hex')}));`,{mode:0o700});
 const rt=settings.get().runtimes;settings.patch({runtimes:{...rt,'claude-code':{...rt['claude-code'],template:`${bin} -p --append-system-prompt {system} {prompt}`}}});
 const agent=AgentSchema.parse({name:'claude-dev',description:'test',runtime:'claude-code',cliModel:'offline'});
 const runner=new CliRunner(settings,{tmpDir:dir,hubUrl:()=>'',cwdFor:()=>dir});
 const input='项目分析正文'.repeat(24000),system='系统约束'.repeat(30000);
 const task={id:'claude-large',input,agent:agent.name,parentId:null,rootId:'claude-large',source:'api'} as Task;
 const r=await runner.run(task,agent,{system,signal:new AbortController().signal,heartbeat:()=>{}});
 assert.equal(r.result,createHash('sha256').update(`${system}\n\n---\n\n${input}`).digest('hex'));
});
