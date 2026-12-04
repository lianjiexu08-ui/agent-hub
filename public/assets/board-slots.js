// 列头只展示与本项目 / 当前筛选明确关联的任务；不从提示词、默认模型或工单状态反推占槽。
function indexBoardRuns(runs, projectId, visible, columnOf, qaRuns, filtered) {
  const byId = new Map(visible.map(i => [i.id, i]));
  const byKey = new Map(visible.map(i => [i.hubKey ?? i.key, i]));
  const qaByTask = new Map(qaRuns.filter(q => q.taskId && q.projectId === projectId).map(q => [q.taskId, q]));
  const columns = new Map(), seen = new Set();
  for (const r of runs ?? []) {
    if (seen.has(r.id)) continue;
    const scope = r.boardScope;
    if (scope && scope.projectId !== projectId) continue;
    const qaKey = r.rootSource === 'qa' ? qaByTask.get(r.rootId)?.issueKey : null;
    const issue = byId.get(r.issueId) ?? byKey.get(scope?.issueKey ?? qaKey);
    const batch = !issue && scope?.column && Array.isArray(scope.issueIds) ? scope : null;
    if (!issue && (!batch || (filtered && !batch.issueIds.some(id => byId.has(id))))) continue;
    const column = issue ? columnOf(issue) : batch.column;
    const now = issue?.now?.taskId === r.id ? issue.now : null;
    const phase = { do:'执行', test:'检查', review:'评审', plan:'规划' }[issue?.phase];
    const activity = scope?.activity || r.activity || (r.rootSource === 'qa' ? '测试验收' : r.parentId ? '委派任务' : phase || '处理工作项');
    const action = now ? [now.step, now.action].filter(Boolean).join('：') : activity;
    const ref = issue?.key ?? `一批 ${batch.issueIds.length} 张`;
    const rows = columns.get(column) ?? [];
    rows.push({...r, ref, action, issue, batch}); columns.set(column, rows); seen.add(r.id);
  }
  return columns;
}
const expandedSlotLists = new Set();
function columnSlotStrip(projectId, column, label, rows, supported) {
  const key = `${projectId}:${column}`, count = state => rows.filter(r => r.slot === state).length;
  const busy = count('busy'), queued = count('queued'), idle = count('idle');
  const header = h('div',{class:'lane-load-count'},
    h('strong',{class:busy ? 'has-work' : ''}, supported ? `占槽 ${busy}` : '槽位未上报'),
    supported ? h('span',{},`排队 ${queued} 条运行`) : h('span',{},'需新版后端'),
    idle ? h('span',{},`未占槽 ${idle}`) : null);
  const rank = {busy:0, queued:1, idle:2};
  const entries = [...rows].sort((a,b) => rank[a.slot]-rank[b.slot]);
  const row = r => {
    const slot = {busy:'占槽',queued:'排队',idle:'未占槽'}[r.slot];
    const model = r.model || (r.runtime && r.runtime !== 'builtin' ? 'CLI 默认' : '模型未上报');
    const name = r.model?.split('/').at(-1) || model;
    const reason = r.reason || (r.slot === 'queued' ? '等调度' : r.slot === 'idle' ? '暂未占用模型槽' : '');
    const what = [r.ref,r.action,reason].filter(Boolean).join(' · ');
    const full = `${slot}：${r.agent} · ${r.runtime || '底座未上报'} / ${model}\n${what}${r.issue ? `\n${r.issue.title}` : ''}`;
    const refLink = r.issue ? h('a',{href:`#issue=${encodeURIComponent(r.ref)}`,title:`打开工作项：${r.ref} ${r.issue.title}`},r.ref) : r.ref;
    return h('div',{class:`lane-run ${r.slot}`,title:full},
      h('a',{class:'lane-run-route',href:`#task=${encodeURIComponent(r.id)}`,'aria-label':`查看运行：${full}`},h('b',{},r.agent),h('span',{},(r.slot === 'queued' ? '拟用 ' : '') + name)),
      h('div',{class:'lane-run-step'},h('span',{class:'lane-run-state'},slot),refLink,' · ',r.action,reason ? ` · ${reason}` : ''));
  };
  const extra = entries.length > 2 ? h('details',{class:'lane-run-more',...(expandedSlotLists.has(key)?{open:''}:{}),ontoggle:e=>{
    if (!e.target.isConnected) return; if (e.target.open) expandedSlotLists.add(key); else expandedSlotLists.delete(key);
  }},h('summary',{},`其余 ${entries.length-2} 个任务`),h('div',{class:'lane-run-overflow'},entries.slice(2).map(row))) : null;
  return h('section',{class:'lane-load','aria-label':`${label}槽位`,title:'随当前项目和筛选统计；单位是「运行」不是卡片：一张卡可能同时有执行、经验归纳等多条运行，所以条数不等于列头张数。占槽只计已取得模型槽位的任务。点击运行查看详情。'},header,entries.slice(0,2).map(row),extra);
}
