/**
 * 哨兵与启动恢复：运行健康、超时处理、失败重试、花费明细、重启后的对账
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */
import { type GitHub } from "../github.ts";
import { WorkHandoff } from "./handoff.ts";

import { type Issue, PHASE_LABEL, type Phase, modelLabel, now } from "./core.ts";
export abstract class WorkSentinel extends WorkHandoff {
  // ======================= 哨兵用 =======================
  // testing：智能体在等 Hub 干活（验收、视觉评审、交付收尾、等 CI…），不是卡住——它的运行在这期间没有心跳。
  // 12-01 OPS-376：测试刚过、视觉评审还在做，哨兵判「无响应」把运行停了，评审阶段没建起来，评审结论登记不进去
  health() {
    return this.store.listTasks({ status: "running", limit: 500 }).filter((t) => t.issueId != null && t.parentId === null).map((t) => {
      const i = this.getIssue(t.issueId!);
      if (!i) return null;
      const rec = i.phases.findLast((p) => p.result === "active");
      const mins = (iso: string) => (Date.now() - new Date(iso).getTime()) / 60000;
      const lastChild = this.store.listTasks({ rootId: t.id, limit: 1 })[0];
      const beat = [t.updatedAt, lastChild?.updatedAt].filter(Boolean).sort().at(-1)!;
      return { key: this.key(i), title: i.title, projectId: i.projectId, agent: t.agent, phase: rec?.phase ?? null, phaseMin: rec ? mins(rec.startedAt) : 0, idleMin: mins(beat), testing: rec?.phase === "test" || this.hubOps.has(i.id), canBoost: this.canBoost(i) };
    }).filter(Boolean);
  }
  async sentinelAct(ref: string, action: string, extra: { minutes?: number; to?: string; alive?: boolean } = {}) {
    const i = this.find(ref);
    const run = this.activeRun(i.id);
    const p = this.proj(i.projectId)!;
    const label = PHASE_LABEL[i.phase ?? ""] ?? "";
    if (action === "nudge") this.addComment(i.id, "sentinel", "system", extra.alive
      ? `🛡 哨兵：「${label}」阶段已进行 ${extra.minutes} 分钟，超过时限，但智能体仍在活动，不打断，继续观察`
      : `🛡 哨兵：「${label}」阶段已 ${extra.minutes} 分钟无进展，已记录并继续观察`);
    if ((action === "restart" || action === "reassign") && run) {
      if (action === "reassign" && extra.to) { this.addComment(i.id, "sentinel", "system", `🛡 哨兵：${i.assignee} 多次无响应，改派给 ${extra.to}`); i.assignee = extra.to; }
      else this.addComment(i.id, "sentinel", "system", `🛡 哨兵：${i.assignee} 无响应，重启「${label}」阶段（带上之前阶段的结论）`);
      this.runtime.cancel(run.id);
      const fresh = this.getIssue(i.id)!;
      fresh.assignee = i.assignee;
      // onRunFinished 会把当前阶段标记为已停止；这里重新进入同一阶段继续
      await new Promise((r) => setTimeout(r, 50));
      const again = this.getIssue(i.id)!;
      again.assignee = i.assignee;
      const last = again.phases.at(-1);
      if (last) this.enterPhase(again, last.phase);
      this.save(again);
      await this.startRun(again, "哨兵", { resume: true });
    }
    // 还在活动但在理解 / 计划阶段拖了太久：换强模型从这个阶段重来（这两个阶段还没写代码，打断的代价小）
    if (action === "boost" && run && this.boost(i, `「${label}」阶段已经 ${extra.minutes} 分钟还没有结论`)) {
      this.save(i);
      this.runtime.cancel(run.id);
      await new Promise((r) => setTimeout(r, 50));
      const again = this.getIssue(i.id)!;
      again.boost = i.boost;
      const last = again.phases.at(-1);
      if (last) this.enterPhase(again, last.phase);
      this.save(again);
      await this.startRun(again, "哨兵", { resume: true });
    }
    if (action === "escalate") {
      this.leadLog(p, `哨兵上报：${this.key(i)} 在「${label}」阶段卡住，已接手处理`);
      this.addComment(i.id, p.lead.agent, "lead", "收到哨兵上报，我来跟进这个工作项。");
    }
    this.emit("sentinel");
  }
  /** 这个工作项现在是不是被预算挡着（单项上限、项目或当天总额度） */
  budgetBlockedFor(i: Issue): string | null {
    return this.settings.budgetBlocked(i.projectId, this.runsOf(i.id).reduce((s, r) => s + this.runCost(r), 0), this.costs());
  }
  async retryFailed(ref: string) {
    const i = this.find(ref);
    if (i.status !== "todo" || !i.assignee || this.activeRun(i.id)) return false;
    // 预算挡着：停在原地等恢复，不反复宣布「自动重试」（重试也起不来，只会刷屏）
    if (this.budgetBlockedFor(i)) return false;
    const last = this.runsOf(i.id).at(-1);
    this.addComment(i.id, "sentinel", "system", last?.status === "completed" ? "🛡 哨兵：上次运行没有走完生命周期就结束了，自动重试"
      : last?.status === "cancelled" ? `🛡 哨兵：上次运行被中断（服务重启等），从「${PHASE_LABEL[i.resumeFrom ?? ""] ?? "中断处"}」继续`
      : "🛡 哨兵：上次运行失败（非需求问题），自动重试");
    await this.startRun(i, "哨兵");
    return true;
  }
  costs() {
    return this.store.listTasks({ limit: 5000 }).map((t) => {
      const root = t.parentId ? this.store.getTask(t.rootId) : t;
      const i = root?.issueId != null ? this.getIssue(root.issueId) : undefined;
      return { key: i ? this.key(i) : null, projectId: i?.projectId ?? null, agent: t.agent, cost: t.cost, startedAt: t.createdAt, model: modelLabel(t), status: t.status, sub: !!t.parentId };
    });
  }

  /** 启动时：进行中但已无活跃运行的工作项（因重启中断）退回 todo；待验收却没有 PR 的补救一次 */
  /**
   * 运行还在跑、工作项却停在「待办」或没有进行中的阶段：上面那个竞态留下的烂摊子。
   * 按实际在跑的运行修回去，否则智能体干完活汇报时会被「当前没有进行中的阶段」挡掉。
   */
  healActiveRuns(): number {
    let n = 0;
    for (const i of this.issues()) {
      const run = this.activeRun(i.id);
      if (!run) continue;
      const act = i.phases.findLast((r) => r.result === "active");
      if (i.status === "in_progress" && act) continue;
      const phase = (act?.phase ?? i.resumeFrom ?? i.phases.at(-1)?.phase ?? "understand") as Phase;
      i.status = "in_progress";
      i.lifecycleDone = false;
      if (!act) this.enterPhase(i, phase);
      this.save(i);
      this.addComment(i.id, "system", "system", `↺ ${i.assignee ?? "智能体"} 其实一直在跑，状态却停在「${i.status === "todo" ? "待办" : i.status}」（取消与新一轮几乎同时发生导致），已改回进行中的「${PHASE_LABEL[phase]}」阶段`);
      void this.syncStatusRemote(i).catch(() => {});
      n++;
    }
    if (n) this.emit("issue");
    return n;
  }

  protected reconcile() {
    // 负责人代为决定是内置底座的调用，重启时不会交接：做到一半被打断的，记录已标为「问过」、再也不会问。
    // 还在等人的统统重新交给负责人（决定过的单状态已经变了，不会有未结束的等人记录）
    const reopened = this.store.handoffsOpen().filter((h) => h.rescue === "lead" && h.handled);
    for (const h of reopened) this.store.handoffPatch(h.id, { handled: 0 });
    if (reopened.length) console.log(`[系统] ${reopened.length} 条等人的记录重新交给负责人决定`);
    const healed = this.healActiveRuns();
    if (healed) console.warn(`修正了 ${healed} 个「在跑却显示待办」的工作项`);
    for (const i of this.issues().filter((x) => x.status === "in_review" && x.lifecycleDone && !x.pr && !this.activeRun(x.id)))
      setImmediate(() => void this.missingPr(this.getIssue(i.id)!).catch(() => {}));
    // 交付收尾（等 CI、审核、合并）做到一半被重启打断：PR 还开着、没被拦、也没审核完，重新做一遍收尾
    for (const i of this.issues().filter((x) => x.status === "in_review" && x.lifecycleDone && x.pr?.state === "open" && !x.pr.guard && !x.pr.reviewed && (this.leadOf(x) || x.mergeApproved || x.labels.includes("hotfix")) && !this.activeRun(x.id))) {
      this.addComment(i.id, "system", "system", "服务重启时交付收尾（等 CI、审核、合并）还没做完，重新进行");
      setImmediate(() => void this.afterDeliver(this.getIssue(i.id)!).catch(() => {}));
    }
    // 负责人验收：已合并、在等验收的（开启设置前合并的，或验收前被重启打断的）
    for (const i of this.issues().filter((x) => this.leadAccepts(x))) setImmediate(() => void this.leadAccept(i, "重启后补做").catch(() => {}));
    // 开启「资深评审代替人放行」之前就被护栏拦下的：按新规则再判断一次（测试 / CI 不过的不管）
    if (this.settings.guard().reviewer?.agent)
      for (const i of this.issues().filter((x) => x.status === "in_review" && x.pr?.state === "open" && x.pr.guard && !/测试未通过|CI /.test(x.pr.guard) && !x.seniorSkipped && (x.seniorReviews ?? 0) < 2 && !this.activeRun(x.id)))
        setImmediate(() => void this.afterDeliver(this.getIssue(i.id)!).catch(() => {}));
    // 因「CI 没有运行」被拦的：常见原因是 PR 与主干冲突（GitHub 不跑 CI），重新收尾一次，冲突就交回开发解决
    for (const i of this.issues().filter((x) => x.status === "in_review" && x.pr?.state === "open" && /CI 没有运行|CI 没能启动/.test(x.pr.guard ?? "") && !x.pr.ci?.conflict && !this.activeRun(x.id)))
        setImmediate(() => void this.afterDeliver(this.getIssue(i.id)!).catch(() => {}));
    // 本地交付的项目：护栏不再拦合并。之前被拦下（改动大 / 受保护路径）、测试没问题的，重新走一遍交付收尾，直接合并到本地
    {
      let n = 0;
      for (const i of this.issues().filter((x) => x.status === "in_review" && x.pr?.local === "local" && x.pr.state === "open" && x.pr.guard && !/测试未通过|CI /.test(x.pr.guard) && !this.activeRun(x.id))) {
        const cur = this.getIssue(i.id)!;
        cur.pr!.guard = null;
        this.save(cur);
        // 一个一个来：都往同一个本地分支合，错开几秒，减少互相冲突
        setTimeout(() => void this.afterDeliver(this.getIssue(i.id)!).catch(() => {}), 5000 + n++ * 15000);
      }
    }
    let resumed = 0;
    for (const i of this.issues().filter((x) => x.status === "in_progress")) {
      if (this.activeRun(i.id)) continue;
      // 生命周期已经走完，只是交付收尾（审核、合并）被重启打断：补做收尾，而不是打回待办
      if (i.lifecycleDone) {
        i.status = "in_review";
        i.phase = null;
        this.save(i);
        this.addComment(i.id, "system", "system", "服务重启时交付收尾还没处理完，重新进行审核");
        setImmediate(() => void this.afterDeliver(this.getIssue(i.id)!).catch(() => {}));
        continue;
      }
      const act = i.phases.findLast((r) => r.result === "active");
      // 测试阶段是 Hub 在 report_phase(do) 里跑验收队列，智能体没法汇报「测试」：退回执行阶段末尾，让它重新 report_phase(do) 触发验收
      if (act?.phase === "test") {
        act.result = "cancelled"; act.endedAt = now(); act.note = "服务重启，验收中断，重新提交后重跑";
        this.enterPhase(i, "do");
        i.retest = true;
      }
      // 其余：保持进行中、阶段不变，启动完成后带着原来的对话接着跑（错开几秒，避免同时拉起一堆进程）
      else if (act) act.note = "服务重启，自动接着跑";
      this.save(i);
      this.addComment(i.id, "system", "system", `Hub 重启，「${act ? PHASE_LABEL[act.phase] : "当前阶段"}」会在启动后接着跑（保留之前的对话，不重做）`);
      const delay = 3000 + resumed++ * 4000;
      setTimeout(() => {
        const cur = this.getIssue(i.id);
        if (cur && cur.status === "in_progress" && cur.assignee && !this.activeRun(cur.id)) void this.startRun(cur, "重启恢复", { resume: true }).catch(() => {});
      }, delay);
      void this.syncStatusRemote(i).catch(() => []);
    }
  }

}
