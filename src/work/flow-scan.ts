/** Demand-driven local planning. Counting inventory never launches a model; inspection and promotion have separate bounds. */
import { createHash } from 'node:crypto';
import {z} from 'zod';
import { fromMultica } from '../multica.ts';
import { byPriority } from '../priority.ts';
import { DEV_ROLES } from '../roles.ts';
import { localDeliveryRule, WorkError, type BacklogScan, type Issue, type Project } from './model.ts';
import { WorkMultica } from './multica-sync.ts';
import { scanPolicy, SCAN_QUEUE_RETRY_MS, SCAN_ROUND_MAX } from './scan-policy.ts';

import { boardRounds, saveBoardRound } from './board-progress.ts';

type ScanReason = 'wait' | 'clarify' | 'cancel' | 'no-role' | 'no-verdict';
type Mark = { sig: string; wait: number[]; retryAt?: number; sourceCheck?:number; queue?: {projectId:string;stage:Stage}; display?:{id:number;status:string;updatedAt:string;comment:number;kind:ScanReason;reason?:string} };
type Stage = 'backlog' | 'todo';
type Result = { todo: number; backlog: number; started: number; moved: number; errors: number; queueRetry: number };
type Verdict = { id: number; verdict: string; reason: string; role?: string; waitFor?: number[] };
const cooldown = 30 * 60_000;
const cancelSelection=z.array(z.object({id:z.number().int().positive(),token:z.string().regex(/^[a-f0-9]{64}$/)})).min(1).max(500);

export abstract class WorkFlowScan extends WorkMultica {
  protected abstract scanBudget(projectId: string): (i: Issue) => boolean;

  private coordinatorAvailable() {
    const {total} = this.runtime.concurrency();
    const reserved = Object.entries(total.stages).reduce((n,[stage,s])=>n+(stage==='coordinate'?0:Math.max(0,total.reservePerStage-s.running)),0);
    // Let the one admitted batch queue for its approved runtime. Skipping every time Claude is busy would starve planning.
    return total.running + reserved < total.limit;
  }

  protected flowEligible(i: Issue, p: Project, active: Set<number>) {
    if (active.has(i.id) || this.preparing.has(i.id) || i.humanBlock || i.stuck || i.linear?.hidden || this.goalPaused(i)) return false;
    // Never replace Linear's explicit auto-claim scope (including a manual unassignment).
    if (i.linear && (!i.assignee || !this.linearAutoAllows(i) || this.linearAutoOut(i))) return false;
    if (i.multica && (!fromMultica(i.multica.status) || (p.multica && (p.multica.project !== i.multica.project || p.multica.workspace !== i.multica.workspace)))) return false;
    if (this.outsideLocalWork(i,p)) return false;
    return !this.depsPending(i).length && !this.fileBlockers(i).length;
  }
  private scanInputs(i: Issue, wait: number[]) {
    // Do not hash updatedAt or scanner/system comments: those change without new planning evidence.
    const notes = this.comments(i.id).filter(c => c.kind === 'user' || c.kind === 'lead').slice(-3).map(c=>c.body.slice(-700));
    const deps = [...new Set([...(i.dependsOn ?? []), ...wait])].map(id=>{
      const d = this.getIssue(id); return {id, met:!d || this.depMet(d)};
    });
    const card = { id:i.id, key:this.key(i), title:i.title, description:i.description.slice(0,2400), labels:i.labels, checks:i.checks, notes, deps, assignee:i.assignee };
    // A chain with three outstanding prerequisites is not ready for a second opinion when just one finishes.
    const evidence = {...card, deps:deps.map(d=>d.id), depsMet:deps.every(d=>d.met)};
    const sig = createHash('sha256').update(JSON.stringify([evidence,i.description,i.status,i.scope,i.multica?.status,this.store.lastIssueRun(i.id)?.id])).digest('hex');
    return {card,sig};
  }
  protected scanFingerprint(i:Issue) {return this.scanInputs(i,this.store.docGet<Mark>('flow_scan_marks',i.id)?.wait ?? []).sig;}
  /** Source linkage is a reason to check coverage, NOT permission to cancel or close either card. */
  private originalEvidence(i:Issue) {
    const ref=i.multica && /^\s*\[([A-Z][A-Z0-9]*-\d+)\]/i.exec(i.title)?.[1]?.toUpperCase();
    if(!ref) return null;
    const original=this.issues().find(x=>x.projectId===i.projectId && x.id!==i.id && x.linear?.identifier?.toUpperCase()===ref);
    if(!original || (!['done','canceled'].includes(original.status) && original.pr?.state!=='merged')) return null;
    return {id:original.id,reason:`关联原单 ${ref} 已${original.status==='canceled'?'取消':original.pr?.state==='merged'?'合并':'完成'}；先核对本地交付证据与新增验收范围，不自动重开开发或取消副本`};
  }
  private stampOriginalCheck(i:Issue,source:{id:number;reason:string}) {
    this.addComment(i.id,'backlog-scanner','agent',`扫描 · 需核对原单：${source.reason}`);
    this.stamp(i,[],undefined,undefined,'clarify',source.reason,source.id);
  }
  protected priorScanAdvice(i:Issue):Pick<BacklogScan['items'][number],'verdict'|'reason'|'waitFor'>|null {
    const outside=this.outsideLocalWork(i);
    if(outside) return {verdict:'wait',reason:`${outside}不在本地开发范围，保留来源记录；人工提测归原单`,waitFor:[]};
    const m=this.store.docGet<Mark>('flow_scan_marks',i.id),kind=m?.display?.kind;
    if(m && (kind==='cancel' || kind==='wait' || kind==='clarify') && m.retryAt===undefined && (!m.sourceCheck || this.originalEvidence(i)?.id===m.sourceCheck) && this.scanInputs(i,m.wait).sig===m.sig) {
      return {verdict:kind,reason:m.display?.reason ?? '复用已有扫描建议：需求、人工补充和依赖证据没有变化，保留原卡片',waitFor:m.wait.flatMap(id=>{const d=this.getIssue(id);return d?[this.key(d)]:[];})};
    }
    const source=this.originalEvidence(i);
    if(!source) return null;
    this.stampOriginalCheck(i,source);
    return {verdict:'clarify',reason:source.reason,waitFor:[]};
  }
  protected rememberScanAdvice(i:Issue,it:BacklogScan['items'][number]) {
    if(it.verdict==='start') return;
    const keys=new Set(it.waitFor.map(k=>k.toUpperCase()));
    const deps=keys.size?this.issues().filter(x=>x.id!==i.id && x.projectId===i.projectId && [this.key(x),x.linear?.identifier,x.multica?.identifier].some(k=>k && keys.has(k.toUpperCase()))).map(x=>x.id):[];
    this.stamp(i,deps,undefined,undefined,it.verdict,it.reason);
  }
  private inputComment(i:Issue) { return this.comments(i.id).findLast(c=>c.kind==='user' || c.kind==='lead')?.id ?? 0; }
  private stamp(i: Issue, wait: number[] = [], retryAt?: number, queue?: Mark['queue'], kind?: ScanReason,reason?:string,sourceCheck?:number) {
    const display=kind ? {id:i.id,status:i.status,updatedAt:i.updatedAt,comment:this.inputComment(i),kind,reason} : undefined;
    this.store.docPut('flow_scan_marks',i.id,{sig:this.scanInputs(i,wait).sig,wait,retryAt,queue,display,sourceCheck} satisfies Mark);
  }
  /** Enrich unchanged pre-upgrade verdicts from the scanner's own comment. No model calls, status changes or resetting leases. */
  restoreBoardMarkLabels() {
    const labels:Record<string,ScanReason>={'需澄清':'clarify','等依赖':'wait','建议取消（不改状态）':'cancel','缺少可执行角色或仍有依赖':'no-role'};
    this.reading(()=>{
      for(const i of this.issues()) {
        if(i.status!=='backlog' && i.status!=='todo') continue;
        const m=this.store.docGet<Mark>('flow_scan_marks',i.id);
        if(!m || m.retryAt!==undefined || m.display || !Array.isArray(m.wait) || this.scanInputs(i,m.wait).sig!==m.sig) continue;
        const comment=this.comments(i.id).findLast(c=>c.author==='backlog-scanner' && c.kind==='agent' && c.body.startsWith('自动扫描 · '));
        const kind=comment && labels[comment.body.slice('自动扫描 · '.length).split('：',1)[0]];
        if(kind) this.store.docPut('flow_scan_marks',i.id,{...m,display:{id:i.id,status:i.status,updatedAt:i.updatedAt,comment:this.inputComment(i),kind}} satisfies Mark);
      }
    });
  }
  /** Read telemetry only. Never run eligibility scans or issue RPCs from a polling UI. */
  boardProgress() {
    return this.reading(()=>{
      const items=new Map(this.issues().map(i=>[i.id,i]));
      const marks:Record<number,{kind:ScanReason|'queue'|'recheck';at?:number;cancelToken?:string}>={};
      for (const {sig,display:d,wait,retryAt} of this.store.docList<Mark>('flow_scan_marks')) {
        if (!d) continue;
        const i=items.get(d.id);
        if (!i || i.status!==d.status || i.updatedAt!==d.updatedAt || this.inputComment(i)!==d.comment) continue;
        const ready=d.kind==='wait' && wait.length && wait.every(id=>{const dep=items.get(id);return !dep || this.depMet(dep);});
        marks[i.id]={kind: ready || (retryAt && retryAt<=Date.now()) ? 'recheck' : d.kind, at:retryAt,
          ...(d.kind==='cancel' && (d.status==='todo' || d.status==='backlog') && retryAt===undefined ? {cancelToken:sig} : {})};
      }
      for (const m of this.store.flowScanQueueRetries()) marks[m.id]={kind:'queue',at:m.at};
      return { rounds:boardRounds(this.store), marks, supportsCancelSuggested:true, supportsCancelBacklog:true, scanGate:this.pauseStarts?'等待重启':this.memoryLow()?'内存保护':null };
    });
  }
  /** Human-confirmed local disposition, not scan automation. Never resolve display keys or call remote sync. */
  cancelSuggestedTodos(projectId:string, selection:unknown) { return this.cancelSuggestions(projectId,'todo',selection); }
  cancelSuggestedBacklog(projectId:string, selection:unknown) { return this.cancelSuggestions(projectId,'backlog',selection); }
  private cancelSuggestions(projectId:string, stage:Stage, selection:unknown) {
    const project=this.proj(projectId),label=stage==='todo'?'待办':'待规划';
    if (!project) throw new WorkError('项目不存在');
    const input=cancelSelection.safeParse(selection);
    if (!input.success || new Set(input.data.map(x=>x.id)).size!==input.data.length) throw new WorkError(`请选择 1–500 张不重复且有当前取消建议的${label}卡片`);
    const approved:Issue[]=[], skipped:{id:number;reason:string}[]=[];
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.invalidate();
      const referenced=new Set(this.issues().filter(i=>!['done','canceled'].includes(i.status)).flatMap(i=>[...(i.dependsOn??[]),i.parentId]));
      const busy=new Set<number>(), keys=new Set<string>();
      for(const t of this.store.activeBoardTasks()) {
        if(t.issueId!=null) busy.add(t.issueId);
        const s=t.boardScope;if(s?.projectId!==projectId) continue;
        if('issueIds' in s) s.issueIds.forEach(id=>busy.add(id));else keys.add(s.issueKey);
      }
      for(const {id,token} of input.data) {
        const i=this.getIssue(id),m=this.store.docGet<Mark>('flow_scan_marks',id),d=m?.display;
        let reason='';
        if(!i || i.projectId!==projectId || i.status!==stage) reason=`不再是本项目${label}`;
        else if(i.github || i.linear || i.linearPending) reason='已关联或待同步外部原单，请单独核对';
        else if(i.assignee || i.humanBlock || i.stuck || i.pr || i.staged || i.cycle || i.phases.length || this.store.lastIssueRun(id)) reason='已指派、开工或需要单独处理';
        else if(referenced.has(id)) reason='仍有未结束的下游或子单';
        else if(busy.has(id) || keys.has(this.hubKey(i)) || this.preparing.has(id) || this.hubOps.has(id) || this.qa?.runsFor(this.hubKey(i)).some(r=>['running','queued'].includes(r.status))) reason='有关联任务或验收正在处理';
        else if(stage==='backlog' && !this.flowEligible(i,project,busy)) reason='来源、依赖或交付条件已变化，不再适合批量取消';
        else if(!m || d?.id!==id || d.kind!=='cancel' || d.status!==stage || d.updatedAt!==i.updatedAt || d.comment!==this.inputComment(i) || m.retryAt!==undefined || m.queue || m.sig!==token || this.scanInputs(i,m.wait).sig!==token) reason='建议已失效或证据已变化';
        if(reason || !i) skipped.push({id,reason});else approved.push(i);
      }
      for(const i of approved) {
        i.status='canceled';if(i.multica) i.multica.scanLocalStatus='canceled';
        this.save(i);this.store.docDelete('flow_scan_marks',i.id);
        this.addComment(i.id,'system','system',`人工确认扫描建议：仅取消这张 Hub ${label}。保留记录，不删除或变更远端原单。`);
      }
      this.store.db.exec('COMMIT');
    } catch(e) {this.store.db.exec('ROLLBACK');this.invalidate();throw e;}
    if(approved.length) this.emit('issue');
    return {canceled:approved.map(i=>i.id),skipped};
  }
  private needsScan(i: Issue) {
    const m = this.store.docGet<Mark>('flow_scan_marks',i.id);
    if (!m || (m.sourceCheck && this.originalEvidence(i)?.id!==m.sourceCheck)) return true;
    return this.scanInputs(i,m.wait).sig !== m.sig || (m.retryAt !== undefined && Date.now() >= m.retryAt);
  }
  /** Last-run failures other than interrupted launches are owned by the sentinel, not this periodic scanner. */
  private launchable(i: Issue) {
    if (!i.assignee || !this.store.getAgent(i.assignee)) return false;
    const last = this.store.lastIssueRun(i.id);
    return !last || (last.status === 'failed' && /interrupted by service restart|服务重启/.test(last.error ?? ''));
  }
  async flowScanTick(projectId: string, retryIds?: ReadonlySet<number>): Promise<Result> {
    const r: Result = {todo:0,backlog:0,started:0,moved:0,errors:0,queueRetry:0};
    let queueTimedOut = false;
    const p=this.proj(projectId); if (!p) return r;
    const policy=scanPolicy(p.flowScan);
    const available=()=>{
      const fresh=this.proj(projectId);
      return fresh && fresh.lead.mode!=='off' && JSON.stringify(scanPolicy(fresh.flowScan))===JSON.stringify(policy) && policy.on && !this.pauseStarts && !this.cfg().paused && !this.memoryLow();
    };
    if (this.flowScanning.has(projectId) || this.backlogScanResult(projectId)?.running || !available()) return r;
    this.flowScanning.add(projectId);
    const notes:Partial<Record<Stage,string>>={};
    const stages=retryIds ? new Set([...retryIds].map(id=>this.getIssue(id)?.status)) : new Set(['backlog','todo']);
    try {
      let budget: ((i: Issue)=>boolean) | undefined, budgetVersion=-1, budgetConfig='';
      const affordable=(i:Issue)=>{
        const cfg=JSON.stringify(this.cfg().budget);
        if(!budget || budgetVersion!==this.store.taskVersion || cfg!==budgetConfig) {
          budget=this.scanBudget(p.id);budgetVersion=this.store.taskVersion;budgetConfig=cfg;
        }
        return budget(i);
      };
      const active=()=>new Set([...this.store.activeIssueIds(),...this.preparing]);
      const counts=()=>{
        const ids=active(), own=this.issues().filter(i=>i.projectId===projectId);
        return {all:ids.size, running:own.filter(i=>ids.has(i.id)).length};
      };
      const candidates=(stage:Stage)=>this.reading(()=>{
        const ids=active(); return this.issues().filter(i=>i.projectId===projectId && i.status===stage && this.flowEligible(i,p,ids)).sort(byPriority);
      });
      const ready=()=>candidates('todo').filter(i=>this.launchable(i) && this.needsScan(i) && !this.originalEvidence(i) && affordable(i)).length;
      const room=(stage:Stage)=>{
        if (stage==='backlog') return policy.readyTarget - ready();
        const n=counts();return Math.min(policy.runTarget-n.running,this.cfg().concurrency.issues-n.all);
      };
      const roles=DEV_ROLES.filter(name=>this.store.getAgent(name));
      const detail=async(stage: Stage, stageLimit: number, initialRoom: number)=>{
        const limit=Math.min(stageLimit, SCAN_ROUND_MAX-r.todo-r.backlog);
        if (limit<=0) return;
        const list=candidates(stage).filter(i=>(!retryIds || retryIds.has(i.id)) && this.needsScan(i) && (stage==='backlog' || !i.assignee || this.launchable(i)));
        if (stage==='todo') list.sort((a,b)=>Number(!!b.assignee)-Number(!!a.assignee) || Number(!!this.store.lastIssueRun(b.id))-Number(!!this.store.lastIssueRun(a.id)) || byPriority(a,b));
        let left=initialRoom;
        while(list.length && r[stage]<limit && left>0 && available()) {
          const space=Math.min(left,room(stage)); if(space<=0) break;
          // A pure count/marker lookup is not an inspection. Charge each item before making a decision, even on timeout or a negative verdict.
          const batch:Issue[]=[];
          const direct=stage==='todo' && !!list[0].assignee;
          if (!direct && !this.coordinatorAvailable()) {notes[stage]='协调槽位不足';break;}
          while(list.length && batch.length<Math.min(8,space) && r[stage]<limit) {
            if ((stage==='todo' && !!list[0].assignee!==direct) || (direct && batch.length)) break;
            const i=this.getIssue(list.shift()!.id);
            if (!i || i.status!==stage || !this.flowEligible(i,p,active()) || !this.needsScan(i)) continue;
            if (!affordable(i)) continue;
            r[stage]++;
            const verify=this.originalEvidence(i);
            if(verify){this.stampOriginalCheck(i,verify);continue;}
            batch.push(i);
          }
          if (!batch.length) continue;
          if (direct) {
            const i=batch[0]; if(!this.launchable(i)) continue;
            this.stamp(i,[],Date.now()+cooldown);
            if (await this.startRun(i,'自动扫描待办',{scanLocal:true})) {r.started++;left--;}
            continue;
          }
          const waits=batch.map(i=>this.store.docGet<Mark>('flow_scan_marks',i.id)?.wait ?? []);
          const snapshots=batch.map((i,k)=>this.scanInputs(i,waits[k]));
          const mentioned=new Set(batch.flatMap(i=>(i.title+' '+i.description).toUpperCase().match(/\b[A-Z][A-Z0-9]{1,8}-H?\d+\b/g) ?? []));
          // Persist an in-flight lease so a crash or an invalid model reply does not cause a hot retry loop.
          const leaseUntil=Date.now()+cooldown;
          batch.forEach((i,k)=>this.stamp(i,waits[k],leaseUntil));
          // Only send referenced upstream tickets, not the entire unchanged board.
          const dependencies=mentioned.size ? this.reading(()=>this.issues().filter(i=>i.projectId===projectId && [this.key(i),i.linear?.identifier,i.multica?.identifier].some(k=>!!k && mentioned.has(k.toUpperCase()))).map(i=>[i.id,this.key(i),i.title.slice(0,80),i.status])) : [];
          const prompt=[localDeliveryRule(p),`只读分诊。判断最后一行每张单是否已具备下一阶段的条件。只有需求和验收清楚、依赖满足、明确能交给指定角色实施才选 start；拿不准选 clarify。可选开发角色：${roles.join('、')}，已有负责人不变。wait 只在 waitFor 写真实的前置工作项数字 id。不要使用工具或修改状态。`,
            '只返回 JSON 数组，每张一项：{"id":数字,"verdict":"start|wait|clarify|cancel","reason":"依据或缺什么","role":"角色名","waitFor":[数字id]}。',
            `可引用的相关工作项 [id,编号,标题]：${JSON.stringify(dependencies.slice(0,160))}`,JSON.stringify(snapshots.map(x=>x.card))].join('\n');
          let verdicts:Verdict[]=[];
          try {
            const result=await this.runtime.callAgent(this.scanAgent(p),prompt,{timeoutMs:180_000,priority:4,boardScope:{projectId,column:stage,activity:stage==='todo'?'判断待办能否开工':'判断能否转入待办',issueIds:batch.map(i=>i.id)}});
            if(result.timedOut) {
              const current=this.store.getTask(result.taskId);
              // Zero turns alone is insufficient: a running CLI may still be working on its first answer.
              const neverStarted=result.status==='pending' && (!current || (current.status==='pending' && !current.turns && !current.inputTokens && !current.outputTokens));
              this.runtime.cancel(result.taskId);
              if (neverStarted) {
                queueTimedOut=true;notes[stage]='排队超时，批次未启动';
                const retryAt=Date.now()+SCAN_QUEUE_RETRY_MS;
                for (const [k,snapshot] of batch.entries()) {
                  const i=this.getIssue(snapshot.id);
                  if (!i || i.status!==stage || this.scanInputs(i,waits[k]).sig!==snapshots[k].sig) continue;
                  this.stamp(i,waits[k],retryAt,{projectId,stage});r.queueRetry++;
                }
                return; // Don't burn another three-minute queue timeout before arming the short retry.
              }
            }
            if(result.status==='completed') {const parsed=JSON.parse(result.result?.match(/\[[\s\S]*\]/)?.[0] ?? 'null');if(Array.isArray(parsed)) verdicts=parsed;}
          } catch { /* charged and leased; remaining candidates still get their turn next cycle */ }
          for(let k=0;k<batch.length;k++) {
            if (!available() || left<=0 || room(stage)<=0) return;
            const i=this.getIssue(batch[k].id);
            if (!i || i.status!==stage || this.scanInputs(i,waits[k]).sig!==snapshots[k].sig || !this.flowEligible(i,p,active()) || !affordable(i)) continue;
            const verify=this.originalEvidence(i);
            if(verify){this.stampOriginalCheck(i,verify);continue;}
            const matches=verdicts.filter(o=>o?.id===i.id);
            const v=matches[0];
            if(matches.length!==1 || !['start','wait','cancel','clarify'].includes(v.verdict) || typeof v.reason!=='string' || !v.reason.trim() || (v.waitFor!==undefined && !Array.isArray(v.waitFor))) {r.errors++;this.stamp(i,waits[k],leaseUntil,undefined,'no-verdict');continue;}
            const refs=Array.isArray(v.waitFor)?v.waitFor.filter(n=>Number.isSafeInteger(n) && n!==i.id && this.getIssue(n)?.projectId===projectId).slice(0,12):[];
            const role=i.assignee || (roles.find(a=>a===v.role) ?? null);
            const can=v.verdict==='start' && !v.waitFor?.length && role && this.store.getAgent(role);
            const outcome=can ? (stage==='todo'?'本地指派':'转入待办') : ({wait:'等依赖',cancel:'建议取消（不改状态）',clarify:'需澄清',start:'缺少可执行角色或仍有依赖'}[v.verdict]);
            this.addComment(i.id,'backlog-scanner','agent',`自动扫描 · ${outcome}：${v.reason.trim().slice(0,400)}`);
            if(!can || !role) {this.stamp(i,refs,undefined,undefined,v.verdict==='start' ? (refs.length?'wait':'no-role') : v.verdict as ScanReason,v.reason.trim().slice(0,400));continue;}
            i.assignee=role;i.status='todo';if(i.multica) i.multica.scanLocalStatus='todo';
            // Local transition only. update() would immediately start work and defeat the high-water mark.
            this.save(i);this.emit('issue');
            if(stage==='backlog') {r.moved++;left--;}
            else {this.stamp(i,[],Date.now()+cooldown);if(await this.startRun(i,'自动扫描待办',{scanLocal:true})) {r.started++;left--;}}
          }
        }
      };
      const activeCount=counts().running;
      if (activeCount>=policy.runLow) notes.todo=`进行中已达启动线 ${policy.runLow} 张`;
      else if (room('todo')<=0) notes.todo='工作项名额已满';
      else if (stages.has('todo')) await detail('todo',policy.todoMax,room('todo'));
      if (queueTimedOut) notes.backlog??='优先重试排队批次';
      else if (r.todo>=SCAN_ROUND_MAX) notes.backlog='本轮检查名额已用完';
      else if (stages.has('backlog') && available()) {
        if (ready()>=policy.readyLow) notes.backlog=`可开工待办已达启动线 ${policy.readyLow} 张`;
        else await detail('backlog',policy.backlogMax,room('backlog'));
      }
      const at=new Date().toISOString();
      for (const lane of ['todo','backlog'] as const) if(stages.has(lane)) {
        const capped=r[lane]>0 && (r[lane]>=policy[lane==='todo'?'todoMax':'backlogMax'] || r.todo+r.backlog>=SCAN_ROUND_MAX);
        saveBoardRound(this.store,{projectId,lane,at,checked:r[lane],advanced:lane==='todo'?r.started:r.moved,retry:!!retryIds,
          note:notes[lane] ?? (capped?'已达本轮检查上限':r[lane]===0?'本轮无可检查项':undefined)});
      }
      return r;
    } finally {this.flowScanning.delete(projectId);}
  }
}
