import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PrioritySlots,modelStage} from '../src/slots.ts';

test('总额十个时开发最多先占四个；其余三个环节各保留两个，不抢占已有运行',async()=>{
  const pool=new PrioritySlots(10,()=>2), sig=new AbortController().signal;
  const dev=await Promise.all(Array.from({length:4},()=>pool.acquire(2,sig,'execute')));
  const pending=pool.acquire(1,sig,'execute'); assert.equal(pool.waiting,1);
  const rest=await Promise.all((['coordinate','test','review'] as const).flatMap(stage=>[pool.acquire(2,sig,stage),pool.acquire(2,sig,stage)]));
  assert.equal(pool.running,10);assert.equal(pool.waiting,1);dev.pop()!(); const release=await pending;
  [...dev,...rest,release].forEach(r=>r());assert.equal(pool.running,0);
});
test('底座容量不足时，腾出的名额优先给未获名额的环节，不超调底座上限',async()=>{
  const p=new PrioritySlots(2), sig=new AbortController().signal;
  const a=await p.acquire(1,sig,'execute'),b=await p.acquire(1,sig,'execute');
  const stop=new AbortController();const more=p.acquire(1,stop.signal,'execute');
  const review=p.acquire(1,sig,'review');a(); const r=await Promise.race([review,new Promise<never>((_,reject)=>{const t=setTimeout(()=>reject(Error('评审被阻塞')),500);t.unref();})]);
  stop.abort();await assert.rejects(more);r();b();assert.equal(p.running,0);
  assert.equal(modelStage('developer','issue'),'execute');assert.equal(modelStage('project-lead'),'coordinate');assert.equal(modelStage('browser','qa'),'test');assert.equal(modelStage('custom',undefined,'独立评审'),'review');
});
