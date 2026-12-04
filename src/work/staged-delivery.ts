import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Issue, ReviewEvidence } from './model.ts';
import type { Task } from '../types.ts';

// Exact, project-scoped role grants. Never add these targets to a role's global fallback chain.
export const stageTarget = z.object({runtime:z.string().min(1).refine(v=>v!=='builtin'), model:z.string().trim().min(1)});
export const stagePolicy = z.object({strong:stageTarget, alternate:stageTarget, execution:stageTarget, review:stageTarget});
export type StagePolicy = z.infer<typeof stagePolicy>;
export type StageTarget = z.infer<typeof stageTarget>;
export const executionMode=z.enum(['conservative','difficulty','planned']);
export type ExecutionMode=z.infer<typeof executionMode>;
const text = z.string().trim().min(1).max(2400);
const handoffText=z.string().trim().min(1).max(600);
const path=z.string().trim().min(1).max(300).refine(s=>!s.startsWith('/') && !/[\\*?\x00-\x1f]/.test(s) && s.split('/').every(x=>x && x!=='.' && x!=='..'));
const design=z.object({
  prd:handoffText, decision:handoffText,
  steps:z.array(z.object({file:path,change:handoffText})).min(1).max(16),
  checks:z.array(z.object({scenario:handoffText,expected:handoffText})).min(1).max(16),
  openDecisions:z.array(handoffText).max(16),
});
const verdict = z.discriminatedUnion('decision', [
  z.object({decision:z.literal('clarify'),question:text}),
  z.object({decision:z.literal('ready'),difficulty:z.enum(['simple','normal','hard']),highRisk:z.boolean().optional(),reason:text,scope:text,exclude:text,acceptance:text,design:design.optional().catch(undefined)}),
]);
export function readPlan(raw:string|null, mode:ExecutionMode='conservative') {
  try {
    const p=verdict.parse(JSON.parse((raw??'').trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i,'$1')));
    if (mode==='conservative' && p.decision==='ready' && p.highRisk===undefined) return null;
    // 「设计已定才下放」的项目里，复杂单必须有完整设计交接（无未决设计）。缺了就按规划不合格退回重规划，
    // 而不是把没想清楚的单直接丢给执行层——返工大多来自这一步没说清。
    if (mode==='planned' && p.decision==='ready' && p.difficulty==='hard' && (!p.design || p.design.openDecisions.length)) return null;
    return p;
  } catch { return null; }
}
export type StagePlan = Extract<z.infer<typeof verdict>,{decision:'ready'}>;
export interface StagedWork extends ReviewEvidence { policy:StagePolicy; executionMode?:ExecutionMode; lane:'plan'|'execute'|'review'|'delivered'; plan?:StagePlan; planTask?:string; inputKey?:string; reviewAlternate?:StageTarget; /** 连续规划不合格的次数：到上限就停下要人补需求，避免空转烧模型 */ planTries?:number }
export const planFacts = (i:Issue) => JSON.stringify({title:i.title,description:i.description,labels:i.labels,scope:i.scope,checks:i.checks,dependsOn:i.dependsOn,assignee:i.assignee});
export const planKey = (i:Issue) => createHash('sha256').update(planFacts(i)).digest('hex');
export function planSummary(p:StagePlan) {
  const base=`难度：${p.difficulty}（${p.reason}）\n改动范围：${p.scope}\n不改：${p.exclude}\n验收：${p.acceptance}`;
  const d=p.design;
  return d ? [base,`PRD 依据：${d.prd}`,`已定设计：${d.decision}`,...d.steps.map(s=>`实施 ${s.file}：${s.change}`),...d.checks.map(c=>`验证 ${c.scenario} → ${c.expected}`),`待设计决定：${d.openDecisions.join('；')||'无'}`].join('\n') : base;
}
/** Shared by dispatch and rework escalation. Never infer readiness from free-text difficulty/reason. */
export function prefersExecutionModel(f:StagedWork) {
  const p=f.plan;if(!p) return false;
  if(p.difficulty==='hard') return f.executionMode==='planned' && !!p.design && p.design.openDecisions.length===0;
  return ['simple','normal'].includes(p.difficulty) && (f.executionMode==='planned' || f.executionMode==='difficulty' || p.highRisk===false);
}
export function stageRouting(i:Issue|undefined,t:Task): {models:StageTarget[]; reason:string; preferFree?:boolean}|null {
  const f=i?.staged;
  if (!f || !i || t.parentId!==null) return null;
  const {strong,execution,review}=f.policy;
  if(t.source==='api' && t.collaboration?.issueId===i.id && t.collaboration.activity==='独立评审' && t.agent==='code-reviewer') {
    const alt=f.reviewTask && t.id===f.reviewTask ? f.reviewAlternate : undefined;
    if (alt && (alt.runtime!==review.runtime || alt.model!==review.model)) return {models:[review,alt],preferFree:true,reason:'独立 Review：首选主评，繁忙或不可用时使用本项目授权的备用评审模型'};
    return {models:[review],reason:'独立 Review：只使用本项目授权的主评模型'};
  }
  if(t.source!=='issue' || t.issueId!==i.id) return null;
  // 需求理解与规划是质量闸门：只用强模型，忙就排队，不降级到备用模型。
  if(t.agent==='planner' && f.lane==='plan' && f.planTask===t.id) return {models:[strong],reason:'需求理解与规划：只用本项目授权的强模型，忙就排队，不降级'};
  if(t.agent==='developer' && i.assignee===t.agent && f.lane==='execute' && f.plan) {
    const cheap=!i.boost && prefersExecutionModel(f);
    const why=i.boost?'返工升级':f.executionMode==='planned' && f.plan.difficulty==='hard'?(cheap?'复杂 · 设计已定，交执行模型':'复杂 · 尚无完整设计交接'):f.executionMode && f.executionMode!=='conservative'?`只按难度 · ${f.plan.difficulty}`:f.plan.highRisk?'高风险':f.plan.difficulty;
    // 执行层只认项目执行模型：不做「难单回强模型」「排队溢出到别的模型」。
    return {models:[execution],reason:`执行：${why} · 强制使用项目执行模型 · ${f.plan.reason}`};
  }
  return {models:[],reason:'交接已变化，不能运行过期的阶段任务'};
}
