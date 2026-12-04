/**
 * 交接记录：每张单现在在等谁、卡住检测与自动恢复、负责人代为决定
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */
import { classify, sameWait, type Facts, type Wait } from "../handoff.ts";
import type { HandoffRow } from "../db.ts";
import type { Task } from '../types.ts';
import { sampleFlowWait } from './board-progress.ts';
import { guardNoNewFix } from './scan-policy.ts';
import { WorkRetro } from "./retro.ts";

import { type Issue, MAX_CYCLES, PHASE_LABEL, TERMINAL, baseOf, deliveryOf, localDeliveryRule, needsLocalVerification, now, reworkCount } from "./core.ts";
export abstract class WorkHandoff extends WorkRetro {
  // ======================= 交接记录：每张单「现在在等谁」 =======================
  /** Recover only identifiable Hub review stops, not arbitrary guard text/user comments. */
  private legacyReviewReason(i:Issue,runs?:Task[]) {
    if (i.localReview || i.staged || !i.seniorSkipped || !i.assignee || i.humanBlock || i.stuck || !i.lifecycleDone || i.status!=='in_review' || i.pr?.state!=='open' || i.pr.local!=='local' || i.pr.guard!=='独立评审没有放行') return;
    const p=this.proj(i.projectId),reviewer=this.settings.guard().reviewer?.agent;
    if (!p || deliveryOf(p).mode!=='local' || !this.leadOf(i) || !reviewer || reviewer===i.assignee || !this.store.getAgent(reviewer)) return;
    const note=this.comments(i.id).findLast(c=>c.author==='system' && c.kind==='system' && /^🔍 资深评审(已经|没有给出明确结论)/.test(c.body));
    if (!note) return;
    if (note.body.startsWith('🔍 资深评审没有给出明确结论') && /429|并发|避让期|排队超时|session_limit_error/i.test(note.body)) return '上次独立评审未运行，等待重新派发';
    const rejection=i.reworkLog?.findLast(e=>e.kind==='senior');
    if (note.body.startsWith('🔍 资深评审已经') && reworkCount(i,'senior')>=2 && rejection?.at && (runs??this.runsOf(i.id)).some(t=>t.agent===i.assignee && t.status==='completed' && t.createdAt>=rejection.at)) return '返工已重新提交，等待核对当前提交和上次修改意见';
  }
  protected facts(i: Issue): Facts {
    const p = this.proj(i.projectId);
    const runs = this.runsOf(i.id);
    const run = runs.find((t) => !TERMINAL.has(t.status));
    const last = runs.at(-1);
    const L = this.leadOf(i);
    const R = this.store.docGet<{ phaseTimeout?: { sla?: Record<string, number> }; retryFailed?: { on?: boolean; times?: number } }>("auto", "rules");
    const qa = this.qa?.runsFor(this.hubKey(i)).find((r) => r.status === "queued" || r.status === "running");
    const quota = !run && last?.status === "failed" && i.status === "todo" ? this.quotaOf(last) : null;
    const legacy=this.legacyReviewReason(i,runs);
    return {
      status: i.status, assignee: i.assignee, phase: i.phase, lifecycleDone: !!i.lifecycleDone, goalPaused: this.goalPaused(i), filesBlockedBy: i.hold?.kind === "files" ? this.fileBlockers(i).map((b) => b.key) : [],
      hold: i.hold ? { kind: i.hold.kind, on: i.hold.on } : null,
      quotaUntil: quota && quota.getTime() > Date.now() ? quota.toISOString() : null,
      depsPending: i.status === "todo" || i.status === "backlog" ? this.depsPending(i).map((d) => this.key(d)) : [],
      run: run ? { agent: run.agent, pending: run.status === "pending" } : null,
      qa: qa ? { id: qa.id, status: qa.status } : null,
      hubOp: this.hubOps.get(i.id)?.at(-1) ?? null,
      lastRun: last ? { status: last.status, error: last.error } : null,
      failStreak: this.failStreak(i, runs), retryLimit: R?.retryFailed?.on === false ? -1 : R?.retryFailed?.times ?? 1, canBoost: this.canBoost(i),
      humanBlock: i.humanBlock?.reason,
      stuck: i.stuck?.reason ?? null,
      pr: i.pr ? { number: i.pr.number, state: i.pr.state, guard: i.pr.guard ?? null, reviewed: !!i.pr.reviewed, local: !!i.pr.local, ciFailing: i.pr.ci?.state === "failing" || i.pr.checks === "failing" } : null,
      externalFollowUp:i.status==='backlog' || i.status==='todo' ? this.outsideLocalWork(i,p) : null,
      stageReview: i.staged?.lane==='review' ? {reason:i.staged.reason??'等待独立 Review',retryAt:i.staged.retryAt} : legacy ? {reason:legacy,recoverLegacy:true} : i.localReview?.reason && !i.seniorSkipped ? {reason:i.localReview.reason,retryAt:i.localReview.retryAt} : undefined,
      seniorSkipped: !!i.seniorSkipped, hasRepo: !!p?.repo && !this.simulate,
      lead: L?.agent ?? null, autoMerge: !!L && (L.mergePolicy === "auto" || !!i.mergeApproved || i.labels.includes("hotfix")), leadAccepts: this.leadAccepts(i), leadAccepted: !!i.leadAccepted,
      // 合并后页面验收：负责人验收的项目要等它通过；其余项目只在上一次被（重启）取消、没人再等结果时补做
      needPageQa: i.status === "in_review" && i.pr?.local === "local" && i.pr.state === "merged" && !i.leadAccepted && !qa && !this.pageQaSkipped(i)
        && (L?.acceptance === "lead" ? this.lastPageQa(i) !== "passed" : this.qa?.runsFor(this.hubKey(i)).find((r) => r.trigger === "post-merge")?.status === "cancelled"),
      prRetried: reworkCount(i, "no-pr") >= 1,
      sla: { understand: 15, plan: 15, do: 45, test: 30, review: 20, ...R?.phaseTimeout?.sla },
      humanWaitMin: L ? L.humanWaitMin ?? 30 : 0,
      paused: !!this.settings.get().paused,
      preparing: this.preparing.has(i.id),
    };
  }
  /**
   * 重新判定这张单在等谁；和当前记录不是同一次交接就记一条新的。
   * 孤儿判定只在巡检时落记录：平时保存瞬间看到的「没人负责」多半是两步之间的过渡。
   */
  protected track(issueId: number, periodic = false): { h: HandoffRow; w: Wait } | null {
    const i = this.getIssue(issueId);
    if (!i) return null;
    const w = classify(this.facts(i));
    const open = this.store.handoffOpen(issueId);
    if (open && sameWait(open,w)) {
      // Refresh the explanation without resetting the stage clock. Only an explicit
      // retry instant may move the check deadline; never overwrite a claimed lease.
      const at=w.code==='stage-review' && !open.handled ? (i.staged ?? i.localReview)?.retryAt : undefined;
      const retry=at && (!open.due || at>open.due)?at:undefined;
      if(open.reason!==w.reason || retry) {
        this.store.handoffPatch(open.id,{reason:w.reason,...(retry?{due:retry}:{})});this.waitCache=null;
        return {h:{...open,reason:w.reason,due:retry ?? open.due},w};
      }
      return {h:open,w};
    }
    if (w.code === "closed") { if (open) { this.store.handoffClose(issueId, "closed"); this.waitCache = null; this.emit("issue"); } return null; }
    if (w.orphan && !periodic) return open ? { h: open, w } : null;
    const h = this.store.handoffPush(issueId, { to: w.to, owner: w.owner, code: w.code, reason: w.reason, due: w.dueMin != null ? new Date(Date.now() + w.dueMin * 60_000).toISOString() : null, rescue: w.rescue ?? null });
    this.waitCache = null;
    // 球刚转到人手里（之前不是在等人、或等的是别的事）：通知一次。之后同一件事不再发
    if (w.to === "human" && !(open?.to === "human" && open.code === w.code)) this.notifyHumanWait(issueId, w.code, w.reason);
    return { h, w };
  }
  /**
   * 巡检：逐张核对未结束的工作项。到期限还没结果、且记录里写了该怎么接着推的，推一步；
   * 一小时内已经救过两次还卡住，就交给人并写明原因。只看状态，不调模型（交给负责人决定的那一步除外）。
   */
  private followupBusy = false;
  private async followup(i: Issue, h: HandoffRow, agent: string) {
    // 先持久化下次期限，防止重叠巡检或重启重复派核查；不替换原交接，不打断正在跑的评审/验收。
    this.store.handoffPatch(h.id, { due: new Date(Date.now() + 30 * 60000).toISOString() });
    this.waitCache = null;
    this.addComment(i.id, "system", "system", `等待超时，已请 ${agent} 核查：${h.reason}（不重复派单）`);
    const recent = this.comments(i.id).slice(-5).map(c => c.body.slice(0, 400)).join("\n");
    const r = await this.runtime.callAgent(agent, `只读跟进 ${this.key(i)}「${i.title}」。当前：${h.reason}；从 ${h.at} 起等待。记录：\n${recent}\n给出已有进展和下一步，不改工作项、不启动运行、不跳过验收。没有证据时明确说未知。`, { timeoutMs: 120000, priority: 1, collaboration: { issueId: i.id, activity: "超时跟进" } });
    if (this.store.handoffOpen(i.id)?.id !== h.id) return;
    this.addComment(i.id, agent, "lead", `超时跟进：${r.status === "completed" ? (r.result || "未返回说明").slice(-1200) : "核查未完成，下次巡检重查"}`);
    this.emit("issue");
  }
  private watchFlights=new Map<number,'lead'|'review'|'other'>();
  async watch(act = true, background = false): Promise<number> {
    // Timer dispatches bounded work without awaiting model I/O. Manual/test callers may wait for outcomes.
    if (this.settings.get().paused || this.pauseStarts || this.memoryLow()) act = false;
    let acted = 0;
    const items=this.issues();
    const due:HandoffRow[]=[],jobs:Promise<void>[]=act?this.recoverFinishedReviews(items):[];
    acted+=jobs.length;
    this.reading(()=>{for (const x of items) {
      if ((x.status === "done" || x.status === "canceled") && !this.waitOf(x.id)) continue;
      const t = this.track(x.id, true);
      if (act && t?.h.due && Date.parse(t.h.due)<=Date.now() && sameWait(t.h,t.w)) due.push(t.h);
    }});
    const active=this.store.activeCollaborations();
    const occupied=(activity:string,k:'lead'|'review'|'other')=>new Set([...active.filter(r=>r.activity===activity).map(r=>r.issueId),...[...this.watchFlights].filter(([,v])=>v===k).map(([id])=>id)]);
    const lanes={lead:occupied('负责人决策','lead'),review:occupied('独立评审','review'),other:occupied('','other')};
    for(const h of due.sort((a,b)=>a.due!.localeCompare(b.due!) || a.id-b.id)) {
      const id=h.issueId,x=this.getIssue(id);if(!x || this.watchFlights.has(id)) continue;
      if (!h.rescue) {
        if (this.followupBusy || !(h.to==='qa' || (h.to==='hub' && h.code!=='hub-lead-decide'))) continue;
        const lead=this.leadOf(x);if(!lead || !this.store.getAgent(lead.agent)) continue;
        this.followupBusy=true;acted++;
        jobs.push(this.followup(x,h,lead.agent).catch(()=>{this.addComment(id,'system','system','负责人跟进未完成，下次到期重查');}).finally(()=>{this.followupBusy=false;}));continue;
      }
      const k=h.rescue==='lead'?'lead':h.code==='stage-review'?'review':'other';
      const adopted=x.staged?.reviewTask ?? x.localReview?.reviewTask;
      const reattach=k==='review' && active.some(r=>r.id===adopted && r.issueId===id && r.activity==='独立评审');
      if (lanes.lead.has(id) || (lanes.review.has(id) && !reattach) || (!reattach && lanes[k].size>=2) || (k==='other' && h.handled)) continue;
      const fresh=this.track(id,true);if(!fresh || fresh.h.id!==h.id || !fresh.h.due || Date.parse(fresh.h.due)>Date.now() || !sameWait(h,fresh.w)) continue;
      this.watchFlights.set(id,k);lanes[k].add(id);
      this.store.handoffPatch(h.id,{handled:1,...(k==='other'?{}:{due:new Date(Date.now()+45*60_000).toISOString()})});acted++;
      jobs.push(this.rescue(x,h).catch(err=>{this.addComment(id,'system','system',`🧭 自动恢复失败：${(err as Error).message}`);return false;}).then(ok=>{
        const open=this.store.handoffOpen(id);
        if (!ok && open?.id===h.id && open.handled) this.store.handoffPatch(h.id,{handled:0,due:new Date(Date.now()+5*60_000).toISOString()});
      }).finally(()=>{this.watchFlights.delete(id);this.waitCache=null;}));
    }
    if(!background) await Promise.all(jobs);
    this.waitCache = null;
    if (act) this.reading(()=>sampleFlowWait(this.store,this.projectsRaw().map(p=>p.id),this.issues(),this.store.activeIssueIds(true),this.store.handoffsOpen()));
    return acted;
  }
  /**
   * 重启后：没人负责的单立刻接着推，不等 3 分钟的孤儿期限——刚启动时看到的没人负责不是两步之间的过渡，是被重启打断了。
   * 走和巡检一样的恢复（rescue），但记为「resumed」，不算进一小时两次的恢复上限：重启不是这张单自己的问题。
   * 接着跑的错开几秒，免得同时拉起一堆进程。在接好验收队列之后调用（补做页面验收要用到它）。返回推了几张
   */
  resumeAfterRestart(): number {
    if (this.settings.get().paused) return 0; // 暂停流转：继续时由巡检按交接记录接着推
    // QA and CLI adoption are installed synchronously by the bootstrap before this callback runs.
    setImmediate(()=>{if(!this.pauseStarts && !this.cfg().paused && !this.memoryLow()) this.recoverFinishedReviews(this.issues());});
    let n = 0;
    for (const x of this.issues()) {
      if (x.status === "done" || x.status === "canceled") continue;
      const t = this.track(x.id, true);
      // 旧进程可能在认领和延迟回调之间退出。启动时重新判定仍是孤儿才重接。
      if (!t?.w.orphan || !t.h.rescue) continue;
      this.store.handoffPatch(t.h.id, { handled: 1 });
      const h = t.h, delay = h.rescue === "start" ? 3000 + n * 4000 : 1000 + n * 500;
      n++;
      setTimeout(() => {
        const cur = this.getIssue(x.id);
        const latest = cur && this.track(cur.id, true);
        if (cur && latest?.h.id === h.id && latest.w.orphan) void this.rescue(cur, h, true).catch((e) => this.addComment(x.id, "system", "system", `🧭 重启后恢复失败：${(e as Error).message}`));
      }, delay);
    }
    this.waitCache = null;
    return n;
  }
  protected async rescue(i: Issue, h: HandoffRow, afterRestart = false): Promise<boolean> {
    const key = this.key(i);
    if (h.code==='stage-review' && h.rescue==='deliver') {
      if (i.pr?.guard) {
        const reason=this.legacyReviewReason(i);if(!reason || i.pr.ci?.state==='failing' || i.pr.checks==='failing') return false;
        i.localReview={reason};i.pr.guard=null;i.seniorSkipped=false;i.pr.reviewed=false;this.save(i);
      }
      this.store.handoffClose(i.id,'review-retry');this.waitCache=null;
      await this.afterDeliver(i);return true;
    }
    if (h.rescue === "lead") return this.leadDecide(i, h);
    const recent = afterRestart ? 0 : this.store.handoffList(i.id, 40).filter((r) => r.outcome === "rescued" && Date.now() - Date.parse(r.at) < 60 * 60_000).length;
    if (recent >= 2) {
      // 先自动升级模型再试一轮：升级过仍然卡住才设卡、交负责人，不让「卡住」在没换过模型的情况下就转给人
      if (this.canBoost(i) && this.boost(i, `一小时内自动恢复 ${recent} 次仍然卡住：${h.reason}`)) {
        this.save(i);
        this.addComment(i.id, "system", "system", `🧭 一小时内已经自动恢复 ${recent} 次，仍然卡住（${h.reason}）。已升级模型再试一轮，不转给人`);
        this.waitCache = null;
        return false;
      }
      i.stuck = { at: now(), reason: h.reason };
      this.save(i);
      this.addComment(i.id, "system", "system", `🧭 一小时内已经自动恢复 ${recent} 次，仍然卡住（${h.reason}）。${this.leadOf(i) ? "交给项目负责人决定" : "交给你"}`);
      this.notify.push("review", `${key} 卡住了，需要你处理`, `${i.title}：${h.reason}。已自动恢复 ${recent} 次仍未解决。`, key);
      this.emit("issue");
      return true;
    }
    // No launched task is not a rescue. Keep budget/dependency deferrals out of the rescue limit.
    if (h.rescue === 'retry') {
      if (!await this.retryFailed(key)) return false;
      if (this.store.handoffOpen(i.id)?.id===h.id) this.store.handoffClose(i.id,afterRestart?'resumed':'rescued');
      this.waitCache=null;return true;
    }
    // 结束这条记录：推了之后还是没人负责，下一轮巡检会重新记一条，再到期就是第二次恢复（一小时内两次封顶）
    this.store.handoffClose(i.id, afterRestart ? "resumed" : "rescued");
    this.waitCache = null;
    const what = afterRestart ? `Hub 重启打断了：${h.reason}` : h.reason;
    if (h.rescue === "pr") return this.missingPr(i);
    if (h.rescue === "lead-accept") { this.addComment(i.id, "system", "system", `🧭 ${what}，补做一次`); await this.leadAccept(i, afterRestart ? "重启后补做" : "巡检补做"); return true; }
    if (h.rescue === "page-qa") { this.addComment(i.id, "system", "system", `🧭 ${what}，补做页面验收`); this.postMergeQa(i.id); return true; }
    if (h.rescue === "deliver") { this.addComment(i.id, "system", "system", `🧭 ${what}，重新进行`); await this.afterDeliver(i); return true; }
    if (h.rescue === "start") {
      if (!i.assignee || this.activeRun(i.id)) return false;
      // 生命周期已经走完，只是交付收尾（审核、合并）被打断：补做收尾，而不是打回待办
      if (i.lifecycleDone && i.status !== "todo") {
        this.addComment(i.id, "system", "system", `🧭 ${afterRestart ? "Hub 重启时" : ""}交付收尾还没处理完，重新进行审核`);
        i.status = "in_review"; i.phase = null; this.save(i); await this.afterDeliver(i); return true;
      }
      this.addComment(i.id, "system", "system", afterRestart ? `🧭 Hub 重启，「${PHASE_LABEL[i.phase ?? "do"] ?? "当前阶段"}」接着做（保留之前的对话，不重做）` : `🧭 ${h.reason}，接着推进`);
      const act = i.phases.findLast((r) => r.result === "active");
      if (act?.phase === "test") { act.result = "cancelled"; act.endedAt = now(); act.note = "验收中断，重新提交后重跑"; this.enterPhase(i, "do"); i.retest = true; }
      if (i.hold?.kind === "restart") i.hold = null;
      // 显示待审核但生命周期没走完：回到待办接着做（名额满时排队，startQueued 只放行待办）
      if (i.status === "in_review" && !i.lifecycleDone) { i.status = "todo"; i.resumeFrom ??= act?.phase ?? "do"; }
      this.save(i);
      await this.startRun(i, "巡检", { resume: i.status === "in_progress" && !!i.phase });
      return true;
    }
    return false;
  }
  protected async leadDecide(i: Issue, h: HandoffRow): Promise<boolean> {
    const L = this.leadOf(i), p = this.proj(i.projectId);
    if (!L || !p || !this.store.getAgent(L.agent)) return false;
    const asked = (this.leadAsked.get(i.id) ?? []).filter((t) => Date.now() - t < 3600_000);
    if (asked.length >= 3) {
      // 留着这条记录，之后的巡检再看：过了这一小时会再问一次
      this.store.handoffPatch(h.id, { handled: 0, due:new Date(asked[0]+3600_000).toISOString() });
      if (asked.length === 3) { asked.push(Date.now()); this.leadAsked.set(i.id, asked); this.addComment(i.id, "system", "system", `🧭 一小时内已经请负责人决定了 3 次，问题还在（${h.reason}）。先停一停，一小时后再交给它`); }
      return false;
    }
    asked.push(Date.now());
    this.leadAsked.set(i.id, asked);
    const key = this.key(i);
    const mins = Math.round((Date.now() - Date.parse(h.at)) / 60000);
    const review=i.localReview ?? i.staged;
    // 护栏是「同一提交没有新修复」时，退回只是把同一份代码重排进队列：允许放行，不给退回，否则会无限循环
    const noProgressGuard = h.code === "guard-other" && guardNoNewFix(i.pr?.guard) && i.pr?.state === "open";
    const canMerge = (!(review && !review.reviewedSha) || noProgressGuard) && (h.code === "guard-size" || h.code === "guard-other" || h.code === "merge") && i.pr?.state === "open";
    const canReturn = h.code.startsWith("guard-") && !!i.assignee && !noProgressGuard;
    // 3 轮用完：重试会立刻再失败，能选的是「再给一轮」（最多追加 2 轮）
    const roundsOut = h.code === "run-failed" && /轮仍未通过/.test(h.reason);
    const canMore = roundsOut && !!i.assignee && (i.extraCycles ?? 0) < 2;
    // 没 PR：分支相对主干一点改动都没有（需求已在别处交付、是重复单），重试只会再开不出 PR，给「关闭」不给「重试」；
    // 有改动但负责人已经让重试过 2 次还是没 PR，也不再重试，交给人（12-02 OPS-490 负责人连选了 15 次重试）
    const empty = h.code === "no-pr" && i.assignee && this.workspace.enabledFor(p, this.store.getAgent(i.assignee) ?? undefined)
      ? await this.workspace.noDiff(p, this.hubKey(i)).then((d) => (d && d.clean && d.ahead === 0 ? d : null)).catch(() => null) : null;
    const leadRetries = (i.reworkLog ?? []).filter((e) => e.kind === "no-pr" && e.reset && e.by === L.agent).length;
    const eligibleForCoverage = (x: Issue) => deliveryOf(p).mode === "local" && x.status === "in_review" && x.lifecycleDone && this.pageQaSkipped(x) && x.pr?.local === "local" && x.pr.state === "open" && x.pr.files === 0 && x.pr.checks === "passing" && !["failing", "pending", "unknown"].includes(x.pr.ci?.state ?? "") && (!x.pr.guard || x.pr.guard === "独立评审没有放行") && !this.activeRun(x.id);
    const covered = eligibleForCoverage(i) ? await this.workspace.localCoverage(p, this.hubKey(i)) : null;
    const canClose = !!empty;
    const canRetry = ["stuck", "run-failed", "no-pr", "stopped"].includes(h.code) && !!i.assignee && !roundsOut && !(h.code === "no-pr" && (empty || leadRetries >= 2));
    // 全流程无人值守：有可执行的选项就不给「等人」（负责人拿不准时会一律选它，最后还是落到人身上）
    const actionable = [canMerge ? "合并" : "", canReturn ? "退回" : "", canRetry ? "重试" : "", canMore ? "再给一轮" : "", canClose ? "关闭" : ""].filter(Boolean);
    const choices = [...actionable, ...(covered ? ["本地已覆盖"] : []), "阻塞"]; // 只有负责人明确说明缺少的外部条件时才升级给人，不以失败或超时自动阻塞。
    this.addComment(i.id, "system", "system", `🧭 ${h.reason.replace(/^交给负责人决定：/, "")}。交给 ${L.agent} 决定`);
    this.emit("issue");
    const dir = this.workspace.enabledFor(p, this.store.getAgent(i.assignee ?? "") ?? undefined) ? this.workspace.dir(p, this.hubKey(i)) : null;
    const recent = this.comments(i.id).slice(-8).map((c) => `[${c.author}] ${c.body.slice(0, 600)}`).join("\n\n");
    const input = [
      localDeliveryRule(p),
      `你是项目「${p.name}」的负责人。${key}「${i.title}」停住了：${h.reason.replace(/^交给负责人决定：/, "")}。由你决定下一步。`,
      covered ? `本地基线 ${covered.base}@${covered.target} 已包含工作分支 ${covered.head}，工作区干净。零 diff 不证明需求已完成。只读核验需求逐项对应的本地文件和在该基线通过的测试；若均有证据，写明文件、测试结果及完整目标 SHA ${covered.target}，最后一行「决定：本地已覆盖」。无证据不要选，不得用远端 PR 代替。` : "",
      i.pr ? `${i.pr.local === "local" ? "本地交付" : `PR #${i.pr.number}`} （分支 ${i.pr.branch}）。${dir ? `代码在 ${dir}，用 \`git -C ${dir} diff origin/${baseOf(p)}...HEAD --stat\` 看改动范围，需要时再看具体文件。` : ""}只读，不要修改、提交或推送。` : "",
      noProgressGuard ? `注意：这张单的护栏是「独立评审已退回，同一提交没有新的修复可复核」（提交 ${i.guardSha?.slice(0,7)}）。退回只会把同一份代码重新排一遍队，所以这一轮没有「退回」选项。请核实当前提交是否真的解决了评审意见：解决了就放行合并；确实还缺必须的修复，选「阻塞」并写清楚缺什么。` : "",
      `需求与验收标准：\n${i.description.slice(0, 3000)}`,
      (() => { const dv = deliveryOf(p); const ci = i.pr?.ci; return `这个项目的合并门禁：${dv.mode === "local" || dv.ci === "local" ? `只用本地验证（${dv.testCmd || "按项目验收项核验"}），GitHub CI 不作为门禁` : "GitHub CI（跑不起来时有本地验证命令就改用本地验证）"}。${ci ? `当前结果：${ci.source === "local" ? "本地验证" : "GitHub CI"} ${ci.state === "passing" ? "通过" : ci.state}${ci.sha ? `（提交 ${ci.sha.slice(0, 7)}）` : ""}。` : ""}判断能否合并时以门禁为准；验收标准里另有对 CI 的要求时，单独说明。`; })(),
      `最近的记录：\n${recent}`,
      `可选的决定：${choices.map((c) => `「${c}」`).join("、")}。${choices.includes("再给一轮") ? "\n- 再给一轮：3 轮已用完；离通过已经很近（只差一两条、方向是对的）时追加一轮，从现在的代码接着改，不从头来。写清这一轮只需要解决什么。" : ""}\n- 合并：你确认这次改动符合需求、风险可接受，代替人放行（测试和 CI 仍然必须通过）。\n- 退回：有必须修改的问题，写清楚要改什么，交回开发。\n- 重试：问题是偶发的或已经解除，让智能体从中断处接着做。${canClose ? `\n- 关闭：分支相对主干没有任何改动（${empty!.base} 之后 0 个提交、工作区干净），开不出 PR。需求已经由别的单交付、这是重复单、或本来就不用改代码时选它，写清楚由哪张单 / 哪个提交交付，按无代码交付完成。还需要改代码的选「退回」并写清要改什么。` : ""}`,
      `仅当已有证据表明需要授权或必须由人执行的外部操作时选「阻塞」，在最后一行之前具体写明原因和人工动作。评审、排队、临时故障不要转给人。必须在这些选项里选一个；拿不准时选风险最小的那个（能重试先重试，其次退回，最后才合并）。最后一行必须是「决定：${choices.join(" / ")}」之一，例如「决定：${choices[0]}」。`,
    ].filter(Boolean).join("\n\n");
    const r = await this.op(i.id, "lead-decide", () => this.runtime.callAgent(L.agent, input, { timeoutMs: 20 * 60_000, priority: 1, collaboration: { issueId: i.id, activity: "负责人决策" } }).catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message })));
    const text = (r.result ?? "").trim();
    const said = /决定[:：]\s*(合并|退回|重试|再给一轮|关闭|本地已覆盖|阻塞|等人)/.exec(text.split("\n").filter((l) => l.trim()).at(-1) ?? "")?.[1];
    // 没给出能执行的决定：按保守默认（重试 → 退回），不交给人；只有「合并」可选时不替它合并，下次巡检再问
    const fallback = choices.includes("重试") ? "重试" : choices.includes("再给一轮") ? "再给一轮" : choices.includes("退回") ? "退回" : undefined;
    const blockReason = text.split("\n").slice(0, -1).join("\n").trim().slice(-1500);
    const remoteBlock = said === "阻塞" && deliveryOf(p).mode === "local" && needsLocalVerification(blockReason);
    const invalidCoverage = said === "本地已覆盖" && (!covered || r.status !== "completed" || !blockReason.includes(covered.target));
    const pick = r.status!=='completed' || remoteBlock || invalidCoverage ? undefined : said && choices.includes(said) && (said !== "阻塞" || (r.status === "completed" && blockReason)) ? said : fallback;
    const cur = this.getIssue(i.id)!;
    // 等负责人的这段时间里人已经处理了（状态变了）：不再动
    const now0 = classify(this.facts(cur));
    if (now0.code !== h.code || now0.rescue !== "lead") { this.addComment(cur.id, "system", "system", "🧭 负责人给出决定前这张单已经有了新进展，决定作废"); return false; }
    if (!pick) {
      // 只剩「合并」可选、负责人又没放行：不替它合并，也不交给人；下次巡检再问一次
      if (remoteBlock) this.addComment(cur.id, "system", "system", localDeliveryRule(p));
      this.addComment(cur.id, L.agent, "lead", `🧭 负责人没有给出「${choices.join(" / ")}」的决定（${(r as { error?: string }).error ?? "最后一行不是「决定：…」"}），下次巡检再看\n\n${text.slice(-2000)}`);
      const open = this.store.handoffOpen(i.id);
      if (open?.code === h.code && open.rescue === "lead") { this.store.handoffPatch(open.id, { handled: 0, due: new Date(Date.now() + 5 * 60000).toISOString() }); this.waitCache = null; }
      this.leadLog(p, `${key} 负责人没有给出可执行的决定，下次巡检再看`);
      return true;
    }
    const byDefault = pick !== said;
    this.leadLog(p, `${key} 等人 ${mins} 分钟无回应，代为决定：${pick}${byDefault ? "（负责人没给出可执行的决定，按默认）" : ""}`);
    this.addComment(cur.id, L.agent, "lead", `🧭 代为决定：${pick}${byDefault ? `（负责人没给出可执行的决定${r.status !== "completed" ? `：${((r as { error?: string }).error ?? "").slice(0, 120)}` : ""}，按默认处理）` : ""}\n\n${text.slice(-4000)}`);
    cur.stuck = null;
    if (pick === "本地已覆盖" && covered) {
      const latest = eligibleForCoverage(cur) ? await this.workspace.localCoverage(p, this.hubKey(cur)) : null;
      const fresh = this.getIssue(cur.id);
      if (!latest || latest.target !== covered.target || latest.head !== covered.head || !fresh || fresh.updatedAt !== cur.updatedAt || !eligibleForCoverage(fresh)) {
        this.addComment(cur.id, "system", "system", "本地核验期间工作项或分支已变化，保留当前状态，不结单"); return false;
      }
      // 这是已经存在于基线的改动，不伪造一次 PR 合并或发布记录。
      fresh.pr = null; fresh.stuck = null;
      await this.closeNoCode(fresh, latest, `负责人已验收本地 ${latest.base}@${latest.target}，工作分支 ${latest.head} 已包含，不重复合并。\n${blockReason}`);
    } else if (pick === "阻塞") {
      cur.humanBlock = { at: now(), reason: blockReason };
      this.save(cur); this.track(cur.id); this.emit("issue");
    } else if (pick === "合并") {
      cur.mergeApproved = { by: L.agent, at: now() };
      if (cur.pr) { cur.pr.guard = null; cur.pr.reviewed = false; }
      cur.seniorSkipped = false;
      this.save(cur);
      await this.afterDeliver(cur);
    } else if (pick === "退回") {
      if (cur.pr) cur.pr.guard = null;
      cur.status = "todo"; cur.lifecycleDone = false; cur.resumeFrom = "do";
      this.save(cur);
      await this.syncStatusRemote(cur).catch(() => []);
      await this.startRun(this.getIssue(cur.id)!, L.agent);
    } else if (pick === "关闭" && empty) {
      this.save(cur);
      await this.closeNoCode(cur, empty, `🧭 负责人判定这张单不需要再提交代码，按无代码交付完成：\n\n${text.split("\n").filter((l) => l.trim() && !/^决定[:：]/.test(l.trim())).slice(-6).join("\n").slice(0, 1500)}`);
    } else if (pick === "再给一轮") {
      cur.extraCycles = (cur.extraCycles ?? 0) + 1;
      cur.status = "todo"; cur.lifecycleDone = false; cur.resumeFrom = null; cur.phase = null;
      this.save(cur);
      this.addComment(cur.id, "system", "system", `🧭 负责人追加一轮（共 ${MAX_CYCLES + cur.extraCycles} 轮），从现在的代码接着改`);
      await this.startRun(this.getIssue(cur.id)!, L.agent);
    } else if (h.code === "no-pr") {
      // 代码没提交成 PR：重新审核没用（审核结论还是「没 PR」），要退回执行让开发重新汇报、由 Hub 提交
      cur.reworkLog = [...(cur.reworkLog ?? []), { kind: "no-pr", at: now(), by: L.agent, reset: true }];
      this.save(cur);
      await this.missingPr(this.getIssue(cur.id)!);
    } else {
      this.save(cur);
      if (cur.status === "in_review" && cur.lifecycleDone) await this.afterDeliver(cur);
      else await this.startRun(this.getIssue(cur.id)!, L.agent);
    }
    return true;
  }
  /**
   * 补验用完仍有用例没验完（没发现缺陷）：交给项目负责人裁定「放行」还是「退回」，不交给人。
   * 常见是这台机器上就验不了的标准（要真实批次数据、要线上环境），补验多少次都一样。
   * 负责人没给出结论时按「放行」：没发现缺陷，后面还有评审和合并后的页面验收。
   */
  protected async leadJudgeUnverified(i: Issue, runId: string, note: string, stage: "合并前检查" | "合并后页面验收"): Promise<{ pick: "放行" | "退回"; reason: string; byDefault: boolean }> {
    const L = this.leadOf(i), p = this.proj(i.projectId);
    const key = this.key(i);
    if (!L || !p || !this.store.getAgent(L.agent)) {
      this.addComment(i.id, "system", "system", `◌ ${stage}补验后仍有用例没验完（没发现缺陷），项目没有可用的负责人智能体，按没发现缺陷放行`);
      return { pick: "放行", reason: "项目没有负责人智能体，按没发现缺陷放行", byDefault: true };
    }
    this.addComment(i.id, "system", "system", `◌ ${stage}补验后仍有用例没验完（没发现缺陷）：${note.slice(0, 300)}\n交给 ${L.agent} 裁定放行还是退回`);
    this.emit("issue");
    const dir = this.workspace.enabledFor(p, this.store.getAgent(i.assignee ?? "") ?? undefined) ? this.workspace.dir(p, this.hubKey(i)) : null;
    const input = [
      localDeliveryRule(p),
      `你是项目「${p.name}」的负责人。${key}「${i.title}」的${stage}补验了 2 次，没有发现缺陷，但下面这些用例仍然没验完。没有人会接手，由你裁定。`,
      `验收记录：\n${(this.qa?.failureReport?.(runId, this.shotDir) ?? note).slice(0, 6000)}`,
      `需求与验收标准：\n${i.description.slice(0, 3000)}`,
      dir ? `代码在 ${dir}，可以只读查看（不要修改、提交）。` : "",
      `最近的记录：\n${this.comments(i.id).slice(-6).map((c) => `[${c.author}] ${c.body.slice(0, 500)}`).join("\n\n")}`,
      [
        "可选的决定：",
        deliveryOf(p).mode==='local' ? '- 放行：本地实现及本地验证证据充分时，写明已验证的范围；仅远端环境可验证的部分在原单标为未验证，交由人工提测。' : "- 放行：这几条在当前环境确实验不了（要真实批次数据、线上环境、人工签字等），已有证据（同型回归、单测、代码）足以说明改动是对的。写清放行依据，以及这条标准后面由哪一步验证（合并后页面验收 / 上线后的定时任务 / 下一张单）。",
        "- 退回：开发还能做点什么让它变得可验（补回放夹具、补测试、补证据），或者你从证据里看出了没被报出来的问题。写清楚具体要做什么，开发会照着改。",
        "不要选两次都会卡在同一处的做法：如果退回后开发也拿不到所需的数据，就应该放行并写明后续怎么验。",
        "最后一行必须是「决定：放行」或「决定：退回」。",
      ].join("\n"),
    ].filter(Boolean).join("\n\n");
    const r = await this.op(i.id, "lead-decide", () => this.runtime.callAgent(L.agent, input, { timeoutMs: 20 * 60_000, priority: 1, collaboration: { issueId: i.id, activity: "验收裁定" } })
      .catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message })));
    const text = (r.result ?? "").trim();
    const lines = text.split("\n").filter((l) => l.trim());
    const said = /决定[:：]\s*(放行|退回)/.exec(lines.at(-1) ?? "")?.[1] as "放行" | "退回" | undefined;
    const reason = (said ? lines.slice(0, -1) : lines).join("\n").trim().slice(-3000) || (r as { error?: string }).error || "（没有说明）";
    const pick = said ?? "放行";
    this.leadLog(p, `${key} ${stage}没验完的用例：${pick}${said ? "" : "（负责人没给出结论，按没发现缺陷放行）"}`);
    this.addComment(i.id, L.agent, "lead", `🧭 ${stage}没验完的用例：${pick}${said ? "" : "（没给出明确结论，按没发现缺陷放行）"}\n\n${reason}`);
    return { pick, reason, byDefault: !said };
  }
  /**
   * 验收里有标准依赖别的工作项才能验（tester 报了 depends_on）：挂到那张单上。
   * 那张单的智能体在输入里看到这条待办，拿到数据后重跑；它交付后 Hub 回头在这张单上留言（见 releaseDependents）。
   * 同一张单的同一条标准只挂一次
   */
  protected linkFollowUps(srcId: number, runId: string, list: { title: string; dependsOn: string; note: string }[]) {
    const src = this.getIssue(srcId);
    if (!src) return;
    const byDep = new Map<number, typeof list>();
    for (const x of list) {
      let dep: Issue | undefined;
      try { dep = this.find(x.dependsOn); } catch { continue; }
      if (dep.id === src.id) continue;
      byDep.set(dep.id, [...(byDep.get(dep.id) ?? []), x]);
    }
    for (const [depId, xs] of byDep) {
      const dep = this.getIssue(depId)!;
      const have = new Set((dep.followUps ?? []).filter((f) => f.fromId === src.id).map((f) => f.title));
      const fresh = xs.filter((x) => !have.has(x.title));
      if (!fresh.length) continue;
      dep.followUps = [...(dep.followUps ?? []), ...fresh.map((x) => ({ fromId: src.id, title: x.title, note: x.note.slice(0, 1500), runId, at: now() }))];
      this.save(dep);
      this.addComment(dep.id, "system", "system", `📌 ${this.key(src)} 有 ${fresh.length} 条验收标准要用这张单取回的数据才能验证，挂到这里：\n${fresh.map((x) => `- 「${x.title}」`).join("\n")}\n这张单拿到数据后，用它重跑 ${this.key(src)} 的这几条，结果写到 ${this.key(src)} 上。`);
      this.addComment(src.id, "system", "system", `📌 ${fresh.length} 条验收标准依赖 ${this.key(dep)} 取回的数据，这次没有验，已挂到 ${this.key(dep)} 上，数据回来后由它重跑：\n${fresh.map((x) => `- 「${x.title}」`).join("\n")}`, null);
    }
  }
  /**
   * 智能体需要别人拍板时（谁来决定、能不能放行、数据从哪来…）：当场交给项目负责人答复，答复回到同一次运行。
   * 全流程无人：负责人必须给出可执行的决定；它自己也拿不准时选最保守、不阻塞的做法并写明假设。
   */
  async askLead(i: Issue, question: string, asker: string, runId: string | null = null): Promise<string> {
    const p = this.proj(i.projectId);
    const L = this.leadOf(i);
    if (!p || !L || !this.store.getAgent(L.agent))
      return "这个项目没有负责人智能体。按最保守、不阻塞流程的做法自行决定，把假设写进 comment_issue，然后继续。";
    const key = this.key(i);
    this.addComment(i.id, asker, "agent", `❓ 请负责人决定：${question.slice(0, 1500)}`, runId);
    this.emit("issue");
    const recent = this.comments(i.id).filter((c) => c.kind !== "system").slice(-8).map((c) => `[${c.author}] ${c.body.slice(0, 800)}`).join("\n\n");
    const input = [
      localDeliveryRule(p),
      `你是项目「${p.name}」的负责人。${asker} 在做 ${key}「${i.title}」时需要你拍板：`,
      question,
      `需求与验收标准：\n${i.description.slice(0, 3000)}`,
      `最近的记录：\n${recent}`,
      [
        "全流程没有人参与，你的答复就是最终决定，它会直接交回给开发接着做。要求：",
        "- 给出明确、可执行的决定，覆盖之前任何让它「等」的指示（例如「没有新样本不要送验」这类）。",
        deliveryOf(p).mode==='local' ? '- 需要远端部署或人到环境复测时，在原单记录提测要点；本地能复现的缺陷和测试缺口仍由开发处理。' : "- 拿不准时选最保守、不阻塞流程的做法，写明假设；需要外部数据 / 账号 / 环境才能验证的，不要让它等——说明先做到哪一步、剩下的怎么交给验收（本机验不了的标准不拦验收）或挂到哪张单上。",
        "- 不要回答「等人」「请人确认」：没有人会回复。",
      ].join("\n"),
    ].join("\n\n");
    const r = await this.op(i.id, "lead-decide", () => this.runtime.callAgent(L.agent, input, { timeoutMs: 15 * 60_000, priority: 1, collaboration: { issueId: i.id, activity: "答复开发" } })
      .catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message })));
    const answerRaw = (r.result ?? "").trim();
    const answer = answerRaw || `负责人没能给出答复（${(r as { error?: string }).error ?? "空回复"}）：按最保守、不阻塞流程的做法自行决定，把假设写进 comment_issue，然后继续。`;
    this.addComment(i.id, L.agent, "lead", `🧭 答复 ${asker}：\n\n${answer.slice(0, 4000)}`, runId);
    this.leadLog(p, `答复 ${key} 的 ${asker}：${answer.replace(/\s+/g, " ").slice(0, 80)}`);
    return answer;
  }
  /** 等你处理的工作项，等得最久的在前 */
  waiting() {
    const its = new Map(this.issues().map((i) => [i.id, i]));
    return this.store.handoffsOpen().filter((h) => h.to === "human" && its.has(h.issueId)).sort((a, b) => a.at.localeCompare(b.at))
      .map((h) => { const i = its.get(h.issueId)!; return { key: this.key(i), title: i.title, projectId: i.projectId, code: h.code, reason: h.reason, since: h.at, due: h.due }; });
  }
  /** 最近 days 天，时间花在等谁上（分钟），按项目和去向汇总 */
  waitStats(days = 7) {
    const its = new Map(this.issues().map((i) => [i.id, i]));
    const out = new Map<string, { projectId: string; to: string; minutes: number; n: number }>();
    for (const r of this.store.handoffMinutes(new Date(Date.now() - days * 86400_000).toISOString())) {
      const i = its.get(r.issueId);
      if (!i || r.to === "none") continue;
      const k = `${i.projectId}|${r.to}`;
      const o = out.get(k) ?? { projectId: i.projectId, to: r.to, minutes: 0, n: 0 };
      o.minutes += r.minutes; o.n += r.n;
      out.set(k, o);
    }
    return [...out.values()].map((o) => ({ ...o, minutes: Math.round(o.minutes) }));
  }
}
