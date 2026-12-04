import type { Issue, LinearAutoRun, Project } from '../../src/work/model.ts';
export function projectIssueSource(p?:Project): 'github'|'linear'|'multica'|'manual';
export function linearWhoMatches(a:LinearAutoRun,i:Issue): boolean;
export function linearAutoAllowsCard(p:Project|undefined,i:Issue): boolean;
export function externalFollowUpReason(card:{title:string;description?:string;scope?:Issue['scope']}):string|null;
export function requestsRemoteDelivery(text:string): boolean;
