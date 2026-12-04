/**
 * 交付：等 CI 与本地验证、安全护栏、独立评审、合并、冲突与 CI 修复、测试报告回填
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */
import type { Task } from "../types.ts";
import { CHECK_LABEL, parseJudgements } from "../breakdown.ts";
import { failureExcerpt, type CiStatus } from "../github.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { planKey, planSummary } from './staged-delivery.ts';
import { WorkChecks } from "./checks.ts";
import { devArea } from "../roles.ts";

import { CiAfterSync, type Issue, ME, type Project, WorkError, baseOf, ciReadError, defaultLead, deliveryOf, localDeliveryRule, globMatch, isMergeConflict, now, addRework, reworkCount } from "./core.ts";
export abstract class WorkDeliver extends WorkChecks {
  /** 交付后：项目负责人审核、护栏检查、按合并策略处理 PR、通知 */
  private delivering=new Map<number,Promise<void>>();
  private recoveringReviews=new Set<number>();
  private replayEligible(i:Issue,taskId:string) {
    const p=this.proj(i.projectId), e=i.staged ?? i.localReview, pr=i.pr;
    if(!p || deliveryOf(p).mode!=='local' || !taskId || e?.reviewTask!==taskId || e.reviewedSha) return false;
    if(i.status!=='in_review' || !i.lifecycleDone || i.humanBlock || i.stuck || i.hold || i.seniorSkipped || i.linear?.hidden || this.goalPaused(i)) return false;
    return pr?.state==='open' && pr.local==='local' && !pr.guard && !pr.simulated && pr.checks!=='failing' && pr.ci?.state!=='failing';
  }
  protected recoverFinishedReviews(items:Issue[]) {
    const jobs:Promise<void>[]=[];
    if(this.runtime.shuttingDown || this.cfg().paused || this.pauseStarts || this.memoryLow() || this.store.docGet<{watch?:{on:boolean}}>('auto','rules')?.watch?.on===false) return jobs;
    let room=4-this.recoveringReviews.size;
    for(const snapshot of items) {
      if(room<=0) break;
      const id=(snapshot.staged ?? snapshot.localReview)?.reviewTask;
      if(!id) continue;
      const i=this.getIssue(snapshot.id),e=i?.staged ?? i?.localReview;
      if(!i || !e || !this.replayEligible(i,id) || (e.retryAt && Date.parse(e.retryAt)>Date.now())) continue;
      if(this.hubOps.has(i.id) || this.recoveringReviews.has(i.id) || this.delivering.has(i.id) || this.preparing.has(i.id) || this.activeRun(i.id)) continue;
      const status=this.store.taskStatus(id);
      if(status==='running' || status==='pending') continue;
      room--;
      if(status!=='completed') {
        delete e.reviewTask;this.deferReview(i,'原独立评审未完成，等待重新派评；不计代码返工');jobs.push(Promise.resolve());continue;
      }
      this.recoveringReviews.add(i.id);
      jobs.push(this.afterDeliver(i,id).catch(()=>{
        const cur=this.getIssue(i.id);if(cur && this.replayEligible(cur,id)) this.deferReview(cur,'暂不能核对原评审结果，稍后重查');
      }).finally(()=>{this.recoveringReviews.delete(i.id);}));
    }
    return jobs;
  }
  protected afterDeliver(i: Issue, replay?:string) {
    const prior=this.delivering.get(i.id); if(prior) return prior;
    const run=this.op(i.id,'deliver',()=>this.afterDeliverInner(i,replay)).finally(()=>this.delivering.delete(i.id));
    this.delivering.set(i.id,run); return run;
  }
  private deferReview(i:Issue,reason:string,notBefore=0) {
    const e=i.staged ?? i.localReview;
    if (!e || !i.pr) return;
    if (i.staged) i.staged.lane='review';
    e.reason=reason;delete e.reviewedSha;
    e.attempts=Math.min(5,(e.attempts??0)+1);
    e.retryAt=new Date(Math.max(notBefore, Date.now()+Math.min(60,5*2**(e.attempts-1))*60_000)).toISOString();
    i.pr.reviewed=false;i.seniorSkipped=false;this.save(i);this.emit('issue');
  }
  protected async afterDeliverInner(i: Issue,replay?:string) {
    // 兜底：执行阶段那次提交可能因为 git 锁等原因失败（错误只回给了智能体），
    // 导致工作目录里有提交却没登记为交付物 —— 不会合并、依赖它的单也永远等不到。这里再登记一次
    if (!i.pr) {
      const out = await this.afterDo(i, { agent: i.assignee ?? "" } as Task).catch((e) => {
        this.addComment(i.id, "system", "system", `⚠ 登记交付代码失败：${(e as Error).message}`);
        return null;
      });
      if (out && typeof out === "object") this.addComment(i.id, "system", "system", `⚠ 交付代码与本地开发分支冲突：${out.conflict.join("、")}，需要处理后才能合并`);
      i = this.getIssue(i.id) ?? i;
    }
    // 无代码交付：工作区干净、分支相对基线也没有新提交（纯运维 / 重启 / 验证 / 调研类单）。
    // 这类单没有可合并的代码，按「无代码交付」完成生命周期，不退回执行、也不要求负责人决定。
    if (!i.pr && await this.noCodeDelivery(i)) return;
    // 再登记也没拿到 PR：退回执行阶段，让智能体检查 git 状态后重新提交（只兜一次）
    if (await this.missingPr(i)) return;
    const key = this.key(i);
    const lead = this.leadOf(i);
    const hot = i.labels.includes('hotfix') && !i.staged && !i.linear && !i.multica; // Source-linked deliveries await the team's testing result.
    const lines: string[] = [];
    // 退回方法已保存交接并启动新运行。这里的 i 仍是旧「待办」快照，只能留言，不能再写回。
    const handedBack = () => {
      if (lines.length) this.addComment(i.id, L.agent, "lead", lines.join("\n"));
      this.emit("lead");
    };
    if (i.pr && i.pr.checks !== "failing") i.pr.checks = "passing";
    // 以 GitHub 上真实的 CI 为准：还在跑就等一会儿（最多 15 分钟），结果写进 PR，护栏据此判断
    if (i.pr && !i.pr.simulated && i.pr.state === "open") {
      const ci=await this.waitCi(i);
      if(i.pr.local==='local') {
        const fresh=this.getIssue(i.id);
        if(!fresh?.pr || fresh.pr.state!=='open' || fresh.pr.branch!==i.pr.branch || fresh.status!==i.status || fresh.humanBlock || planKey(fresh)!==planKey(i)) return;
        i=fresh;
      }
      if(replay && !this.replayEligible(i,replay)) return;
      i.pr!.ci=ci;this.save(i);
      if(replay && deliveryOf(this.proj(i.projectId)!).testCmd?.trim() && (ci?.state!=='passing' || !ci.sha || ci.sha!==(i.staged ?? i.localReview)?.reviewHead)) {
        const e=i.staged ?? i.localReview!;
        if(ci?.sha && ci.sha!==e.reviewHead) delete e.reviewTask;
        this.deferReview(i,'当前提交没有对应的本地 CI 通过记录，暂不采用旧评审结论');return;
      }
    }
    if (!lead && !hot && !i.mergeApproved && !i.staged) {
      this.save(i);
      this.notify.push("review", `${key} 等你最终验收`, i.title, key);
      this.emit("issue");
      return;
    }
    const L = lead ?? (i.staged ? {...defaultLead('on_demand'),mergePolicy:'manual' as const} : defaultLead('on_demand'));
    const p = this.proj(i.projectId)!;
    const lastQa = this.qa?.runsFor(this.hubKey(i)).find((r) => r.status === "passed");
    if (L.duties.testing && lastQa) lines.push(`🧪 测试：验收 ${lastQa.cases.length}/${lastQa.cases.length} 通过（见验收板块）。`);
    const ci = i.pr?.ci;
    if (ci?.state === "passing") lines.push("✅ CI：全部通过。");
    else if (ci?.state === "unknown") lines.push(`⚠ CI：无法读取（${ci.error}），请自行到 GitHub 确认。`);
    // PR 已经与主干冲突：先解决冲突，再评审 / 合并（否则评审完合并也会失败，评审白做）
    const conflicted = !!i.pr?.ci?.conflict || (!!i.pr && i.pr.state === "open" && !i.pr.simulated && !i.pr.local && deliveryOf(p).mode !== "local" && !!p.repo && this.github.available()
      && await this.github.pr(p.repo.fullName, i.pr.number).then((r) => r.mergeable === false, () => false));
    if (i.pr && conflicted && await this.fixMergeConflict(i, L.agent)) {
      lines.push(`PR #${i.pr.number} 与主干冲突${i.pr.ci?.conflict ? "，GitHub 不会在冲突的 PR 上运行 CI" : ""}，已安排 ${i.assignee} 合并主干、解决冲突后重新提交（第 ${reworkCount(i, "conflict")} 次）。`);
      return handedBack();
    }
    let gv = i.pr ? await this.guardCheck(i) : null;
    if (i.pr) i.pr.reviewed = true;
    // 人已批准过合并、这次只是解决了冲突：改动大小 / 受保护路径人已看过，不再拦；测试或 CI 失败仍然拦
    const approved = i.mergeApproved && gv && !/测试未通过|CI /.test(gv) ? i.mergeApproved : null;
    if (approved) gv = null;
    // 本地交付：合进的是本地开发分支，合并后还有页面验收和人工提测，出问题撤掉一个合并提交即可。
    // 护栏的发现（改动大、涉及迁移 / 鉴权等路径）只做提醒，不拦合并；测试没过仍然拦
    if (gv && i.pr?.local === "local" && !/测试未通过|CI /.test(gv)) {
      lines.push(`⚠ 提醒：${gv}。本地交付不拦合并，合并后会做页面验收，提测时请留意这一点。`);
      gv = null;
    }
    // 资深评审代替人：只因改动大 / 涉及允许的受保护路径被拦时，交给资深评审看整个 PR
    const R = this.settings.guard().reviewer;
    let seniorDone = false;
    if (gv && R?.agent && (!i.staged || R.agent==='code-reviewer') && i.pr && !/测试未通过|CI /.test(gv)) {
      const waive = { size: R.size, paths: R.paths };
      const rest = await this.guardCheck(i, waive);
      // 还有资深评审不能代替的原因：提示里把要人确认的那条放前面
      if (rest && rest !== gv) gv = `${rest}（另：${gv}）`;
      if (!rest) {
        const verdict = await this.seniorReview(i, gv,replay);
        seniorDone = true;
        if (verdict === "pass") { lines.push(`🔍 ${gv}：已由 ${R.agent} 对整个 PR 做资深评审，结论通过，代替人工放行。`); gv = null; }
        else if (verdict === 'deferred') return;
        else if (verdict === "returned") return handedBack();
      }
    }
    // 没有评审阶段：合并前由另一个智能体对整个 PR 做一次独立评审（护栏那边刚评审过就不重复）
    if (!gv && !seniorDone && (i.staged || i.localReview || (!hot && !approved && R?.agent && this.store.getAgent(R.agent) && R.agent!==i.assignee)) && i.pr?.state === 'open' && i.pr.ci?.state !== 'failing') {
      const verdict = await this.seniorReview(i, "单会话流程，合并前做一次独立评审",replay);
      if (verdict === 'deferred') return;
      if (verdict === "pass") lines.push(`🔍 已由 ${i.staged?'code-reviewer':R?.agent} 对整个 PR 做独立评审，结论通过。`);
      else if (verdict === "returned") return handedBack();
      else if (i.seniorSkipped) gv = i.localReview?.reason || i.staged?.reason || "独立评审没有放行";
    }
    // CI 没过多半是代码问题：交回开发智能体看日志修复（最多 2 次），而不是停在人这里
    if (i.pr?.ci?.state === "failing" && await this.fixCiFailure(i, L.agent)) {
      lines.push(`❌ CI 未通过（${i.pr.ci.failed.join("、")}），已交回 ${i.assignee} 查看日志并修复（第 ${reworkCount(i, "ci")} 次），修好后重新走测试和评审。`);
      return handedBack();
    }
    if (gv) {
      i.pr!.guard = gv;
      lines.push(`🛡 安全护栏：${gv}。未自动合并，需要你确认后合并${i.pr!.local ? `（${i.pr!.local === "local" ? "合并到本地开发分支" : `分支 ${i.pr!.branch}`}）` : ` PR #${i.pr!.number}`}。`);
      this.leadLog(p, `${key} 被安全护栏拦截（${gv}），等待你确认合并`);
      this.notify.push("guard", `${key} 被安全护栏拦截`, `${i.title}：${gv}。需要你确认后合并${i.pr!.local ? `（${i.pr!.local === "local" ? "合并到本地开发分支" : `分支 ${i.pr!.branch}`}）` : ` PR #${i.pr!.number}`}。`, key);
    } else if ((L.mergePolicy === "auto" || hot || approved) && i.pr && i.pr.state === "open") {
      if (approved) lines.push(`${approved.by}已于 ${approved.at.slice(0, 16).replace("T", " ")} 批准合并，这次只是解决了与主干的冲突，测试与 CI 通过后直接合并。`);
      try {
        await this.merge(i, L.agent);
        if (hot) {
          lines.push(`AI 验收通过，已合并 PR #${i.pr.number} 并上线。你可以事后查看，如有问题可回滚。`);
          i.status = "done";
          await this.syncStatusRemote(i);
          this.recycle(i, "Hotfix 已合并上线");
          this.leadLog(p, `⚡ Hotfix ${key}：AI 验收通过，已合并 PR #${i.pr.number} 并完成`);
          this.notify.push("hotfix", `⚡ ${key} 已上线`, `${i.title}：测试通过，AI 验收后已合并 PR #${i.pr.number}。`, key);
        } else {
          if (L.acceptance === "lead") {
            lines.push(`审核通过，已合并 PR #${i.pr.number}。`);
            setImmediate(() => void this.leadAccept(i, "合并后自动验收").catch(() => {}));
          } else {
            lines.push(`审核通过，已合并 PR #${i.pr.number}。等待你最终验收。`);
            this.leadLog(p, `审核 ${key} 通过，已合并 PR #${i.pr.number}，等待你最终验收`);
            this.notify.push("review", `${key} 等你最终验收`, `${i.title}：测试与 AI 审核已通过，PR #${i.pr.number} 已合并。`, key);
          }
        }
      } catch (e) {
        if (e instanceof CiAfterSync && await this.fixCiFailure(i, L.agent)) {
          lines.push(`${e.message}：和期间合入主干的改动合在一起出了问题，已交回 ${i.assignee} 查看日志并修复（第 ${reworkCount(i, "ci")} 次）。`);
          return handedBack();
        } else if (isMergeConflict(e) && await this.fixMergeConflict(i, L.agent)) {
          lines.push(`合并 PR #${i.pr.number} 时与主干冲突（评审期间主干有新提交），已安排 ${i.assignee} 合并主干、解决冲突后重新走测试和评审。`);
          return handedBack();
        } else {
          lines.push(`合并 PR #${i.pr.number} 失败：${(e as Error).message}。请手动处理。`);
          this.notify.push("review", `${key} 合并失败，需要你处理`, (e as Error).message, key);
        }
      }
    } else {
      const noPr = !i.pr && !this.simulate && !!this.proj(i.projectId)?.repo && !!i.assignee && this.workspace.enabledFor(this.proj(i.projectId)!, this.store.getAgent(i.assignee));
      lines.push(`审核：交付符合验收标准。${i.pr?.state === "open" ? `等待你验收并合并 PR #${i.pr.number}。` : noPr ? "但代码一直没能提交成 PR（重新提交也失败了，见上方报错），需要你检查分支后处理。" : "等待你最终验收。"}`);
      this.leadLog(p, `审核 ${key}：通过，等待你验收`);
      this.notify.push("review", `${key} 等你最终验收`, `${i.title}：测试与 AI 审核已通过。`, key);
    }
    this.addComment(i.id, L.agent, "lead", lines.join("\n"));
    this.save(i);
    this.emit("lead");
  }

  /**
   * 无代码交付：工作目录里没有可提交的改动、分支相对基线也没有新提交（纯运维 / 重启 / 验证 / 调研类单）。
   * 这类单没有可合并的代码，按「无代码交付」完成生命周期：不退回执行，也不要求负责人决定。
   * 判定可审计：在评论里写明「无代码改动，按无代码交付完成」，附 git status 与 rev-list 证据。
   * 返回是否已按无代码交付处理。
   */
  protected async noCodeDelivery(i: Issue): Promise<boolean> {
    if (i.pr || this.simulate || !i.assignee) return false;
    // 只对运维类的单（重启、验证、排查）：开发单没改出代码多半是没做成，照旧退回执行，不能悄悄关单
    if (i.assignee !== "devops" && devArea(i) !== "devops") return false;
    const p = this.proj(i.projectId);
    if (!p?.repo || !this.workspace.enabledFor(p, this.store.getAgent(i.assignee))) return false;
    const diff = await this.workspace.noDiff(p, this.hubKey(i)).catch(() => null);
    if (!diff || !diff.clean || diff.ahead !== 0) return false;
    await this.closeNoCode(i, diff, "无代码改动，按无代码交付完成。");
    return true;
  }
  /** 按无代码交付关单：评论里附上「相对基线没有新提交、工作区干净」的证据 */
  protected async closeNoCode(i: Issue, diff: { ahead: number; base: string; status: string }, head: string) {
    const p = this.proj(i.projectId)!;
    const key = this.key(i);
    const dir = this.workspace.dir(p, this.hubKey(i));
    this.addComment(i.id, "system", "system", `${head}\n\n工作目录 ${dir} 相对基线 origin/${diff.base} 没有新提交（\`git rev-list --count origin/${diff.base}..HEAD\` = ${diff.ahead}），工作区也干净。\n\ngit 状态证据（\`git status --porcelain\`）：\n\`\`\`\n${diff.status || "（空）"}\n\`\`\``);
    i.status = "done";
    i.phase = null;
    i.lifecycleDone = true;
    i.resumeFrom = null;
    this.save(i);
    await this.syncStatusRemote(i).catch(() => []);
    this.releaseDependents(i.id);
    this.recycle(i, "无代码交付，工作项完成");
    this.leadLog(p, `✅ ${key} 无代码改动，按无代码交付完成`);
    this.notify.push("review", `${key} 无代码交付完成`, `${i.title}：工作区无 diff，无需合并代码。`, key);
    this.emit("issue");
  }

  /**
   * 兜底：项目关联了仓库、开发智能体在工作目录里干活，生命周期却走完了还没有 PR（比如提交失败被吞掉）。
   * 退回「执行」阶段续跑一次，重新提交并创建 PR，再走测试和评审。只自动处理 1 次，再缺就交给人。返回是否已安排。
   */
  protected async missingPr(i: Issue): Promise<boolean> {
    if (i.pr || this.simulate || !i.assignee || reworkCount(i, "no-pr") >= 1) return false;
    const p = this.proj(i.projectId);
    if (!p?.repo || !this.workspace.enabledFor(p, this.store.getAgent(i.assignee))) return false;
    addRework(i, "no-pr");
    i.status = "todo";
    i.lifecycleDone = false;
    i.resumeFrom = "do";
    this.save(i);
    this.addComment(i.id, "system", "system", `⚠ 生命周期已走完，但代码还没有提交成 PR（可能是之前提交失败了）。退回「执行」阶段，由 ${i.assignee} 检查工作目录的 git 状态后重新提交，提交成功后会重新测试和评审。`);
    await this.syncStatusRemote(i).catch(() => []);
    this.emit("issue");
    void this.startRun(this.getIssue(i.id)!, "system");
    return true;
  }

  /**
   * PR 与主干冲突：交回开发智能体，新一轮执行时提交前会先合并主干，冲突由它解决。
   * 最多自动处理 2 次，再冲突就交给人。返回是否已安排。
   */
  protected async fixMergeConflict(i: Issue, by: string): Promise<boolean> {
    // 上限只约束自动合并（防止负责人自动合并陷入循环）；人点了合并就是明确要合，总是交回开发去解决
    if (!i.assignee || (by !== ME && reworkCount(i, "conflict") >= 2)) return false;
    addRework(i, "conflict", by);
    i.status = "todo";
    i.lifecycleDone = false;
    i.resumeFrom = "do"; // 只需合并主干、解决冲突后重新提交，不必重新理解需求
    if (by === ME) i.mergeApproved = { by, at: now() };
    if (i.pr) i.pr.guard = null; // 旧的护栏结论作废，重新交付时重新判断
    this.save(i);
    const base = baseOf(this.proj(i.projectId));
    this.addComment(i.id, by, "lead", `PR #${i.pr?.number} 与主干冲突，无法合并。请先 git merge origin/${base} 并解决冲突（保留双方需要的改动），确认测试通过后照常提交；其余工作已完成，不必重做。`);
    await this.syncStatusRemote(i).catch(() => []);
    this.emit("issue");
    void this.startRun(this.getIssue(i.id)!, by);
    return true;
  }

  /** 等 PR 最新提交的 CI 跑完（最多 timeoutMs），返回最终 / 最新的结果；查不到时返回 null（不阻塞流程） */
  protected waitCi(i: Issue, timeoutMs = 15 * 60_000, everyMs = 30_000): Promise<CiStatus | null> { return this.op(i.id, "ci", () => this.waitCiInner(i, timeoutMs, everyMs)); }
  protected async waitCiInner(i: Issue, timeoutMs: number, everyMs: number): Promise<CiStatus | null> {
    const p = this.proj(i.projectId);
    const dv = p ? deliveryOf(p) : null;
    const cmd = dv?.testCmd?.trim();
    if (dv?.mode === "local") return cmd && i.pr ? this.localCi(i, "按本地交付目标验证，不读取 GitHub CI") : null;
    if (i.pr && cmd && dv?.ci === "local") return this.localCi(i, "按项目设置只做本地验证");
    const r = await this.waitGithubCi(i, timeoutMs, everyMs);
    if (r?.infra && cmd) return this.localCi(i, `GitHub CI 没能启动（${r.infra.slice(0, 90)}），改为本地验证`);
    return r;
  }
  /** 本地验证：在工作项的 worktree 里（先同步远端分支的最新提交）执行项目的验证命令，结果当作 CI 结果 */
  protected async localCi(i: Issue, why: string): Promise<CiStatus> {
    const p = this.proj(i.projectId)!;
    const cmd = deliveryOf(p).testCmd!.trim();
    const dir = p.repo ? this.workspace.dir(p, this.hubKey(i)) : "";
    const fail = (error: string): CiStatus => ({ state: "unknown", sha: "", failed: [], pending: [], checkedAt: now(), error, source: "local" });
    if (!dir || !existsSync(dir)) return this.setCi(i, fail("本地验证找不到这个工作项的工作目录"));
    this.waitingCi.add(i.id);
    try {
      // 远端分支可能多了提交（比如 GitHub 上把主干合进了 PR）：先快进到远端最新，再验证
      if (deliveryOf(p).mode !== "local" && i.pr && !i.pr.local) await this.workspace.runIn(dir, `git fetch -q origin ${i.pr.branch} && git merge -q --ff-only FETCH_HEAD`, 2 * 60_000);
      const head = await this.workspace.runIn(dir, "git rev-parse HEAD", 30_000);
      const sha = head.ok ? head.output.trim() : "";
      // 验收前已经在同一个提交上验证通过：不再跑一遍
      const pre = this.getIssue(i.id)?.precheck;
      if (sha && pre?.ok && pre.sha === sha) {
        this.addComment(i.id, "system", "system", `✅ 本地验证：验收前已在提交 ${sha.slice(0, 7)} 上通过，沿用结果`);
        return this.setCi(i, { state: "passing", sha, failed: [], pending: [], checkedAt: now(), source: "local" });
      }
      this.addComment(i.id, "system", "system", `🧪 ${why}：在工作目录执行 \`${cmd}\``);
      const t0 = Date.now();
      // 和预览一样传工作项标识：项目可以据此隔离测试库，几张单同时验证互不干扰
      const r = await this.workspace.runIn(dir, cmd, 30 * 60_000, { HUB_ISSUE_KEY: this.hubKey(i), HUB_ISSUE_SLUG: this.hubKey(i).toLowerCase().replace(/[^a-z0-9]+/g, "_"), CI: "true" });
      const secs = Math.round((Date.now() - t0) / 1000);
      const st: CiStatus = r.ok
        ? { state: "passing", sha, failed: [], pending: [], checkedAt: now(), source: "local" }
        : { state: "failing", sha, failed: ["本地验证"], pending: [], checkedAt: now(), source: "local", log: failureExcerpt(r.output) };
      this.addComment(i.id, "system", "system", r.ok ? `✅ 本地验证通过（${secs} 秒，提交 ${sha.slice(0, 7)}）` : `❌ 本地验证未通过（${secs} 秒，提交 ${sha.slice(0, 7)}）：\n\`\`\`\n${st.log!.slice(-2500)}\n\`\`\``);
      return this.setCi(i, st);
    } finally { this.waitingCi.delete(i.id); }
  }
  protected setCi(i: Issue, st: CiStatus): CiStatus {
    const cur = this.getIssue(i.id);
    if (cur?.pr) { cur.pr.ci = st; this.save(cur); this.emit("issue"); }
    if (i.pr) i.pr.ci = st;
    return st;
  }
  protected async waitGithubCi(i: Issue, timeoutMs: number, everyMs: number): Promise<CiStatus | null> {
    const p = this.proj(i.projectId);
    // 没有 GitHub PR（本地合并 / 只推分支）就没有 PR 维度的 CI 可等
    if (!i.pr || i.pr.local || !p?.repo || !this.github.available()) return null;
    const t0 = Date.now();
    let last: CiStatus | null = null;
    // 刚推送 / 刚同步主干时，GitHub 要过几秒到几十秒才在新提交上建出检查。这段时间查到的「没有任何检查」不等于仓库没有 CI：
    // 仓库以前出现过 CI、或者配了 GitHub Actions 工作流，就把「没有检查」当成还没开始，继续等（最多 noneWaitMs）
    let expectCi: boolean | null = null;
    // 等待期间：不进「需要你处理」（Hub 会自己处理），每次查到的进度写进 PR 给界面看
    this.waitingCi.add(i.id);
    try {
      for (;;) {
        // 读不到 CI 时不再静默当作「没有 CI」：记为 unknown 并写明原因（常见是令牌缺 Actions 读权限）
        last = await this.github.ciStatus(p.repo.fullName, i.pr.number).catch((e) => ({ state: "unknown" as const, sha: "", failed: [], pending: [], checkedAt: now(), error: ciReadError(e) }));
        const cur = this.getIssue(i.id);
        if (cur?.pr) { cur.pr.ci = last; this.save(cur); this.emit("issue"); }
        if (i.pr) i.pr.ci = last;
        if (["passing", "failing", "pending"].includes(last.state) && !p.ciSeen) { const fresh = this.proj(p.id); if (fresh) { fresh.ciSeen = true; this.saveProj(fresh); } p.ciSeen = true; }
        if (last.state === "none") {
          expectCi ??= !!p.ciSeen || (await this.github.hasWorkflows(p.repo.fullName).catch(() => false));
          // PR 与主干冲突时 GitHub 不会为 pull_request 事件跑 CI：不必干等，按冲突处理
          if (expectCi && await this.github.pr(p.repo.fullName, i.pr.number).then((r) => r.mergeable === false, () => false)) {
            last = { ...last, state: "unknown", error: "PR 与主干冲突，GitHub 不会在冲突的 PR 上运行 CI", conflict: true };
            const c2 = this.getIssue(i.id);
            if (c2?.pr) { c2.pr.ci = last; this.save(c2); }
            if (i.pr) i.pr.ci = last;
            return last;
          }
          if (expectCi && Date.now() - t0 < this.noneWaitMs) { await new Promise((r) => setTimeout(r, Math.min(everyMs, 10_000))); continue; }
          if (expectCi) last = { ...last, state: "unknown", error: `仓库配置了 CI，但 ${Math.round(this.noneWaitMs / 60_000)} 分钟内这次提交上没有出现任何检查` };
          return last;
        }
        if (last.state !== "pending" || Date.now() - t0 >= timeoutMs) return last;
        await new Promise((r) => setTimeout(r, everyMs));
      }
    } finally { this.waitingCi.delete(i.id); }
  }

  /** CI 未通过：交回开发智能体修复（从执行阶段继续），最多 2 次，再失败交给人。返回是否已安排 */
  protected async fixCiFailure(i: Issue, by: string): Promise<boolean> {
    // job 根本没启动（账户额度 / 付款）：改代码修不了，交给人，不浪费一次返工
    if (!i.assignee || !i.pr?.ci || i.pr.ci.infra || reworkCount(i, "ci") >= 2) return false;
    const ci = i.pr.ci;
    addRework(i, "ci", by);
    const learnCi = () => this.learn(i, "CI 未通过", `失败的检查：${ci.failed.join("、")}\n${logs.join("\n").slice(0, 4000)}`);
    i.status = "todo";
    i.lifecycleDone = false;
    i.resumeFrom = "do";
    this.save(i);
    i.ciFixSha = ci.sha;
    this.save(i);
    const links = (ci.failedUrls ?? []).map((u) => `- ${u}`).join("\n");
    // 把失败日志的关键行直接给智能体：只给链接时它可能不去看，凭印象判断「是环境问题」就交差
    const p = this.proj(i.projectId);
    const logs: string[] = [];
    for (const u of (ci.failedUrls ?? []).slice(0, 2)) {
      const job = /\/job\/(\d+)/.exec(u)?.[1];
      if (!job || !p?.repo) continue;
      const text = await this.github.jobLog(p.repo.fullName, job).then((l) => failureExcerpt(l), () => "");
      if (text) logs.push(`\`\`\`\n${text}\n\`\`\``);
    }
    if (ci.source === "local" && ci.log) logs.push(`\`\`\`\n${ci.log.slice(-4000)}\n\`\`\``);
    this.addComment(i.id, by, "lead", `PR #${i.pr.number} 的${ci.source === "local" ? "本地验证" : " CI "}没有通过：${ci.failed.join("、")}（提交 ${ci.sha.slice(0, 7)}）。\n${links ? `${links}\n` : ""}${logs.length ? `\n失败日志的关键部分：\n${logs.join("\n")}\n\n` : ""}${ci.source === "local" ? `这是在你的工作目录里执行项目验证命令 \`${deliveryOf(p!).testCmd}\` 的真实结果，可以直接复现。` : "这是 GitHub 上 CI 的真实结果，不是重启或环境造成的。完整日志可用 \`gh run view --log-failed\` 或打开上面的链接查看。"}请在工作目录里复现并修复（本地通过但 CI 失败时，重点看 CI 与本地环境的差异，例如时序、无头浏览器、依赖版本），确认相关测试通过后提交新的修复；没有新提交就汇报完成会被退回。其余工作已完成，不必重做。`);
    learnCi();
    await this.syncStatusRemote(i).catch(() => []);
    this.emit("issue");
    void this.startRun(this.getIssue(i.id)!, by);
    return true;
  }

  protected async guardCheck(i: Issue, waive: { size?: boolean; paths?: string[] } = {}): Promise<string | null> {
    const G = this.settings.guard();
    if (!i.pr) return null;
    if (G.requireTests && i.pr.checks === "failing") return "测试未通过";
    if (G.requireTests && i.pr.ci?.state === "failing" && i.pr.ci.infra) return `CI 没能启动（GitHub：${i.pr.ci.infra}）。这不是代码问题，请在 GitHub 的 Billing & plans 里处理后点「重跑 CI」，或在交付策略里配置本地验证命令`;
    if (G.requireTests && i.pr.ci?.state === "failing") return `CI 未通过（${i.pr.ci.failed.join("、")}）`;
    if (G.requireTests && i.pr.ci?.state === "unknown" && (i.pr.ci.conflict || /没有出现任何检查/.test(i.pr.ci.error ?? ""))) return `CI 没有运行（${i.pr.ci.error}）`;
    if (G.requireTests && i.pr.ci?.state === "pending") return `CI 还没跑完（${i.pr.ci.pending.join("、")}），等它结束后再合并`;
    // 行数上限只算要人评审的业务代码：锁文件 / 生成文件本来就不在 additions 里，测试代码在这里扣掉
    const tests = i.pr.testLines?.lines ?? 0;
    const n = i.pr.additions + i.pr.deletions - tests;
    if (G.maxDiff && n > G.maxDiff && !waive.size) return `改动 ${n} 行${tests ? `（另有测试代码 ${tests} 行，不计入）` : ""}，超过自动合并上限 ${G.maxDiff} 行`;
    const p = this.proj(i.projectId)!;
    let files: string[] = [];
    if (!i.pr.simulated && !i.pr.local && this.github.available() && p.repo) files = await this.github.prFiles(p.repo.fullName, i.pr.number).catch(() => []);
    const hit = files.length ? G.protectedPaths.filter((g) => !waive.paths?.includes(g)).find((g) => files.some((f) => globMatch(g, f))) : null;
    if (hit) return `改动涉及受保护路径 ${hit}`;
    if (!files.length) {
      // 拿不到文件列表（演示模式）时按标题和描述的关键词判断
      const RISK: [RegExp, string][] = [[/支付|订单|payment/i, "**/payment/**"], [/登录|认证|权限|auth/i, "**/auth/**"], [/迁移|migration|数据库结构/i, "**/migrations/**"], [/部署|CI|workflow/i, ".github/**"]];
      const r = RISK.find(([re, path]) => G.protectedPaths.includes(path) && re.test(`${i.title} ${i.description}`));
      if (r) return `改动可能涉及受保护路径 ${r[1]}`;
    }
    return null;
  }
  /**
   * 合并前确认 PR 包含最新主干：多个 PR 并行开发时，各自的 CI 都是对着旧主干跑的，
   * 先合进去一个，另一个的 CI 结果就过时了（例如两边各加了一个同号的数据库迁移，单独都能过、合在一起就坏）。
   * 落后时先让 GitHub 把主干合进分支（Update branch），等 CI 对新提交重新跑完；失败则抛 CiAfterSync，由调用方交回开发修。
   * 有冲突时抛「merge conflict」，走原来的冲突处理。读不到比较结果时不拦（不比原来差）。
   */
  /**
   * 资深评审：对整个 PR 做一次全面评审（被护栏拦下的大改动 / 受保护路径）。
   * pass：放行；returned：带着意见交回开发（已安排续跑）；skip：评审没给出结论或次数用完，交给人。
   */
  protected seniorReview(i: Issue, why: string,replay?:string) { return this.op(i.id, "senior-review", () => this.seniorReviewInner(i, why,replay)); }
  /** 评审后的 first-parent 链上没有非合并提交，才算无进展；读取 Git 证据失败时放行给评审，不误拦。 */
  private async reviewNoProgress(i: Issue, sha: string | null, requirements: string): Promise<boolean> {
    const feedback = i.reviewFeedback;
    if (!feedback || feedback.requirementKey !== requirements) return false;
    if (feedback.sha && feedback.sha === sha) return true;
    if (!feedback.sha || !sha || !/^[0-9a-f]{40}$/i.test(feedback.sha)) return false;
    const p = this.proj(i.projectId);
    if (!p) return false;
    const out = await this.workspace.runIn(this.workspace.dir(p, this.hubKey(i)), `git log --first-parent --no-merges --format=%H ${feedback.sha}..HEAD`, 30_000).catch(() => null);
    // 合并主干会在 first-parent 上留下 merge commit，但 --no-merges 不算实质修复；其它分支合入的提交也不靠它冒充进展。
    return !!out?.ok && !out.output.trim();
  }
  protected async seniorReviewInner(i: Issue, why: string,replay?:string): Promise<"pass" | "returned" | "skip" | "deferred"> {
    const R = i.staged ? {agent:'code-reviewer'} : this.settings.guard().reviewer;
    const p = this.proj(i.projectId);
    if (!i.pr || !p) return 'skip';
    const f=i.staged;
    // Local legacy tickets keep their role/routing. Share only the durable, versioned review gate.
    const pinned=f ?? (i.pr.local==='local' && deliveryOf(p).mode==='local' && !i.pr.simulated && !this.simulate ? (i.localReview??={}) : undefined);
    const sha=pinned ? await this.workspace.head(p,this.hubKey(i)) : null;
    const requirements=pinned ? planKey(i) : '';
    if(pinned) {
      const fresh=this.getIssue(i.id);
      if (!fresh || fresh.status!=='in_review' || fresh.humanBlock || fresh.pr?.state!=='open' || fresh.updatedAt!==i.updatedAt || planKey(fresh)!==requirements) return 'deferred';
      if (i.humanBlock || i.status!=='in_review' || i.pr.state!=='open') return 'deferred';
      if(replay && (!this.replayEligible(fresh,replay) || this.activeRun(i.id))) return 'deferred';
      if(replay && (!sha || sha!==pinned.reviewHead || requirements!==pinned.reviewKey)) {
        delete pinned.reviewTask;this.deferReview(i,'提交或需求已改变，旧评审结果不适用，等待重新派评');return 'deferred';
      }
      if(pinned.retryAt && Date.parse(pinned.retryAt)>Date.now()) return 'deferred';
      const wait=this.budgetBlockedFor(i) || (this.settings.get().paused || this.pauseStarts?'暂停派发':'') || (this.memoryLow()?'等内存恢复':'') || (!R?.agent || R.agent===i.assignee || !this.store.getAgent(R.agent)?'缺少获授权的独立评审角色':'') || (!sha?'尚未取得待评审提交':'');
      if(wait){this.deferReview(i,wait);return 'deferred';}
      if (sha && pinned.reviewedSha===sha && pinned.reviewKey===requirements) return 'pass';
      if (!pinned.reviewTask && R?.agent) {
        const a=this.store.getAgent(R.agent)!;
        const targets=f ? [f.policy.review,this.proj(i.projectId)?.delivery?.reviewAlternate] : [{runtime:a.runtime,model:a.cliModel},...(a.allowedModels??[])];
        const down=new Map(this.runtime.downList().map(d=>[d.key,Date.parse(d.until)]));
        const next=Math.min(...targets.flatMap(t=>t?[down.get(`${t.runtime}|${t.model}`)??0]:[]));
        if (next>Date.now()) {this.deferReview(i,'获授权的评审模型仍在避让期，恢复后重试',next);return 'deferred';}
      }
      if(f) f.lane='review';
      pinned.reason='等待独立 Review';delete pinned.reviewedSha;delete pinned.retryAt;i.pr.reviewed=false;this.save(i);
    }
    if (!R?.agent || !this.store.getAgent(R.agent)) return 'skip';
    // 次数只算「需要修改」交回的轮次；通过后因冲突 / CI 被交回、修好再交付时照常评审
    // 同一提交无进展时进入全新会话；即便每轮有提交，连续 6 次退回也必须停，保留服务器新加的上限。
    const noProgress = !!pinned && (pinned.rejectedKey===`${sha}:${requirements}` || await this.reviewNoProgress(i, sha, requirements));
    if (reworkCount(i, "senior") >= 2 && (!pinned || noProgress || reworkCount(i, "senior") >= 6)) {
      // 退回后同一提交没有新修复：再退回一次只是把同一份代码重新排一遍队（OPS-778 退回 5 次产出 0 行修复）。
      // 每份退回意见先允许一次全新会话：旧会话可能反复复述旧结论，单纯催促没有新信息。
      if (noProgress && i.assignee && i.reviewFeedback && !i.reviewFeedback.freshSession) {
        i.reviewFeedback.freshSession = true;
        i.session = null;
        i.altSessions = {};
        delete pinned!.reviewTask; delete pinned!.reason; i.pr.guard = null; i.seniorSkipped = false;
        i.status = "todo"; i.lifecycleDone = false; i.resumeFrom = "do";
        this.addComment(i.id, "system", "system", "🔍 评审退回后没有实质修复。不再催促旧会话，改为全新开发会话，携带完整需求、当前代码和评审意见重做");
        this.save(i);
        const priorRun = this.store.lastIssueRun(i.id)?.id;
        await this.syncStatusRemote(i).catch(() => []);
        const next = this.getIssue(i.id);
        if (next?.status === 'todo' && next.cycle === i.cycle && next.resumeFrom === 'do' && this.store.lastIssueRun(i.id)?.id === priorRun) void this.startRun(next, '独立评审无进展新会话');
        return "returned";
      }
      // 全新会话仍无进展时可再按既有策略升级模型；仍无进展才设护栏，交负责人决定放行还是阻塞。
      if (noProgress && this.canBoost(i) && this.boost(i, `独立评审连续要求修改，退回后 ${sha?.slice(0,7) ?? "当前提交"} 没有新修复，升级模型重做`)) {
        this.addComment(i.id, "system", "system", `🔍 资深评审已经 ${reworkCount(i, "senior")} 次要求修改，退回后同一提交没有新修复。已升级模型重做一轮，不再重复派同一个模型`);
        delete pinned!.reviewTask; delete pinned!.reason; i.pr.guard = null; i.seniorSkipped = false;
        i.status = "todo"; i.lifecycleDone = false; i.resumeFrom = "do";
        this.save(i);
        const priorRun = this.store.lastIssueRun(i.id)?.id;
        await this.syncStatusRemote(i).catch(() => []);
        const next = this.getIssue(i.id);
        if (next?.status === 'todo' && next.cycle === i.cycle && next.resumeFrom === 'do' && this.store.lastIssueRun(i.id)?.id === priorRun) void this.startRun(next, '独立评审无进展升级');
        return "returned";
      }
      if(pinned) {pinned.reason='独立评审已退回，同一提交和需求没有新的修复可复核';i.pr.guard=pinned.reason;}
      // 记下被拦的提交：负责人据此判断「退回」还有没有意义
      i.guardSha = sha ?? null;
      this.addComment(i.id, "system", "system", `🔍 资深评审已经 ${reworkCount(i, "senior")} 次要求修改，这次不再自动评审，交给项目负责人决定放行还是阻塞`);
      i.seniorSkipped = true;
      this.save(i);
      return "skip";
    }
    const key = this.key(i);
    const dir = this.workspace.enabledFor(p, this.store.getAgent(i.assignee ?? "") ?? undefined) ? this.workspace.dir(p, this.hubKey(i)) : null;
    if (!replay) this.addComment(i.id, "system", "system", `🔍 ${why}。按设置交给 ${R.agent} 对整个 PR 做资深评审（第 ${reworkCount(i, "senior") + 1} 次），通过后自动合并`);
    this.emit("issue");
    const input = [
      localDeliveryRule(p),
      `请对 ${key}「${i.title}」的${i.pr.local === "local" ? "本地交付差异" : ` PR #${i.pr.number}`} （分支 ${i.pr.branch} → ${baseOf(p)}）做一次全面的资深评审。${f ? '本次是规划、执行之后的独立代码评审；只依据实际 diff 和验证证据给结论。' : why.startsWith("单会话") ? `这张单走${why}：开发智能体一个会话做完，Hub 的验证命令已通过，你是合并前唯一的独立检查` : `本次评审原因：${why}`}。你的结论将代替人工决定是否合并。`,
      pinned && dir ? `以当前批准的 PRD 为准。待评审提交 ${sha}，工作目录 ${dir}，以本地 ${deliveryOf(p).localPath} 的 ${baseOf(p)} 为目标核查实际差异；不要使用 origin 的快照代替本地基线。` : dir ? `代码在本机目录 ${dir}，用 \`git -C ${dir} diff origin/${baseOf(p)}...HEAD\` 查看全部改动。` : i.pr.local === "local" ? "未取得本地工作目录，请指出缺少本地差异证据；不要用 GitHub PR 代替。" : `用 \`gh pr diff ${i.pr.number} -R ${p.repo?.fullName}\` 查看全部改动。`,
      `需求与验收标准：\n${i.description.slice(0, 4000)}`,
      pinned && reworkCount(i,'senior') ? `请独立核实当前提交 ${sha} 是否解决上一轮意见，可追溯原始 PRD；勿仅因历史退回计数下结论。上次意见：\n${this.comments(i.id).findLast(c=>c.kind==='lead' && c.body.startsWith('🔍 资深评审：需要修改'))?.body.slice(-3000) ?? '无可读取记录，请核实实际差异。'}` : '',
      f?.plan ? `规划交接：${planSummary(f.plan)}\n评审提交：${sha}；Hub 验证：${JSON.stringify(i.precheck ?? i.pr.ci ?? null)}` : '',
      ...(i.checks?.length ? [[
        "验收标准逐条的检查情况（Hub 已经跑过的附结果）：",
        ...i.checks.map((c, k) => { const r = i.checkResults?.[k]; return `标准 ${k + 1}：${c.text}（${CHECK_LABEL[c.check]}${c.how ? ` · ${c.how}` : ""}）${r ? ` —— ${r.status === "pass" ? "已通过" : r.status === "fail" ? "没通过" : "待判断"}：${r.note.split("\n")[0].slice(0, 200)}` : ""}`; }),
        "对其中检查方式是「评审判断」的，以及「测试」类里没有验证命令可跑的，逐条看代码给出结论，各写一行：「标准 N：通过 — 理由」或「标准 N：不通过 — 理由」。其余已通过的不用再判。",
      ].join("\n")] : []),
      "重点：是否满足需求、正确性与边界、数据库迁移是否可升级 / 回滚且与主干上已有迁移不冲突、鉴权与数据安全、并发与幂等、是否有与需求无关的改动、测试是否覆盖关键路径。只读代码，不要修改、提交或推送。",
      "最后一行必须是「结论：通过」或「结论：需要修改」。需要修改时，在前面逐条列出必须修改的问题（位置、原因、改法）；建议性的问题不要阻塞。",
    ].join("\n\n");
    const call = (q: string) => this.runtime.callAgent(R.agent, q, { timeoutMs: 40 * 60_000, priority: 1, collaboration: { issueId: i.id, activity: "独立评审" } }).catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message as string | undefined }));
    this.seniorRunning.add(i.id);
    let r: Awaited<ReturnType<typeof call>>;
    try {
      if (!pinned) r=await this.seniorCall(call,input);
      else {
        let t=pinned.reviewTask ? this.store.getTask(pinned.reviewTask) : null;
        if (t && (t.source!=='api' || t.parentId!==null || t.agent!==R.agent || t.collaboration?.issueId!==i.id || t.collaboration.activity!=='独立评审')) t=null;
        if(replay && (!t || t.id!==replay || t.status!=='completed')) {delete pinned.reviewTask;this.deferReview(i,'原评审任务与授权评审身份不匹配，等待重新核验');return 'deferred';}
        if (t && (pinned.reviewHead!==sha || pinned.reviewKey!==requirements)) {if(!['completed','failed','cancelled'].includes(t.status)) this.runtime.cancel(t.id);t=null;}
        if (!t) {
          // Snapshot at dispatch; config edits cannot retarget an already queued or adopted reviewer.
          if(f) f.reviewAlternate=this.proj(i.projectId)?.delivery?.reviewAlternate ?? undefined;
          t=this.runtime.submit(R.agent,input,{source:'api',priority:1,collaboration:{issueId:i.id,activity:'独立评审'}});
          pinned.reviewTask=t.id;pinned.reviewHead=sha!;pinned.reviewKey=requirements;this.save(i);
        }
        const done=await this.runtime.waitFor(t.id,40*60_000);
        const stillAt=await this.workspace.head(p,this.hubKey(i));
        const fresh=this.getIssue(i.id);
        const current=fresh?.staged ?? fresh?.localReview;
        if (!fresh || current?.reviewTask!==t.id || fresh.humanBlock || fresh.status!=='in_review' || fresh.pr?.state!=='open') return 'deferred';
        if(replay && (!this.replayEligible(fresh,replay) || this.pauseStarts || this.memoryLow())) return 'deferred';
        if (fresh.updatedAt!==i.updatedAt || planKey(fresh)!==requirements) {delete current.reviewTask;this.deferReview(fresh,'评审期间工作项已更新，等待重新核查');return 'deferred';}
        if (done.status!=='completed' || !sha || stillAt!==sha || this.settings.get().paused) {
          if (done.status==='pending'||done.status==='running') this.runtime.cancel(t.id);
          delete pinned.reviewTask;this.deferReview(i,/429|并发|避让|concurrency limit/i.test(done.error??'')?'评审限流或模型暂不可用，退避后重试；不计返工':'评审未完成、已暂停或提交变化；不计代码返工');return 'deferred';
        }
        r={status:done.status,result:done.result,error:done.error??undefined};
      }
    } finally { this.seniorRunning.delete(i.id); }
    const lastLine = (t: string) => t.split("\n").filter((l) => l.trim()).at(-1) ?? "";
    const text = (r.result ?? "").trim();
    const last = lastLine(text);
    i.seniorSkipped = false;
    // 评审逐条给的结论记到对应的验收标准上（评审判断类，以及没有验证命令可跑的测试类）
    if (i.checks?.length && r.status === "completed") {
      const js = parseJudgements(text);
      this.recordChecks(i, "review", (_c, k) => { const j = js.get(k + 1); return j && (i.checkResults?.[k]?.status !== "pass") ? { pass: j.pass, note: `独立评审：${j.why}` } : null; });
    }
    if (r.status === 'completed' && (pinned ? /^\s*结论[:：]\s*通过[。.]?\s*$/.test(last) : /结论[:：]\s*通过/.test(last))) {
      const hadFeedback = !!i.reviewFeedback;
      delete i.reviewFeedback;
      if(pinned) {pinned.reviewedSha=sha!;if(f) f.lane='delivered';delete pinned.reason;delete pinned.rejectedKey;delete pinned.attempts;i.pr.reviewed=true;this.save(i);}
      else if (hadFeedback) this.save(i);
      this.addComment(i.id, R.agent, "lead", `🔍 资深评审通过\n\n${text.slice(-3000)}`);
      return "pass";
    }
    if (r.status === 'completed' && (pinned ? /^\s*结论[:：]\s*需要修改[。.]?\s*$/.test(last) && !!text.slice(0,-last.length).trim() : /结论[:：]\s*需要修改/.test(last)) && i.assignee) {
      if(pinned){pinned.rejectedKey=`${sha}:${requirements}`;delete pinned.attempts;delete pinned.reviewTask;delete pinned.reason;if(f) f.lane='execute';}
      i.reviewFeedback = { sha, requirementKey: requirements, reviewer: R.agent, body: text, at: now() };
      addRework(i, "senior", R.agent);
      // 每轮都在改、评审却一直不过：换强模型重做，不让同一个模型继续磨到 6 轮上限
      if (reworkCount(i, "senior") >= 4 && this.canBoost(i)) this.boost(i, `资深评审已经 ${reworkCount(i, "senior")} 次要求修改，升级模型重做`);
      this.addComment(i.id, R.agent, "lead", `🔍 资深评审：需要修改，已交回 ${i.assignee}\n\n${text.slice(-6000)}`);
      this.learn(i, "资深评审要求修改", text.slice(-6000));
      i.status = "todo";
      i.lifecycleDone = false;
      i.resumeFrom = "do";
      this.save(i);
      const priorRun=this.store.lastIssueRun(i.id)?.id;
      await this.syncStatusRemote(i).catch(() => []);
      const next=this.getIssue(i.id);
      if(next?.status==='todo' && next.cycle===i.cycle && next.resumeFrom==='do' && this.store.lastIssueRun(i.id)?.id===priorRun) void this.startRun(next,'资深评审');
      return "returned";
    }
    if(pinned){delete pinned.reviewTask;this.deferReview(i,'评审没有明确结论或具体修改意见；等待重新评审');return 'deferred';}
    this.addComment(i.id, "system", "system", `🔍 资深评审没有给出明确结论（${r.error ?? "最后一行不是「结论：…」"}），交给你决定`);
    i.seniorSkipped = true;
    this.save(i);
    return "skip";
  }

  /** 调用资深评审；最后一行漏了结论（或中途失败）时带着原文再问一次，只要结论 */
  protected async seniorCall<R extends { status: string; result: string | null }>(call: (q: string) => Promise<R>, input: string): Promise<R> {
    const lastLine = (t: string) => t.split("\n").filter((l) => l.trim()).at(-1) ?? "";
    let r = await call(input);
    const prev = (r.result ?? "").trim();
    if (/结论[:：]\s*(通过|需要修改)/.test(lastLine(prev))) return r;
    const again = await call(prev
      ? `${input}\n\n你上一次的评审如下，但最后一行没有写结论。请根据它（必要时补充核实）重新给出完整评审，最后一行必须是「结论：通过」或「结论：需要修改」：\n\n${prev.slice(-8000)}`
      : input);
    if (again.status === "completed" || !prev) r = again;
    return r;
  }

  protected async syncBeforeMerge(i: Issue, p: Project) {
    if (!i.pr || !p.repo) return;
    const full = p.repo.fullName;
    const head = await this.github.pr(full, i.pr.number).then((r) => r.head.sha).catch(() => null);
    if (!head) return;
    const behind = await this.github.behindBy(full, baseOf(p), head).catch(() => 0);
    if (!behind) return;
    try { await this.github.updateBranch(full, i.pr.number, head); }
    catch (e) {
      if (/→ 422/.test((e as Error).message)) throw new Error(`merge conflict：PR 落后主干 ${behind} 个提交，自动同步时有冲突`);
      throw e;
    }
    this.addComment(i.id, "system", "system", `↻ PR #${i.pr.number} 落后主干 ${behind} 个提交（期间合入了别的工作项），已把最新主干合进分支，等 CI 对合并结果重新跑完再合并`);
    // GitHub 异步生成合并提交：等 PR 的 head 变了再看 CI
    for (let t = 0; t < 30; t++) {
      const cur: string = await this.github.pr(full, i.pr.number).then((r) => r.head.sha, () => head);
      if (cur !== head) break;
      await new Promise((r) => setTimeout(r, this.syncPollMs));
    }
    const ci = await this.waitCi(i, 20 * 60_000, this.syncPollMs * 15);
    if (i.pr) { i.pr.ci = ci; this.save(i); }
    if (ci?.state === "failing") throw new CiAfterSync(ci.failed);
    if (ci?.state === "unknown" && /没有出现任何检查/.test(ci.error ?? "")) throw new Error(`同步主干后 ${ci.error}，没有合并，请到 GitHub 确认`);
    if (ci?.state === "pending") throw new Error(`同步主干后 CI 超过 20 分钟还没跑完（${ci.pending.join("、")}），稍后再合并`);
  }
  protected async merge(i: Issue, by: string) {
    if (!i.pr || i.pr.state !== "open") return;
    const p = this.proj(i.projectId)!;
    if (deliveryOf(p).mode === "local" && i.pr.local !== "local") throw new WorkError("当前只交付本地分支；旧 PR 记录不能触发远端合并，请重新核验本地交付差异");
    const evidence=i.staged ?? i.localReview;
    if (evidence) {
      const head=await this.workspace.head(p,this.hubKey(i));
      const fresh=this.getIssue(i.id),current=fresh?.staged ?? fresh?.localReview;
      if (!head || head!==evidence.reviewedSha || evidence.reviewKey!==planKey(i) || !fresh || current?.reviewedSha!==head || planKey(fresh)!==evidence.reviewKey || fresh.humanBlock || fresh.status!=='in_review' || fresh.pr?.state!=='open' || fresh.pr.local!=='local' || fresh.pr.checks==='failing' || this.cfg().paused) throw new WorkError('当前提交没有通过独立 Review 或交付状态已变，不能合并');
    }
    let postMerge = false;
    if (i.pr.local === "branch") throw new WorkError(`交付方式是「只推分支」，Hub 不负责合并：请在 GitHub 上处理分支 ${i.pr.branch}`);
    if (i.pr.local === "local") {
      const dv = deliveryOf(p);
      const out = await this.workspace.mergeLocal(p, this.hubKey(i), dv.localPath, baseOf(p), `${this.key(i)}: ${i.title}`, evidence?.reviewedSha);
      this.addComment(i.id, "system", "system", `↘ 已合并到本地 ${dv.localPath}（${baseOf(p)}）${out.commit ? `，提交 ${out.commit.slice(0, 9)}` : ""}`);
      postMerge = true;
      if (dv.afterMerge.trim()) {
        const r = await this.workspace.runIn(dv.localPath, dv.afterMerge).catch((e) => ({ ok: false, output: (e as Error).message }));
        this.addComment(i.id, "system", "system", `${r.ok ? "✓" : "✕"} 合并后命令「${dv.afterMerge}」${r.ok ? "已执行" : `失败：${r.output.slice(-300)}`}`);
      }
    } else if (!i.pr.simulated) {
      if (!this.github.available() || !p.repo) throw new Error("未配置 GitHub Token，无法合并");
      await this.syncBeforeMerge(i, p);
      await this.github.mergePR(p.repo.fullName, i.pr.number);
    }
    i.pr.state = "merged";
    i.pr.mergedAt = now();
    i.mergeApproved = null;
    this.save(i);
    if (!i.pr.local) this.addComment(i.id, "system", "system", `↗ ${by} 合并了 PR #${i.pr.number}（${i.pr.branch}）`);
    this.releaseDependents(i.id);
    if (postMerge) this.postMergeQa(i.id);
  }

  /**
   * 合并到本地后的页面验收：本机开发服务已热加载新代码，在它上面逐条操作并截图。
   * 共用一个测试环境，多张单排队一个一个来（见 QA 的冲突规则）。
   * 通过：停在待审核，等人看截图后提测；不通过：退回开发智能体在原分支上修，修好后再合一次、再验一次。
   */
  /**
   * 验收通过后，把测试结果和截图回填到来源 issue（Linear / GitHub），和交付评论用同一个开关（postDeliverable）。
   * 提测的人在 Linear 上就能看到验了什么、截图长什么样，不用回 Hub 找。
   * Linear 的截图先上传再嵌进评论；GitHub 的接口不支持给评论传图，只写结果并说明截图在哪。
   */
  protected async postTestReport(issueId: number, runs: { id: string; label: string }[]) {
    const i = this.getIssue(issueId);
    const p = i && this.proj(i.projectId);
    const got = runs.map((x) => ({ ...x, r: this.qa?.run?.(x.id) })).filter((x) => x.r?.cases?.length);
    if (!i || !p || !got.length) return;
    const toLinear = !!i.linear && !i.linear.hidden && !!p.linear?.postDeliverable && this.canPushLinear(p) && this.linear.available();
    const toGithub = !!i.github && !!p.sync.postDeliverable && this.canPush(p) && this.github.available();
    if (!toLinear && !toGithub) return;
    const MARK: Record<string, string> = { passed: "✅", failed: "❌", unverified: "◌", skipped: "⏭", deferred: "⏭" };
    const total = got.reduce((n, x) => n + x.r!.cases!.length, 0);
    const ok = got.reduce((n, x) => n + x.r!.cases!.filter((c) => c.status === "passed").length, 0);
    const head = [`**🧪 测试通过：${ok}/${total} 条用例通过**`];
    for (const x of got) {
      const cs = x.r!.cases!;
      head.push("", `**${x.label}**：${cs.filter((c) => c.status === "passed").length}/${cs.length}`,
        ...cs.map((c) => `- ${MARK[c.status ?? ""] ?? "·"} ${c.title}${c.note ? `：${c.note.replace(/\s+/g, " ").slice(0, 300)}` : ""}`));
    }
    // 每条用例的截图（去重，最多 12 张，免得评论太长）
    const shots = [...new Map(got.flatMap((x) => x.r!.cases!.flatMap((c) => c.steps.filter((st) => st.shot).map((st) => [st.shot!, c.title] as const)))).entries()].slice(0, 12);
    const where = got.map((x) => x.id).join("、");
    const done: string[] = [];
    if (toLinear) {
      const imgs: string[] = [];
      let failed = 0;
      for (const [file, title] of shots) {
        const path = this.shotDir ? join(this.shotDir, file) : "";
        if (!path || !existsSync(path)) { failed++; continue; }
        const ext = file.split(".").pop()?.toLowerCase();
        const type = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : "image/png";
        const url = await this.linear.upload(file.split("/").pop()!, type, readFileSync(path)).catch(() => null);
        if (url) imgs.push(`**${title}**\n\n![${title}](${url})`); else failed++;
      }
      const body = [...head, ...(imgs.length ? ["", "**截图**", "", ...imgs] : []), ...(failed ? ["", `（另有 ${failed} 张截图没传上来，在 Agent Hub「验收」里 ${where} 的记录中）`] : [])].join("\n");
      await this.linear.comment(i.linear!.id, body).then(() => done.push(`Linear ${i.linear!.identifier}`))
        .catch((e) => this.addComment(i.id, "system", "system", `⚠ 测试结果没能回填到 Linear：${(e as Error).message}`));
    }
    if (toGithub) {
      const body = [...head, ...(shots.length ? ["", `截图 ${shots.length} 张，在 Agent Hub「验收」里 ${where} 的记录中（GitHub 接口不支持给评论上传图片）。`] : [])].join("\n");
      await this.github.comment(p.repo!.fullName, i.github!.number, body).then(() => done.push(`GitHub #${i.github!.number}`))
        .catch((e) => this.addComment(i.id, "system", "system", `⚠ 测试结果没能回填到 GitHub：${(e as Error).message}`));
    }
    if (done.length) this.addComment(i.id, "system", "system", `↗ 测试结果${shots.length ? "和截图" : ""}已回填到 ${done.join("、")}`);
  }
}
