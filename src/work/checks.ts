/**
 * 汇报与检查：执行完成的汇报、验证命令与逐条检查、模型验收、新一轮、提交代码
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */
import type { Task } from "../types.ts";
import { CHECK_LABEL, testRef, type CheckResult } from "../breakdown.ts";
import { failureExcerpt } from "../github.ts";
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { sandboxAvailable, sandboxShell, writablePaths } from "../sandbox.ts";
import { WorkTools } from "./tools.ts";

import { type Issue, MAX_CYCLES, MAX_FIXES, PHASE_LABEL, type Phase, WorkError, baseOf, deliveryOf, needsLocalVerification, now } from "./core.ts";
export abstract class WorkChecks extends WorkTools {
  /** 等测试结果并据此推进：通过进入评审，不通过带着完整失败记录退回执行 */
  protected async awaitTest(task: Task, issueId: number, qaRun: string, prMsg: string, key: string, signal: AbortSignal): Promise<string> {
    const t = { qaRun };
      let res = await this.runtime.waiting(task.id, () => this.qa!.wait(t.qaRun!, signal));
      let cur = this.getIssue(issueId)!;
      const trec = cur.phases.findLast((r) => r.phase === "test" && r.result === "active")!;
      trec.result = res.passed ? "pass" : "fail";
      trec.endedAt = now();
      trec.note = res.note;
      if (cur.pr) { cur.pr.checks = res.passed ? "passing" : "failing"; cur.pr.tests = res.note.match(/\d+\/\d+/)?.[0] ?? null; }
      // 补验用完仍没验完（没发现缺陷）：交给项目负责人裁定，不当成「测试没过」退回开发，也不交给人
      if (!res.passed && res.onlyUnverified && (cur.testRetries ?? 0) >= 2) {
        cur.testRetries = 0;
        trec.result = "active"; trec.endedAt = null;
        this.save(cur);
        const j = await this.runtime.waiting(task.id, () => this.leadJudgeUnverified(this.getIssue(issueId)!, t.qaRun!, res.note, "合并前检查"));
        cur = this.getIssue(issueId)!;
        const tr = cur.phases.findLast((r) => r.phase === "test" && r.qaRun === t.qaRun) ?? cur.phases.findLast((r) => r.phase === "test")!;
        tr.endedAt = now();
        if (j.pick === "放行") {
          tr.result = "pass";
          tr.note = `${res.note}；负责人放行${j.byDefault ? "（默认）" : ""}`;
          if (cur.pr) cur.pr.checks = "passing";
          res = { ...res, passed: true, note: tr.note };
        } else {
          tr.result = "fail";
          tr.note = `${res.note}；负责人退回`;
          const n = cur.phases.filter((r) => r.cycle === cur.cycle && r.phase === "test" && r.result === "fail").length;
          if (n >= MAX_FIXES) return this.newRound(cur, task, `测试连续 ${n} 次未通过（最后一次是负责人退回没验完的用例）`);
          this.enterPhase(cur, "do");
          this.save(cur);
          this.emit("phase", { key, result: "fail", phase: "test" });
          return [
            `测试没发现缺陷，但有用例补验 2 次仍没验完，项目负责人看过后要求你先做下面这些，让它变得可验（本轮第 ${n} 次返工）：`,
            j.reason,
            `验收记录：\n${(this.qa!.failureReport?.(t.qaRun!, this.shotDir) ?? res.note).slice(0, 6000)}`,
            `做完后在本地自己确认一遍，再调用 report_phase(phase="do")。`,
          ].join("\n\n");
        }
      }
      if (res.passed) {
        this.save(cur);
        if (res.deferredTo?.length) this.linkFollowUps(cur.id, t.qaRun!, res.deferredTo);
        // 本地交付合并前只做代码层验收（没有截图），合并后还有页面验收：到那时一起回填一条，不发两次
        if (deliveryOf(this.proj(cur.projectId)!).mode !== "local") void this.postTestReport(issueId, [{ id: t.qaRun!, label: "测试验收" }]);
        return this.finishChecks(this.getIssue(issueId)!, `${prMsg}检查通过：${res.note}。`);
      }
      // 没发现缺陷、只是有几条没验完：补验一次（最多两次），不算返工——没东西可改，重跑一轮开发是白花钱
      if (res.onlyUnverified && (cur.testRetries ?? 0) < 2) {
        cur.testRetries = (cur.testRetries ?? 0) + 1;
        trec.result = "active";
        trec.endedAt = null;
        trec.note = `${res.note}（补验第 ${cur.testRetries} 次）`;
        const again = this.qa!.enqueue(this.view(cur), "lifecycle", deliveryOf(this.proj(cur.projectId)!).mode === "local" ? { web: false, stage: "check" } : {});
        trec.qaRun = again;
        this.save(cur);
        this.addComment(cur.id, "system", "system", `◌ 测试没发现缺陷，但有 ${res.unverified?.length ?? 0} 条没验完：${res.note}\n不退回开发，重新验收这几条（第 ${cur.testRetries} 次补验）`, task.id);
        this.emit("issue");
        return this.awaitTest(task, issueId, again, prMsg, key, signal);
      }
      cur.testRetries = 0;
      // 同一条标准被打回几次了（只数真发现缺陷的，没跑起来的不算）
      const failedTitles = (this.qa!.run?.(t.qaRun!)?.cases ?? []).filter((c) => c.status === "failed" && !/没有汇报这条用例|测试运行(失败|已取消)/.test(c.note ?? "")).map((c) => c.title);
      cur.criterionFails ??= {};
      for (const ti of failedTitles) cur.criterionFails[ti] = (cur.criterionFails[ti] ?? 0) + 1;
      const worst = failedTitles.map((ti) => [ti, cur.criterionFails![ti]] as const).sort((a, b) => b[1] - a[1])[0];
      this.save(cur);
      const fixes = cur.phases.filter((r) => r.cycle === cur.cycle && r.phase === "test" && r.result === "fail").length;
      if (fixes < MAX_FIXES) {
        const report = this.qa!.failureReport?.(t.qaRun!, this.shotDir) ?? res.note;
        const earlier = this.testFailures(cur).filter((x) => x.run !== t.qaRun);
        const patching = worst && worst[1] >= 2 ? [
          `\n## 注意：「${worst[0]}」已经第 ${worst[1]} 次被打回，每次的反例都不一样`,
          "这说明你在逐个补洞：修好一个复现，测试换个组合又能打回来。这次先停下来：",
          "1. 写清这条标准成立依赖的不变量（例如「无论怎么分组、筛选、有没有缺价，两表合计相等，差额只在未归属行」）；",
          "2. 从设计 / 数据结构上保证它，而不是对这次的输入打补丁；",
          "3. 写一个覆盖这一类输入的测试：参数化或性质测试，枚举各种组合（空、混合、缺价、跨维度、边界时间……），断言不变量始终成立；",
          "4. 如果你判断这条在现有设计下做不到（比如缺价混在同一个桶里时两种聚合在数学上就对不上），用 comment_issue 写明理由和建议的标准写法，再照常汇报——下次再被打回会交给架构师裁定。",
        ].join("\n") : "";
        // 活动里只留结论（完整报告、复现步骤和截图在「验收」板块的这次验收里，不往这边抄一遍）
        this.addComment(cur.id, "system", "system", `✕ 检查未通过，交回执行修复（本轮第 ${fixes} 次返工）：${res.note}\n完整记录与截图见「验收」板块的 ${t.qaRun}`, task.id);
        this.enterPhase(cur, "do");
        this.save(cur);
        this.emit("phase", { key, result: "fail", phase: "test" });
        return [
          `测试未通过（本轮第 ${fixes} 次返工）。下面是这次验收的完整记录，先对照每条失败用例的复现步骤和报错找到原因，再改。截图是本地文件，可以直接打开看。`,
          report,
          earlier.length ? `\n## 之前几次也没通过（说明之前的修复没有解决这些，不要重复同样的改法）\n${earlier.map((x) => x.report).join("\n\n").slice(0, 8000)}` : "",
          patching,
          `\n修好后在本地把失败用例对应的场景自己跑一遍确认，再调用 report_phase(phase="do")。`,
        ].filter(Boolean).join("\n\n");
      }
      return this.newRound(cur, task, `测试连续 ${fixes} 次未通过`);
  }

  /** 同一运行的同一时刻只允许一个阶段汇报；并发重发共享结果，完成后才接受修复后的下一次汇报。 */
  protected async reportPhase(task: Task, input: { phase: Phase; result: "pass" | "fail" | "blocked"; note: string }, signal: AbortSignal): Promise<string> {
    const pending = this.phaseReports.get(task.id);
    if (pending) return pending;
    const run = this.reportPhaseInner(task, input, signal);
    this.phaseReports.set(task.id, run);
    try { return await run; }
    finally { if (this.phaseReports.get(task.id) === run) this.phaseReports.delete(task.id); }
  }
  /** report_phase 的处理：校验顺序、门禁、测试、轮次 */
  private async reportPhaseInner(task: Task, input: { phase: Phase; result: "pass" | "fail" | "blocked"; note: string }, signal: AbortSignal): Promise<string> {
    const i = this.getIssue(task.issueId!);
    if (!i) throw new WorkError("工作项不存在");
    if (i.staged && (task.agent !== 'developer' || i.staged.lane !== 'execute')) throw new WorkError('只有交接后的执行运行可以汇报执行结果');
    if (i.humanBlock) return "已登记人工阻塞，请结束本次运行，等待人工解除。";
    if (input.result === "blocked") {
      if (input.phase !== "do" || i.status !== "in_progress" || i.phase !== "do" || this.activeRun(i.id)?.id !== task.id) throw new WorkError("只有当前执行运行可以上报人工阻塞");
      const reason = input.note.trim();
      if (deliveryOf(this.proj(i.projectId)!).mode === "local" && needsLocalVerification(reason)) throw new WorkError("不登记人工阻塞。请在配置的本地仓库按目标分支逐文件对照并运行专项测试；不要合并回填分支、rebase 或推送。若缺实现，只交付本地缺失部分；另有真实本地阻塞时单独报告。");
      if (!reason) throw new WorkError("请说明阻塞原因和需要人工执行的动作");
      i.humanBlock = { at: now(), reason: reason.slice(0, 1500) };
      const active = i.phases.findLast((r) => r.result === "active");
      if (active) { active.result = "blocked"; active.note = i.humanBlock.reason; active.endedAt = i.humanBlock.at; }
      this.save(i);
      this.addComment(i.id, task.agent, "agent", `阻塞 · 需人工介入：${i.humanBlock.reason}`, task.id);
      this.track(i.id); this.emit("issue");
      return "已推送到首页「要你处理」。请结束本次运行，无需再提交或重试。";
    }
    // 单会话流程：需求理解、计划、评审都在会话里自己完成，Hub 只接「执行完成」这一次汇报
    if (input.phase !== "do" && input.phase !== "test") return `这个流程里「${PHASE_LABEL[input.phase] ?? input.phase}」在你自己的会话里完成，不用向 Hub 汇报。按「单会话交付流程」把五个步骤都做完，最后调用一次 report_phase(phase="do")。`;
    let rec = i.phases.findLast((r) => r.result === "active");
    // 执行记录丢了（运行在交界处被打断）：补上再登记，拒绝的话结论丢失、单子会被当成没走完
    if (!rec && i.status === "in_progress" && input.phase === "do") {
      this.enterPhase(i, "do");
      i.resumeFrom = null;
      this.save(i);
      this.addComment(i.id, "system", "system", "⟳ 「执行」的记录在运行被打断时丢了，按这次汇报补上", task.id);
      rec = i.phases.at(-1)!;
    }
    if (!rec || !i.phase) throw new WorkError("当前没有进行中的阶段");
    // 旧流程留下的阶段（需求理解 / 计划 / 评审）：单会话流程里都在会话内自己完成，不是 Hub 管的阶段。
    // 汇报「执行」时把它收掉、进入执行，而不是和上面的守卫互相推诿（report_phase(do) 说先报评审、report_phase(review) 说不用报）。
    if (input.phase === "do" && i.status === "in_progress" && rec.phase !== "do" && rec.phase !== "test") {
      const legacy = rec.phase;
      rec.result = "cancelled";
      rec.endedAt = now();
      rec.note = rec.note || "单会话流程：该阶段在会话内完成，汇报执行时收口";
      this.enterPhase(i, "do");
      i.resumeFrom = null;
      this.save(i);
      this.addComment(i.id, "system", "system", `⟳ 旧流程留下的「${PHASE_LABEL[legacy]}」阶段在单会话流程里由会话内完成，按这次汇报收口并进入执行`, task.id);
      rec = i.phases.at(-1)!;
    }
    // 上次运行在等验收时结束、验收还在跑或刚跑完：这次汇报执行完成，接上那次验收的结果，不重新排队
    if (input.phase === "do" && rec.phase === "do" && i.pendingQa && (this.qa?.run?.(i.pendingQa)?.status ?? "cancelled") !== "cancelled") {
      const qaRun = i.pendingQa;
      i.pendingQa = null;
      i.retest = false;
      rec.result = "pass"; rec.endedAt = now(); rec.note = input.note;
      this.enterPhase(i, "test");
      i.phases.at(-1)!.qaRun = qaRun;
      this.save(i);
      this.addComment(i.id, "system", "system", `⟳ 接上运行中断前的验收 ${qaRun}，不重新排队`, task.id);
      return this.awaitTest(task, i.id, qaRun, "", this.key(i), signal);
    }
    // Hub 重启时智能体正挂在 report_phase(do) 上等测试：桥重连后会重发这次汇报，接着等原来那次测试，不重新排
    if (input.phase === "do" && rec.phase === "test") {
      if (rec.qaRun && (this.qa?.run?.(rec.qaRun)?.status ?? "cancelled") !== "cancelled") return this.awaitTest(task, i.id, rec.qaRun, "", this.key(i), signal);
      // 还没排上验收就被打断了（重启时正在跑验收前的本地验证）：没有可以接着等的验收。
      // 不能拒绝这次汇报——测试阶段是 Hub 的事，智能体完成不了，会一直卡在「测试中」、测试板块里却没有它。
      // 作废这次测试，按刚交付重新走一遍（本地验证 → 排验收）
      rec.result = "cancelled";
      rec.endedAt = now();
      rec.note = "验收前被中断（服务重启等），重新开始测试";
      this.enterPhase(i, "do");
      this.save(i);
      return this.reportPhaseInner(task, input, signal);
    }
    if (input.phase !== rec.phase && rec.phase === "test") throw new WorkError(`测试由 Hub 执行，你不需要也不能汇报它。验收结果会作为你上一次 report_phase(phase="do") 的返回值给你；如果那次调用已经超时或被取消，再调用一次 report_phase(phase="do")（单独调用、超时设 1 小时），Hub 会接上正在进行的验收。不要自己测，也不要汇报评审`);
    if (input.phase !== rec.phase) throw new WorkError(`当前阶段是「${PHASE_LABEL[rec.phase]}」，请先完成它再汇报（phase="${rec.phase}"）`);
    if (input.result === "fail") throw new WorkError("做完再汇报：result 填 pass。自查发现问题就先改掉、重新验证，再汇报");
    const key = this.key(i);

    rec.result = input.result;
    rec.endedAt = now();
    rec.note = input.note.slice(0, 500);

    if (rec.phase === "do" && i.ciFixSha) {
      // 交回修 CI 后汇报完成：代码必须比失败的那个提交新，否则就是没修
      const p = this.proj(i.projectId);
      const head = p ? await this.workspace.head(p, this.hubKey(i)) : null;
      // 那次失败已经不算数时不拦：项目改成了本地验证、或那次其实是 GitHub 没启动 job（账户原因）。
      // 退回过 2 次还是同一个提交，也放行：交付后门禁会重新验证，真失败照样交回修复（有次数上限），不在这里来回打转
      const stale = !!p && ((deliveryOf(p).ci === "local" && !!deliveryOf(p).testCmd && i.pr?.ci?.source !== "local") || !!i.pr?.ci?.infra);
      if (head && head === i.ciFixSha && !stale && (i.ciFixRejects ?? 0) < 2) {
        i.ciFixRejects = (i.ciFixRejects ?? 0) + 1;
        rec.result = "active";
        rec.endedAt = null;
        this.save(i);
        this.addComment(i.id, "system", "system", `⚠ ${task.agent} 汇报执行完成，但代码还停在 CI 失败的提交 ${head.slice(0, 7)}，没有新的修复。已退回，要求先修复 CI`, task.id);
        return `CI 失败的提交是 ${head.slice(0, 7)}，你的工作目录还停在这个提交上，没有任何修复。CI 的失败是真实的（日志见工作项里负责人的留言），不是重启或环境问题。请复现并修复，提交后再调用 report_phase(phase="do")。确实无法修复时，用 comment_issue 写明原因，等人处理。`;
      }
      if (head && head === i.ciFixSha) this.addComment(i.id, "system", "system", stale ? `代码还停在 ${head.slice(0, 7)}，但那次 CI 失败已经不算数（${i.pr?.ci?.infra ? "GitHub 没有启动 job" : "项目改为本地验证"}），交付时重新验证` : `代码还停在 ${head.slice(0, 7)}，已经退回过 ${i.ciFixRejects} 次，交付时重新验证一次再判断`, task.id);
      i.ciFixSha = null;
      i.ciFixRejects = 0;
    }
    if (rec.phase === "do") {
      // 有代码改动：提交并创建 / 更新 PR
      const out = await this.afterDo(i, task).catch((e) => {
        this.addComment(i.id, "system", "system", `⚠ 提交代码失败：${(e as Error).message}（交付时会再试一次）`);
        return `（提交代码失败：${(e as Error).message}；交付时 Hub 会再试一次，你照常往下推进即可）`;
      });
      if (out && typeof out === "object") {
        // 和主干冲突：留在「执行」阶段，让智能体合并主干、解决冲突后再汇报
        rec.result = "active";
        rec.endedAt = null;
        rec.note = `与主干冲突：${out.conflict.join("、")}`;
        this.save(i);
        this.addComment(i.id, "system", "system", `⚠ 提交前合并最新主干时有冲突（${out.conflict.join("、")}），已退回执行阶段，由 ${task.agent} 解决`, task.id);
        this.learn(i, "与主干冲突", `提交前合并最新主干时这些文件冲突（期间其他工作项合进了主干）：\n${out.conflict.map((f) => `- ${f}`).join("\n")}`);
        this.emit("issue");
        const base = baseOf(this.proj(i.projectId));
        return `你的改动已提交到本地分支，但主干（origin/${base}）在你开发期间有了新提交，合并时这些文件冲突：\n${out.conflict.map((f) => `- ${f}`).join("\n")}\n\n请在当前工作目录执行 \`git fetch origin ${base} && git merge origin/${base}\`，逐个解决冲突（保留双方都需要的改动），提交合并结果，确认测试仍然通过后，再调用 report_phase(phase="do") 重新汇报。不要用 rebase 或强推改写主干历史。`;
      }
      const prMsg = out;
      this.enterPhase(i, "test");
      i.retest = false;
      this.save(i);
      this.emit("issue");
      if (!this.qa && !deliveryOf(this.proj(i.projectId)!).testCmd?.trim()) { const t = i.phases.at(-1)!; t.result = "pass"; t.endedAt = now(); t.note = "没有验证命令也没有测试队列，跳过检查"; return this.finishChecks(i, `${prMsg ?? ""}项目没有验证命令，跳过检查。`); }
      const t = i.phases.at(-1)!;
      // 先跑不花钱的本地验证：过不了就不必让 tester 用模型从头验一遍，直接带着输出退回执行
      const pre = await this.runtime.waiting(task.id, () => this.precheck(i));
      // 拆单时写了检查方式的：命令逐条跑、测试核对写了没有。验证命令没过时不必再跑
      const planned = pre && !pre.ok ? null : await this.runtime.waiting(task.id, () => this.runPlannedChecks(i, pre ? pre.ok : null));
      if (planned?.failed.length) {
        const cur = this.getIssue(i.id)!;
        const trec = cur.phases.findLast((r) => r.phase === "test" && r.result === "active")!;
        trec.result = "fail"; trec.endedAt = now(); trec.note = `${planned.failed.length} 条验收标准的检查没通过`;
        if (cur.pr) cur.pr.checks = "failing";
        const fixes = cur.phases.filter((r) => r.cycle === cur.cycle && r.phase === "test" && r.result === "fail").length;
        if (fixes >= MAX_FIXES) return this.newRound(cur, task, `检查连续 ${fixes} 次未通过（最后一次是验收标准的检查）`);
        this.enterPhase(cur, "do");
        this.save(cur);
        this.emit("phase", { key, result: "fail", phase: "test" });
        return [
          `${prMsg ?? ""}${pre ? `验证命令 \`${pre.cmd}\` 通过了，但` : ""}有 ${planned.failed.length} 条验收标准的检查没有通过（本轮第 ${fixes} 次返工）：`,
          planned.report,
          `逐条改好，在工作目录里自己按上面的检查方式确认一遍，再调用 report_phase(phase="do")。`,
        ].join("\n\n");
      }
      if (pre && !pre.ok) {
        const cur = this.getIssue(i.id)!;
        const trec = cur.phases.findLast((r) => r.phase === "test" && r.result === "active")!;
        trec.result = "fail"; trec.endedAt = now(); trec.note = "验收前的本地验证未通过";
        if (cur.pr) cur.pr.checks = "failing";
        const fixes = cur.phases.filter((r) => r.cycle === cur.cycle && r.phase === "test" && r.result === "fail").length;
        if (fixes >= MAX_FIXES) return this.newRound(cur, task, `测试连续 ${fixes} 次未通过（最后一次是本地验证）`);
        this.enterPhase(cur, "do");
        this.save(cur);
        this.emit("phase", { key, result: "fail", phase: "test" });
        return [
          `${prMsg ?? ""}验收前的本地验证没有通过（本轮第 ${fixes} 次返工），还没有启动验收。下面是命令 \`${pre.cmd}\` 的输出（截取失败部分）：`,
          "```\n" + pre.log + "\n```",
          `先在工作目录里自己跑一遍这条命令，确认全部通过后再调用 report_phase(phase="do")。`,
        ].join("\n\n");
      }
      // 单会话流程：验证命令过了就算检查通过，不再起一个模型从头验一遍（没配验证命令的项目仍走模型验收）
      if (pre?.ok || !this.qa) {
        const cur = this.getIssue(i.id)!;
        const trec = cur.phases.findLast((r) => r.phase === "test" && r.result === "active")!;
        trec.result = "pass"; trec.endedAt = now(); trec.note = pre ? `验证命令 \`${pre.cmd}\` 通过` : "测试队列未启用，跳过检查";
        if (cur.pr) cur.pr.checks = "passing";
        this.emit("phase", { key, result: "pass", phase: "test" });
        return this.finishChecks(cur, `${prMsg ?? ""}${pre ? `验证命令 \`${pre.cmd}\` 通过。` : ""}`);
      }
      // 本地交付：测试环境就是本机开发服务，合并前它跑的还是旧代码，所以合并前只做代码层验收，页面验收放到合并之后
      const localDelivery = deliveryOf(this.proj(i.projectId)!).mode === "local";
      t.qaRun = this.qa.enqueue(this.view(i), i.labels.includes("hotfix") ? "hotfix" : "lifecycle", { ...(localDelivery ? { web: false, stage: "check" as const } : {}), others: this.openSiblings(i) });
      this.save(i);
      this.emit("issue");
      return this.awaitTest(task, i.id, t.qaRun!, prMsg ?? "", key, signal);
    }
    return `已记录「${PHASE_LABEL[rec.phase]}」。`;
  }
  /**
   * 拆单时写好的检查方式逐条执行：命令类在工作目录里跑；测试类核对测试文件和用例写了没有（是否通过以验证命令为准）；
   * 页面操作留给合并后的页面验收，评审判断留给独立评审。没有拆单检查的单返回 null。
   * preOk：验证命令的结果（null = 项目没有验证命令）
   */
  protected async runPlannedChecks(i: Issue, preOk: boolean | null): Promise<{ failed: number[]; report: string } | null> {
    const checks = i.checks ?? [];
    const p = this.proj(i.projectId);
    if (!checks.length || !p?.repo || this.simulate) return null;
    const dir = this.workspace.dir(p, this.hubKey(i));
    if (!existsSync(dir)) return null;
    let wrap = (c: string) => c;
    const G = this.settings.guard();
    if ((G.isolation === "sandbox" || G.isolation === "container") && sandboxAvailable()) {
      const f = join(this.workspace.root, "tmp", `checks-${this.hubKey(i)}.sb`);
      mkdirSync(join(f, ".."), { recursive: true });
      wrap = sandboxShell(writablePaths({ cwd: dir, extra: G.writeAllow ?? [] }), f);
    }
    const results: (CheckResult | null)[] = [];
    const lines: string[] = [];
    const failed: number[] = [];
    for (const [k, c] of checks.entries()) {
      const at = now();
      let r: CheckResult;
      if (c.check === "cmd") {
        const out = await this.workspace.runIn(dir, wrap(c.how), 5 * 60_000, { CI: "true", HUB_ISSUE_KEY: this.hubKey(i) });
        r = { status: out.ok ? "pass" : "fail", note: out.ok ? `\`${c.how}\` 退出码 0` : `\`${c.how}\` 没通过：\n${failureExcerpt(out.output).slice(-1500)}`, at, by: "cmd" };
      } else if (c.check === "test") {
        const { file, name } = testRef(c.how);
        const body = (() => { try { return readFileSync(join(dir, file), "utf8"); } catch { return null; } })();
        if (body === null) r = { status: "fail", note: `没有找到测试文件 ${file}`, at, by: "test" };
        else if (name && !body.includes(name)) r = { status: "fail", note: `${file} 里没有用例 ${name}`, at, by: "test" };
        else r = preOk ? { status: "pass", note: `${c.how} 已写，验证命令通过`, at, by: "test" }
          : { status: "pending", note: `${c.how} 已写；项目没有验证命令，是否通过由评审核对`, at, by: "test" };
      } else if (c.check === "page") r = { status: "pending", note: "合并后由页面验收执行", at, by: "page" };
      else r = { status: "pending", note: "合并前由独立评审判断", at, by: "review" };
      results.push(r);
      if (r.status === "fail") { failed.push(k); lines.push(`${k + 1}. ${c.text}（${CHECK_LABEL[c.check]}）\n${r.note}`); }
    }
    const cur = this.getIssue(i.id)!;
    cur.checkResults = results;
    this.save(cur);
    i.checkResults = results;
    const n = (st: string) => results.filter((x) => x?.status === st).length;
    this.addComment(i.id, "system", "system", `📋 验收标准逐条检查：${n("pass")} 条通过${n("fail") ? `、${n("fail")} 条没通过` : ""}${n("pending") ? `、${n("pending")} 条留给评审或页面验收` : ""}${lines.length ? `\n\n${lines.join("\n\n")}` : ""}`);
    return { failed, report: lines.join("\n\n") };
  }
  /**
   * 验收前的本地验证：在工作项的 worktree 里跑项目的验证命令。
   * 返回 null 表示不适用（没配命令、关掉了、没有工作目录）；结果记在工作项上，合并门禁在同一提交上不再重跑。
   */
  protected async precheck(i: Issue): Promise<{ ok: boolean; cmd: string; log: string } | null> {
    const p = this.proj(i.projectId);
    const dv = p ? deliveryOf(p) : null;
    const cmd = dv?.testCmd?.trim();
    if (!p?.repo || !cmd || dv?.precheck === false || this.simulate) return null;
    const dir = this.workspace.dir(p, this.hubKey(i));
    if (!existsSync(dir)) return null;
    const head = await this.workspace.runIn(dir, "git rev-parse HEAD", 30_000);
    const sha = head.ok ? head.output.trim() : "";
    this.addComment(i.id, "system", "system", `🧪 验收前先跑本地验证：\`${cmd}\``);
    this.emit("issue");
    const t0 = Date.now();
    const r = await this.workspace.runIn(dir, cmd, 30 * 60_000, { HUB_ISSUE_KEY: this.hubKey(i), HUB_ISSUE_SLUG: this.hubKey(i).toLowerCase().replace(/[^a-z0-9]+/g, "_"), CI: "true" });
    const secs = Math.round((Date.now() - t0) / 1000);
    const log = r.ok ? "" : failureExcerpt(r.output).slice(-6000);
    const cur = this.getIssue(i.id)!;
    cur.precheck = { sha, ok: r.ok, at: now() };
    this.save(cur);
    // 调用方手里的工作项对象随后还会被保存：一起记上，免得旧对象把结果覆盖掉（合并门禁就沿用不了）
    i.precheck = cur.precheck;
    this.addComment(i.id, "system", "system", r.ok ? `✅ 本地验证通过（${secs} 秒，提交 ${sha.slice(0, 7)}），开始验收` : `❌ 本地验证未通过（${secs} 秒，提交 ${sha.slice(0, 7)}），不启动验收，退回执行：\n\`\`\`\n${log.slice(-2500)}\n\`\`\``);
    return { ok: r.ok, cmd, log };
  }
  /** 检查都过了：这张单在 Hub 这边的开发就结束了，接下来是交付（独立评审、合并） */
  protected finishChecks(i: Issue, head: string): string {
    i.phase = null;
    i.lifecycleDone = true;
    this.save(i);
    this.emit("issue");
    return `${head}\n合并前 Hub 还会安排一次独立评审，有必须修改的问题会再交回给你。请输出最终交付内容（改了什么、每条验收标准怎么验证的、做了哪些假设），它会作为评论写回工作项，然后结束。`;
  }
  protected newRound(i: Issue, task: Task, why: string): string {
    if (i.cycle >= MAX_CYCLES + (i.extraCycles ?? 0)) {
      i.phase = null;
      this.save(i);
      this.runtime.fail(task.id, `已进行 ${MAX_CYCLES} 轮仍未通过（${why}）`);
      return "已达到最大轮次，本次运行结束。";
    }
    this.addComment(i.id, "system", "system", `✕ ${why}。开始第 ${i.cycle + 1} 轮`, task.id);
    i.cycle += 1;
    this.enterPhase(i, "do");
    this.save(i);
    this.emit("phase", { key: this.key(i), result: "fail", phase: "test" });
    return `${why}\n开始第 ${i.cycle} 轮：先用两三句话说明之前的做法错在哪、这一轮打算怎么改，然后按「单会话交付流程」重新走一遍（重新理解需求 → 计划 → 执行 → 测试 → 自查），做完调用 report_phase(phase="do")。`;
  }

  /** 执行阶段结束：CLI 底座在工作目录里有改动时提交并创建 PR；演示模式下模拟 PR */
  protected async afterDo(i: Issue, task: Task): Promise<string | null | { conflict: string[] }> {
    const p = this.proj(i.projectId)!;
    const agent = this.store.getAgent(task.agent);
    if (this.workspace.enabledFor(p, agent)) {
      const res = await this.workspace.commitAndPush(p, this.hubKey(i), `${this.key(i)}: ${i.title}`);
      if (!res) return null;
      if ("conflict" in res && res.conflict) return { conflict: res.conflict };
      // 实际改了哪些文件（相对基线）：目标页对照计划范围、找出撞车
      const diff = await this.workspace.runIn(this.workspace.dir(p, this.hubKey(i)), `git diff --name-only origin/${baseOf(p)}...HEAD`, 30_000).catch(() => null);
      if (diff?.ok) {
        i.changedFiles = diff.output.split("\n").map((x) => x.trim()).filter(Boolean).slice(0, 500);
        // 改了拆单范围外的文件：留个提醒；其中有正被别的单改着的，合并时可能冲突，点名
        const planned = [...(i.scope?.modify ?? []), ...(i.scope?.add ?? [])];
        const outside = planned.length ? i.changedFiles.filter((f) => !planned.some((pf) => f === pf || f.startsWith(`${pf}/`))) : [];
        const seen = new Set(i.outsideNoted ?? []);
        const fresh = outside.filter((f) => !seen.has(f));
        if (fresh.length) {
          i.outsideNoted = [...seen, ...fresh];
          const others = this.issues().filter((x) => x.id !== i.id && x.projectId === i.projectId && (x.status === "in_progress" || (x.status === "in_review" && x.pr?.state === "open")));
          const clash = fresh.map((f) => ({ f, by: others.filter((x) => this.fileClaims(x).includes(f)).map((x) => this.key(x)) })).filter((x) => x.by.length);
          this.addComment(i.id, "system", "system", `⚠ 改了拆单范围外的文件：${fresh.slice(0, 6).map((f) => `\`${f}\``).join("、")}${fresh.length > 6 ? ` 等 ${fresh.length} 个` : ""}${clash.length ? `。其中 ${clash.map((c) => `\`${c.f}\` 正被 ${c.by.join("、")} 改着`).join("；")}，合并时可能冲突` : ""}`);
        }
      }
      const dv = deliveryOf(p);
      const gen = res.generated.lines ? `（其中 ${res.generated.files} 个锁文件 / 生成文件共 ${res.generated.lines} 行，不计入改动行数）` : "";
      if (dv.mode !== "pr") {
        // 不开 PR：本地合并或只推分支。用 number=0 的占位记录，后续测试、评审、合并照常走
        i.pr = { number: 0, branch: res.branch, state: "open", checks: "pending", tests: null, additions: res.additions, deletions: res.deletions, files: res.files, generated: res.generated, testLines: res.tests, local: dv.mode };
        this.save(i);
        this.addComment(i.id, "system", "system", dv.mode === "local"
          ? `✓ 已提交到本地分支 ${res.branch}，+${res.additions} −${res.deletions}，${res.files} 个文件${gen}。评审通过后合并进 ${dv.localPath} 的 ${baseOf(p)}，不推远端`
          : `↗ 已推送分支 ${res.branch}（未开 PR），+${res.additions} −${res.deletions}，${res.files} 个文件${gen}`);
        return dv.mode === "local" ? `改动已提交到本地分支 ${res.branch}。` : `已推送分支 ${res.branch}。`;
      }
      const pr = i.pr?.state === "open" && !i.pr.local ? i.pr : await this.github.createPR(p.repo!.fullName, { title: `${this.key(i)}: ${i.title}`, head: res.branch, base: baseOf(p), body: `${i.description}\n\n${i.github ? `Refs #${i.github.number}（由 Agent Hub 在最终验收后关闭，不随 PR 合并自动关闭）` : ""}` }).then((r) => ({ number: r.number, adopted: r.adopted, branch: res.branch, state: "open" as const, checks: "pending" as const, tests: null, additions: res.additions, deletions: res.deletions, files: res.files }));
      const { adopted, ...prRec } = pr as typeof pr & { adopted?: boolean };
      i.pr = { ...prRec, additions: res.additions, deletions: res.deletions, files: res.files, generated: res.generated, testLines: res.tests };
      this.save(i);
      this.addComment(i.id, "system", "system", `↗ ${adopted ? `分支上已经有打开的 PR #${i.pr.number}，已接管并推送最新代码` : `已提交 PR #${i.pr.number}`}（${res.branch} → ${baseOf(p)}），+${res.additions} −${res.deletions}，${res.files} 个文件${gen}${res.tests.lines ? `，其中测试 ${res.tests.lines} 行` : ""}`);
      return `已提交 PR #${i.pr.number}。`;
    }
    if (this.simulate && p.repo && (["developer", "frontend-dev", "backend-dev", "devops"].includes(task.agent) || i.labels.includes("bug")) && !i.pr) {
      const add = 20 + Math.floor(Math.random() * 180);
      p.simGhNext = (p.simGhNext ?? 100) + 1;
      this.saveProj(p);
      i.pr = { number: p.simGhNext, branch: `agent/${this.hubKey(i).toLowerCase()}`, state: "open", checks: "pending", tests: null, additions: add, deletions: Math.floor(add / 5), files: 1 + Math.floor(Math.random() * 6), simulated: true };
      this.save(i);
      this.addComment(i.id, "system", "system", `↗ 已提交 PR #${i.pr.number}（${i.pr.branch}），+${i.pr.additions} −${i.pr.deletions}，${i.pr.files} 个文件`);
      return `已提交 PR #${i.pr.number}。`;
    }
    return null;
  }

}
