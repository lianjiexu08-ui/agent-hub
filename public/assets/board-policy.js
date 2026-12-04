// Pure rules shared by the scanner's domain model and the read-only board. No RPC or DOM.
export function projectIssueSource(p) {
  const v=p?.sync?.source;
  if (['github','linear','multica','manual'].includes(v)) return v;
  if (v==='both') return p?.linear?'linear':'github';
  return p?.linear?'linear':p?.repo?'github':'manual';
}
export function linearWhoMatches(a,i) {
  if (a.scope==='all') return true;
  const id=i.linear?.assignee?.id;
  return a.scope==='assignees' && typeof id==='string' && !!id && Array.isArray(a.assignees) && a.assignees.some(x=>x?.id===id);
}
export function linearAutoAllowsCard(p,i) {
  const a=p?.linear?.autoRun;
  if (!i.linear || projectIssueSource(p)!=='linear' || p?.linear?.mode==='off' || !['all','assignees'].includes(a?.scope)) return true;
  const states=Array.isArray(a.states)?a.states:['todo'];
  return linearWhoMatches(a,i) && ['backlog','todo','in_progress'].includes(i.status) && states.includes(i.status);
}
// Identify an external follow-up by its requested deliverable. Mentions of a
// production incident in the background of a local fix are insufficient.
export function externalFollowUpReason(card) {
  const title=(card.title ?? '').trim();
  const description=card.description ?? '';
  const divider=description.indexOf('\n---\n');
  const body=divider>=0 && description.startsWith('- **Linear 编号**') ? description.slice(divider+5) : description;
  if (card.scope?.modify?.length || card.scope?.add?.length) return null;
  // Keep negative outcomes (for example, “不再出现同一回归”) while excluding requests not to act remotely.
  const clauses=text=>text.split(/[。；;，,\n]/).filter(s=>!/(?:无需|不需要|禁止|不要|不必|不用|不再|不要求|不涉及)(?:到|在|上|等待|进行)?\s*(?:远端|远程|人工|上线|部署|生产|线上|预发|复测|现场|合并)/.test(s));
  const subject=clauses(title).join('，');
  const localChange=/(?:修复|修正|实现|新增|编写|补充|补齐|增加|编制|维护)(?:本地)?[^，,。；;（）()\n]{0,16}(?:代码|接口|API|单测|单元测试|回归测试|夹具|脚本|runbook|手册|工具|逻辑|缺陷|问题)|(?:本地|本机)(?:需|还要|需要|必须)?(?:开发|修改|修复|实现|补测)/i;
  if (localChange.test(subject) || clauses(body).some(s=>localChange.test(s) && !/已(?:经)?[^，。；\n]{0,8}(?:修复|实现|增加|补齐|新增)|本地开发环境/.test(s))) return null;
  const backfill=/\[回填[^\]]*\]/.test(subject) && /→\s*GitHub\s+(?:dev|main)\b/i.test(subject);
  if (backfill) return '远端分支回填';
  const context=/远端|远程(?:环境|分支|仓库)|GitHub|线上|生产|预发|共享(?:测试)?环境|测试环境|平台回归|当前部署|部署后|上线后/i;
  const verify=/复测|复验|复核|验收|重跑|回归|核对|验证|冒烟|测试一遍|再测/;
  const request=s=>context.test(s) && verify.test(s);
  if (request(subject) && !/(?:修复|实现|新增|开发|迁移脚本|runbook|手册)/i.test(subject)) return '远端环境复测';
  if (/(?:现场回归|环境验收)/.test(subject) && clauses(body).some(s=>context.test(s) && /部署|重跑|授权|操作人/.test(s))) return '远端环境复测';
  // A generic title needs an explicit remote-only obligation in the description.
  if (/^(?:\[[^\]]+\]\s*)*(?:验收补充|验收补齐|复测|复验|补验|回归验证|回归验收|提测跟进|验收跟进)$/.test(subject) && clauses(body).some(request)) return '远端环境复测';
  return null;
}
export function requestsRemoteDelivery(text) {
  const action = /(?:回填|推送(?:到|至)?|合入|合并到|同步到)\s*(?:真实\s*)?(?:GitHub|远程|远端)|(?:需要|需先|必须|请先|等待|等)\s*(?:有权限的人.{0,10})?(?:推送远端|开(?:启)?\s*(?:GitHub\s*)?PR|合并\s*PR\s*#?\d+)|(?:GitHub|远端|远程)\s*(?:dev|分支)?\s*(?:缺少|没有|落后于)\s*(?:本地|本机)/i;
  return text.split(/[。；;\n]/).some(s => action.test(s) && !/(?:不需要|无需|禁止|不要|不必|不用|不应|不再|不得).{0,12}(?:推送|回填|合入|合并|同步|开\s*PR)/i.test(s));
}
