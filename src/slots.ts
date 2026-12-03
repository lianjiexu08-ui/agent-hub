/** 分层模型并发：平台可硬预留；底座/模型仍按真实配额调度，竞争时优先未获得两个名额的环节。 */
import { priorityRank } from './priority.ts';
export const STAGES = ['execute','coordinate','test','review'] as const;
export type ModelStage = typeof STAGES[number];
export function modelStage(agent: string, source?: string, activity?: string): ModelStage {
  if (activity === '独立评审' || /reviewer/i.test(agent)) return 'review';
  if (source === 'qa' || /tester|^qa(?:-|$)/i.test(agent)) return 'test';
  if (activity || /^(project-lead|planner|architect|backlog-scanner)$/.test(agent)) return 'coordinate';
  return 'execute';
}
interface Waiter { rank:number; stage:ModelStage; wake:(release:()=>void)=>void; fail:(e:Error)=>void; signal?:AbortSignal; abort:()=>void }
export class PrioritySlots {
  private active = 0;
  private counts: Record<ModelStage,number> = {execute:0,coordinate:0,test:0,review:0};
  private queue:Waiter[]=[];
  private limit:()=>number;
  private reserve:()=>number;
  constructor(limit:number|(()=>number), reserve:()=>number = ()=>0) { this.limit=typeof limit==='function'?limit:()=>limit; this.reserve=reserve; }
  get running(){return this.active;}
  get waiting(){return this.queue.length;}
  get stages(){return Object.fromEntries(STAGES.map(s=>[s,{running:this.counts[s],waiting:this.queue.filter(w=>w.stage===s).length}])) as Record<ModelStage,{running:number;waiting:number}>;}
  acquire(priority=0, signal?:AbortSignal, stage:ModelStage='execute'):Promise<()=>void> {
    if(signal?.aborted)return Promise.reject(new Error('已取消'));
    return new Promise((wake,fail)=>{
      const w:Waiter={rank:priorityRank(priority),stage,wake,fail,signal,abort:()=>{const j=this.queue.indexOf(w);if(j>=0){this.queue.splice(j,1);fail(new Error('已取消'));this.pump();}}};
      this.queue.push(w);signal?.addEventListener('abort',w.abort,{once:true});this.pump();
    });
  }
  async run<T>(fn:()=>Promise<T>,priority=0,signal?:AbortSignal,stage:ModelStage='execute'):Promise<T>{
    const release=await this.acquire(priority,signal,stage);try{if(signal?.aborted)throw Error('已取消');return await fn();}finally{release();}
  }
  pump(){
    const limit=Math.max(1,this.limit());const reserved=Math.min(Math.max(0,this.reserve()),Math.floor(limit/STAGES.length));
    while(this.active<limit && this.queue.length){
      let best=-1,score=Infinity;
      for(let j=0;j<this.queue.length;j++){
        const w=this.queue[j];
        const keep=reserved ? STAGES.reduce((n,s)=>n+(s===w.stage?0:Math.max(0,reserved-this.counts[s])),0) : 0;
        if(this.active+1+keep>limit)continue;
        const rank=Math.min(2,this.counts[w.stage])*10+w.rank;
        if(rank<score){best=j;score=rank;}
      }
      if(best<0)break;
      const [w]=this.queue.splice(best,1);w.signal?.removeEventListener('abort',w.abort);
      this.active++;this.counts[w.stage]++;let released=false;
      w.wake(()=>{if(released)return;released=true;this.active--;this.counts[w.stage]--;this.pump();});
    }
  }
}
