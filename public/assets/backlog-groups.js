import {linearAutoAllowsCard,requestsRemoteDelivery,externalFollowUpReason} from './board-policy.js';

/** 人工事项是看板投影，不修改真实 status，也不产生远端状态写回。 */
export function displayBoardStatus(i,hasActiveLane) {
  if (['done','canceled'].includes(i.status)) return i.status;
  if (i.humanBlock) return i.humanBlock.kind==='clarify' ? 'clarify' : 'human-block';
  return hasActiveLane ? 'in_progress' : i.status;
}

export const backlogLabels = {
  clarify:'需澄清', evidence:'等依赖 / 外部证据', deps:'前置单未完成',
  remote:'远端回填 / 环境复测', linear:'Linear 认领范围外', cancel:'建议取消', other:'待分诊 / 复查',
};
// One visible card, one reason. Concrete admission gates precede prior scanner advice.
export function backlogGroup(i,p,mark) {
  if (i.stuck || i.humanBlock || i.activeRuns>0 || (i.staged && ['plan','execute','review'].includes(i.staged.lane))) return 'other';
  if (i.linear && (!i.assignee || !linearAutoAllowsCard(p,i))) return 'linear';
  const external=i.externalFollowUp!==undefined ? i.externalFollowUp : requestsRemoteDelivery(i.title) || (!i.descriptionTruncated && externalFollowUpReason(i));
  if (p.delivery?.mode==='local' && external) return 'remote';
  if (i.waitingDeps || i.deps?.some(d=>d.met===false)) return 'deps';
  if (mark?.kind==='cancel' || mark?.kind==='clarify') return mark.kind;
  // boardProgress emits an undated recheck for a wait whose referenced predecessors now meet the gate.
  // Keep its evidence group, but tell the reader that its old dependency must be rechecked.
  if (mark?.kind==='wait' || (mark?.kind==='recheck' && mark.at==null)) return 'evidence';
  return 'other';
}
