/**
 * 合并后验收与人工操作：页面验收、重新评审、重跑 CI、手动合并、回滚、推到 GitHub
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */
import { WorkDeliver } from "./deliver.ts";

import { CiAfterSync, ME, STATUS_LABEL, WorkError, deliveryOf, isMergeConflict, now, reworkCount } from "./core.ts";
export abstract class WorkActions extends WorkDeliver {
  postMergeQa(id: number) {
    const i = this.getIssue(id);
    if (!i || !this.qa) return;
    // 不涉及界面的单：验证命令和独立评审已经把过关，不做页面验收
    if (this.pageQaSkipped(i)) {
      this.addComment(i.id, "system", "system", "不涉及界面，跳过合并后的页面验收");
      this.emit("issue");
      if (this.leadAccepts(i)) setImmediate(() => void this.leadAccept(i, "合并后自动验收").catch(() => {}));
      return;
    }
    const runId = this.qa.enqueue(this.view(i), "post-merge", { web: true, others: this.openSiblings(i) });
    this.addComment(i.id, "system", "system", "🧪 已排队页面验收：在本机开发服务上逐条操作并截图（多张单时一个一个来）");
    this.emit("issue");
    void this.qa.wait(runId).then(async (res0) => {
      let res = res0;
      let cur = this.getIssue(id);
      if (!cur || cur.status!=='in_review' || cur.pr?.state!=='merged' || cur.pr.mergedAt!==i.pr?.mergedAt) return;
      const key = this.key(cur);
      if (/已取消/.test(res.note)) return;
      // 没发现缺陷、只是有几条没验完：补验两次；还不行交给项目负责人裁定放行还是退回（不交给人）
      if (res.onlyUnverified) {
        const tries = (cur.pageQaRetries ?? 0) + 1;
        cur.pageQaRetries = tries;
        this.save(cur);
        if (tries <= 2) {
          this.addComment(cur.id, "system", "system", `◌ 页面验收没发现缺陷，但有 ${res.unverified?.length ?? 0} 条没验完：${res.note}
代码仍在本地 dev 上，不退回开发；重新验收这几条（第 ${tries} 次补验）`);
          this.emit("issue");
          setTimeout(() => this.postMergeQa(id), 3000);
          return;
        }
        const j = await this.leadJudgeUnverified(cur, runId, res.note, "合并后页面验收");
        cur = this.getIssue(id);
        if (!cur || cur.status!=='in_review' || cur.pr?.state!=='merged' || cur.pr.mergedAt!==i.pr?.mergedAt) return;
        if (j.pick === "放行") res = { ...res, passed: true, note: `${res.note}；负责人放行${j.byDefault ? "（默认）" : ""}` };
        else res = { ...res, note: `${res.note}\n\n负责人要求：\n${j.reason}` };
      }
      // 页面操作类的验收标准：以这次页面验收的结论为准
      this.recordChecks(cur, "page", (c) => (c.check === "page" ? { pass: res.passed, note: `页面验收 ${runId}：${res.note.slice(0, 300)}` } : null));
      if (res.passed) {
        cur.pageQaRetries = 0;
        this.save(cur);
        const pre = cur.phases.findLast((r) => r.phase === "test" && r.result === "pass" && r.qaRun)?.qaRun;
        void this.postTestReport(cur.id, [...(pre ? [{ id: pre, label: "合并前检查（代码层）" }] : []), { id: runId, label: "页面验收（已合并本地 dev）" }]);
        this.addComment(cur.id, "system", "system", `✓ 页面验收通过：${res.note}。截图在「验收」里这次验收的记录中。等待人工提测，测试同学通过后在${cur.linear?' Linear ':cur.multica?' Multica ':' Hub '}登记完成，有问题则打回修复`);
        this.notify.push("review", `${key} 已合并本地 dev，页面验收通过，可以提测`, cur.title, key);
        void this.linearHandoff(cur.id, "deliver");
        this.emit("issue");
        // 最终验收交给负责人：通过就在 Hub 这边结束，不等人
        if (this.leadAccepts(this.getIssue(id)!)) void this.leadAccept(this.getIssue(id)!, "合并后页面验收通过");
        return;
      }
      // 退回修复：分支已经合过一次，修好的新提交会再合进来，所以把合并状态放回「未合并」
      if (cur.pr) { cur.pr.state = "open"; cur.pr.mergedAt = undefined; }
      cur.status = "todo";
      cur.lifecycleDone = false;
      cur.resumeFrom = "do";
      this.save(cur);
      this.addComment(cur.id, "lead", "lead", `页面验收未通过（代码已在本地开发分支上）：${res.note}\n请在原分支上修复，修好后照常提交；修复会再合并一次并重新做页面验收。`);
      this.emit("issue");
      if (cur.assignee) void this.startRun(this.getIssue(cur.id)!, "页面验收");
    }).catch(() => {});
  }
  /**
   * 页面验收被误判退回（代码其实已在本地 dev 上）：撤销退回，回到「已合并、待审核」，重新做一次页面验收。
   * 不再让开发智能体重做一遍。
   */
  recheckPage(ref: string | number) {
    const i = this.find(ref);
    if (!i.pr?.local) throw new WorkError("只适用于本地交付、已合并过的工作项");
    if (this.activeRun(i.id)) throw new WorkError("还有运行在进行，先停掉再重新验收");
    i.pr.state = "merged";
    i.pr.mergedAt ??= now();
    i.status = "in_review";
    i.lifecycleDone = true;
    i.resumeFrom = undefined;
    if (i.hold?.kind === "budget") i.hold = null;
    this.save(i);
    this.addComment(i.id, "system", "system", "↺ 上次页面验收是误判（截图没认上），撤销退回，代码仍在本地 dev 上；重新做页面验收");
    this.postMergeQa(i.id);
    return this.view(i);
  }

  /**
   * 人让资深评审再看一次被护栏拦下的 PR（例如评审次数用完、或上次没给结论）：通过就自动合并，需要修改就交回开发。
   * 只能代替「改动大 / 允许的受保护路径」这两类拦截；测试或 CI 不过、其他受保护路径仍然要人。
   */
  async reReview(ref: string | number) {
    const i = this.find(ref);
    const R = this.settings.guard().reviewer;
    if (!R?.agent) throw new WorkError("没有设置资深评审（设置 → 安全护栏 → 资深评审代替人放行）");
    if (i.status !== "in_review" || i.pr?.state !== "open" || !i.pr.guard) throw new WorkError("只有被安全护栏拦下、PR 还开着的工作项可以重新评审");
    if (/测试未通过|CI /.test(i.pr.guard)) throw new WorkError(`这次拦截的原因是「${i.pr.guard}」，资深评审不能代替`);
    if (this.seniorRunning.has(i.id) || this.activeRun(i.id)) throw new WorkError("正在评审或执行中", 409);
    // 人要求重评：之前的次数清到只剩 1 次（再要求修改一次就交给人）
    if (reworkCount(i, "senior") > 1) i.reworkLog = [...(i.reworkLog ?? []), { kind: "senior", at: now(), by: ME, reset: true }, { kind: "senior", at: now() }];
    i.seniorSkipped = false;
    i.pr.guard = null;
    this.save(i);
    this.addComment(i.id, ME, "user", `请 ${R.agent} 重新做一次资深评审`);
    void this.afterDeliver(this.getIssue(i.id)!).catch(() => {});
    return { ok: true };
  }

  /** CI 因账户额度等原因没启动、人处理好之后：在 GitHub 上重跑失败的 job，再按正常流程等 CI、评审、合并 */
  async rerunCi(ref: string | number) {
    const i = this.find(ref);
    const p = this.proj(i.projectId);
    if (p && deliveryOf(p).mode === "local") throw new WorkError("本地交付不触发 GitHub CI，请在本地验证");
    if (i.pr?.state !== "open" || i.pr.local || !p?.repo || i.pr.ci?.state !== "failing") throw new WorkError("只有 CI 未通过、PR 还开着的工作项可以重跑 CI");
    if (this.activeRun(i.id) || this.waitingCi.has(i.id)) throw new WorkError("正在执行或等待 CI 中", 409);
    const runs = [...new Set((i.pr.ci.failedUrls ?? []).map((u) => /\/actions\/runs\/(\d+)/.exec(u)?.[1]).filter((x): x is string => !!x))];
    if (!runs.length) throw new WorkError("找不到失败的 CI 运行记录，请到 GitHub 上手动重跑");
    for (const r of runs) await this.github.rerunFailed(p.repo.fullName, r);
    i.pr.guard = null;
    i.pr.ci = undefined;
    this.save(i);
    this.addComment(i.id, ME, "user", `在 GitHub 上重跑了 CI（${runs.length} 个运行），等结果出来后照常评审、合并`);
    this.emit("issue");
    // GitHub 把重跑的 job 排上队要几秒，立刻去查还会看到上一次的失败
    setTimeout(() => void this.afterDeliver(this.getIssue(i.id)!).catch(() => {}), this.simulate ? 10 : 8000);
    return { ok: true };
  }

  async mergePR(ref: string | number, force = false) {
    const i = this.find(ref);
    if (!i.pr || i.pr.state !== "open") throw new WorkError("没有可合并的 PR");
    if (i.pr.checks === "failing" && this.settings.guard().requireTests) throw new WorkError("测试未通过，按安全护栏规则禁止合并");
    // 人点合并时再查一次 CI（PR 可能刚推了新提交）；失败时提示但由人决定（人可能判断是 CI 自身的问题）
    if (!i.pr.simulated) {
      const p = this.proj(i.projectId);
      const ci = p?.repo && !i.pr.local && this.github.available() ? await this.github.ciStatus(p.repo.fullName, i.pr.number).catch(() => null) : null;
      if (ci) { i.pr.ci = ci; this.save(i); }
      if (ci?.state === "failing" && this.settings.guard().requireTests && !force) throw new WorkError(`CI 未通过（${ci.failed.join("、")}）。确认是 CI 自身的问题、仍要合并，请选择「仍然合并」`, 409);
    }
    try { await this.merge(i, ME); }
    catch (e) {
      if (e instanceof CiAfterSync) {
        i.mergeApproved = { by: ME, at: now() };
        if (await this.fixCiFailure(i, ME)) throw new WorkError(`${e.message}，已交回 ${i.assignee} 修复（第 ${reworkCount(i, "ci")} 次）。你已批准合并，修好后测试与 CI 通过会直接合并`, 409);
        throw new WorkError(`${e.message}，请手动处理`, 409);
      }
      if (isMergeConflict(e)) {
        if (await this.fixMergeConflict(i, ME)) throw new WorkError(`PR #${i.pr.number} 与主干冲突，已安排 ${i.assignee} 合并主干、解决冲突后重新提交（第 ${reworkCount(i, "conflict")} 次）。你已批准合并，解决后测试与 CI 通过会直接合并`, 409);
        throw new WorkError(`PR #${i.pr.number} 与主干冲突，而且没有可以交回的开发智能体（先指派一个），请手动处理`, 409);
      }
      throw e;
    }
    i.pr.guard = null;
    if (i.pr.local === "local" || i.linear || i.multica) {
      // Code integration and manual testing are separate milestones.
      if (i.status !== "in_review") i.status = "in_review";
      this.save(i);
      this.addComment(i.id, "system", "system", "代码已合并，等待人工提测。提测通过后把状态改为「完成」");
      this.emit("issue");
      return;
    }
    const before = i.status;
    if (i.status !== "done") {
      i.status = "done";
      this.save(i);
      const remote = await this.syncStatusRemote(i);
      this.addComment(i.id, "system", "system", `${ME} 修改了状态 ${STATUS_LABEL[before]} → 完成${remote.length ? `；${remote.join("；")}` : ""}`);
    }
    this.save(i);
    this.recycle(i, "PR 已合并，工作项完成");
    this.emit("issue");
  }
  async rollback(ref: string | number) {
    const i = this.find(ref);
    if (i.pr?.state !== "merged") throw new WorkError("没有可回滚的 PR");
    const p = this.proj(i.projectId)!;
    if (i.pr.local) throw new WorkError("本地合并的改动请在本机仓库里用 git revert 回滚，Hub 不改你的本地历史");
    let n: number;
    if (!i.pr.simulated) n = await this.workspace.revert(p, i.pr.number, this.github);
    else { p.simGhNext = (p.simGhNext ?? 100) + 1; this.saveProj(p); n = p.simGhNext; }
    i.pr.state = "reverted";
    i.pr.revert = n;
    this.addComment(i.id, "system", "system", `↩ ${ME} 回滚了 PR #${i.pr.number}：已创建并合并 revert PR #${n}，工作项回到「待规划」`);
    i.status = "backlog";
    this.save(i);
    await this.syncStatusRemote(i);
    this.emit("issue");
  }
  async pushToGithub(ref: string | number) {
    const i = this.find(ref);
    const p = this.proj(i.projectId);
    if (!p?.repo) throw new WorkError("项目尚未绑定 GitHub 仓库");
    if (!this.canPush(p)) throw new WorkError("当前同步方向不允许推送到 GitHub");
    const n = await this.pushNew(i);
    this.save(i);
    this.addComment(i.id, "system", "system", `↗ 已创建 GitHub #${n}`);
    this.emit("issue");
  }

}
