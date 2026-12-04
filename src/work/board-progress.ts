import type { Store, HandoffRow } from '../db.ts';
import type { Issue } from './model.ts';

export type ProgressLane = 'todo' | 'backlog' | 'flow-wait';
export type BoardRound = {projectId:string; lane:ProgressLane; at:string; checked:number; advanced:number|null; note?:string; retry?:boolean};
type WatchSample = BoardRound & {waitingIds?:number[]};
export function saveBoardRound(store:Store, round:WatchSample) {
  store.docPut('board_rounds',`${round.projectId}:${round.lane}`,round);
}
export function boardRounds(store:Store) {
  const byProject:Record<string,Partial<Record<ProgressLane,BoardRound>>>={};
  for (const {waitingIds:_,...r} of store.docList<WatchSample>('board_rounds')) (byProject[r.projectId]??={})[r.lane]=r;
  return byProject;
}

/** Compare consecutive completed patrols. A follow-up message, a deletion or a transfer to human-block is not progress. */
export function sampleFlowWait(store:Store, projectIds:string[], issues:Issue[], running:Set<number>, open:HandoffRow[]) {
  const at=new Date().toISOString(), byId=new Map(issues.map(i=>[i.id,i])), waits=new Map(open.map(h=>[h.issueId,h]));
  const activeReviews=new Set(store.activeCollaborations().filter(r=>r.activity==='独立评审').map(r=>r.issueId));
  const groups=new Map<string,number[]>();
  for(const i of issues) {
    if(i.humanBlock || running.has(i.id) || (i.staged && ['plan','execute','review'].includes(i.staged.lane) && (i.status==='in_progress' || (i.status==='in_review' && i.staged.lane==='review')))) continue;
    const w=waits.get(i.id);
    if (i.status==='in_review' && i.pr?.local==='local' && i.pr.state==='open' && activeReviews.has(i.id)) continue;
    if (i.status==='in_progress' || (i.status==='in_review' && w && (['agent','qa','hub'].includes(w.to) || w.code==='stage-review' || w.code.startsWith('orphan')))) {
      const ids=groups.get(i.projectId)??[];ids.push(i.id);groups.set(i.projectId,ids);
    }
  }
  for(const projectId of projectIds) {
    const prev=store.docGet<WatchSample>('board_rounds',`${projectId}:flow-wait`)?.waitingIds;
    const waitingIds=groups.get(projectId)??[];
    const advanced=prev?.filter(id=>{
      const i=byId.get(id), w=waits.get(id);
      return i && i.projectId===projectId && !i.humanBlock && i.status!=='canceled' && (running.has(id) || (i.status==='in_review' && i.pr?.local==='local' && activeReviews.has(id)) || i.status==='done' || (i.status==='in_review' && (w?.to==='human' || w?.code==='lead-accepted')));
    }).length ?? null;
    saveBoardRound(store,{projectId,lane:'flow-wait',at,checked:prev?.length??0,advanced,waitingIds});
  }
}
