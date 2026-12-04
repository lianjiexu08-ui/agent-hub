// 列头的第三种数字：上轮实际推进，不是运行槽数，也不是当前列卡片数。
const PROGRESS_COLUMNS = new Set(['todo','backlog','flow-wait']);
function latestLaneRound(state, project, lane) {
  const structured=state.boardProgress?.rounds?.[project.id]?.[lane];
  if (structured || lane==='flow-wait' || state.projects?.length!==1) return structured;
  // 升级前的单项目扫描已有带项目名的结构化格式日志。只认完整前缀和两栏计数，绝不把全平台结果冒充某项目的结果。
  const last=state.auto?.jobs?.find(j=>j.id==='j_flow_scan')?.history?.[0];
  if (!last?.result.startsWith(project.name)) return null;
  const m=/^(（排队重试）)?：待办检查 (\d+)、开工 (\d+)；待规划检查 (\d+)、转待办 (\d+)(?:；|$)/.exec(last.result.slice(project.name.length));
  return m ? {at:last.at,retry:!!m[1],checked:Number(m[lane==='todo'?2:4]),advanced:Number(m[lane==='todo'?3:5])} : null;
}
function laneReason(i, lane, mark, batchState) {
  const w=i.wait ?? {}, hold=i.hold?.kind;
  if (batchState) return batchState==='busy'?'正在分诊':batchState==='queued'?'分诊排队':'分诊未占槽';
  if (i.waitingDeps || w.to==='deps') return hold==='files'?'等文件释放':'等前置依赖';
  if (w.to==='qa') return /排队/.test(w.reason??'')?'验收排队':'等验收结果';
  if (w.code==='unowned' || (lane==='todo' && !i.assignee && i.linear)) return '按来源指派';
  if (w.code==='stage-review') return '待派独立复核';
  if (w.code==='hub-lead-decide') return '负责人决策中';
  if (w.nextAction==='lead') return /评审/.test(w.reason??'')?'等负责人裁定评审':'等负责人决策';
  if (w.code?.startsWith('orphan')) return '等 Hub 恢复';
  if (hold==='slot' || hold==='memory' || hold==='budget' || hold==='restart') return {slot:'等工作项名额',memory:'等内存恢复',budget:'等预算恢复',restart:'等重启恢复'}[hold];
  if (mark) return {queue:'等排队重试',recheck:'待复查',cancel:'建议取消，未改状态',clarify:'需补充需求',wait:'待核实依赖','no-role':'缺少匹配角色','no-verdict':'上次未获结论'}[mark.kind] || '待复查';
  if (i.queued || i.activeRuns>0 && i.runningRuns===0) return '已派发，等运行';
  if (w.to==='hub') return '等 Hub 处理';
  if (w.to==='timer') return w.owner ? `等${w.owner}` : '等定时调度';
  if (lane==='backlog') return '待规划判断';
  if (!i.assignee) return '未指派';
  return lane==='todo'?'待调度核对':w.to==='agent'?'等智能体推进':'待核实进展';
}
function boardLaneProgress(state, project, lane, items, runs, now=Date.now(), groupReason=null) {
  if (!PROGRESS_COLUMNS.has(lane)) return null;
  const wait=lane==='flow-wait', data=state.boardProgress, jobs=state.auto?.jobs ?? [];
  const job=jobs.find(j=>j.id===(wait?'j_sentinel':'j_flow_scan'));
  const round=latestLaneRound(state,project,lane);
  const time=v=>{const d=new Date(v);if(!Number.isFinite(+d))return '时间未知';return (d.toDateString()===new Date(now).toDateString()?'':`${d.getMonth()+1}/${d.getDate()} `)+d.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});};
  const deadline=(v,label)=> +new Date(v)<=now ? `${label}已到期` : `${label} ${time(v)}`;
  const last=!round?'尚无逐栏记录':round.advanced===null?'首次巡检，已建立基线':wait?`${round.advanced} 张离列推进`:`查 ${round.checked} · ${lane==='todo'?'开工':'转待办'} ${round.advanced}`;
  const lastHint=round ? `${time(round.at)}${round.retry?' · 排队重试':''}${wait?' · 对比相邻巡检，已开工、转交验收或完成才计入。取消、转人工阻塞不算。':''}` : '还没有可核实的上轮结果';
  const counts=new Map(),batchStates=new Map(),retries=[],due=[];
  for (const r of runs) for (const id of r.batch?.issueIds ?? []) batchStates.set(id,r.slot);
  for (const i of items) {
    const mark=data?.marks?.[i.id]; const reason=(!batchStates.has(i.id) && groupReason?.(i)) || laneReason(i,lane,mark,batchStates.get(i.id));
    counts.set(reason,(counts.get(reason)??0)+1);
    if (mark?.kind==='queue' && Number.isFinite(mark.at)) retries.push(mark.at);
    if (wait && i.wait?.due && Number.isFinite(Date.parse(i.wait.due))) due.push(Date.parse(i.wait.due));
  }
  const reasons=[...counts].sort((a,b)=>b[1]-a[1] || a[0].localeCompare(b[0])).map(([text,n])=>`${text} ${n}`);
  let next;
  if (state.settings?.paused) next='流转已暂停';
  else if (!job) next='未读到调度时间';
  else if (!job.on) next=wait?'哨兵巡检已关闭':'定时扫描已关闭';
  else if (wait && state.auto?.rules?.watch?.on===false) next='仅记录，自动推进已关闭';
  else if (!wait && (project.flowScan?.on===false || project.lead?.mode==='off')) next='项目自动扫描已关闭';
  else if (wait) {
    const overdue=due.filter(t=>t<=now).length;
    next=[state.auto?.nextSentinelAt?deadline(state.auto.nextSentinelAt,'巡检'):'巡检时间未上报',overdue?`${overdue} 张交接已到期`:due.length?deadline(Math.min(...due),'最近交接期限'):''].filter(Boolean).join(' · ');
  } else {
    next=[data?.scanGate,job.nextAt?deadline(job.nextAt,'检查'):'未排定检查',retries.length?deadline(Math.min(...retries),'最早重试'):''].filter(Boolean).join(' · ');
  }
  return {last,lastHint,note:round?.note,reason:reasons.slice(0,2).join(' · ') || '无等待项',reasonHint:reasons.join(' · '),next};
}
function columnProgressStrip(state,project,lane,label,items,runs,groupReason=null) {
  const p=boardLaneProgress(state,project,lane,items,runs,Date.now(),groupReason); if (!p) return null;
  const line=(name,value,hint)=>h('div',{class:'lane-progress-row',title:hint||value},h('span',{},name),h('span',{},value));
  return h('section',{class:'lane-progress','aria-label':`${label}推进摘要`},
    line('项目上轮',p.note?`${p.last} · ${p.note}`:p.last,p.lastHint+(p.note?` · ${p.note}`:'')),
    line('本列现况',p.reason,p.reasonHint||p.reason),line('下次',p.next,'计划检查或重试，不保证届时开工。'+p.next));
}
