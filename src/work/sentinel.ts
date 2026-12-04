/**
 * 哨兵与启动恢复：运行健康、超时处理、失败重试、花费明细、重启后的对账
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */
import type { Agent, Task } from "../types.ts";
import { devArea} from "../roles.ts";
import { findLeftovers, reapLeftovers, findHogs, type Leftover } from "../reaper.ts";
import { randomUUID } from "node:crypto";
import { HOG_MB, ME, TERMINAL, WorkError, now, reworkTotal} from "./core.ts";
import { WorkHandoff } from "./handoff.ts";

import { type CostRow, type HubDefect, type Issue, PHASE_LABEL, type Phase, migrateHold, migrateReworks, modelLabel } from "./core.ts";
export abstract class WorkSentinel extends WorkHandoff {
  // ======================= 哨兵用 =======================
  // testing：智能体在等 Hub 干活（验收、视觉评审、交付收尾、等 CI…），不是卡住——它的运行在这期间没有心跳。
  // 12-01 OPS-376：测试刚过、视觉评审还在做，哨兵判「无响应」把运行停了，评审阶段没建起来，评审结论登记不进去
  health() {
    return this.store.listTasks({ status: "running", limit: 500, lean: true }).filter((t) => t.issueId != null && t.parentId === null).map((t) => {
      const i = this.getIssue(t.issueId!);
      if (!i) return null;
      const rec = i.phases.findLast((p) => p.result === "active");
      const mins = (iso: string) => (Date.now() - new Date(iso).getTime()) / 60000;
      const lastChild = this.store.listTasks({ rootId: t.id, limit: 1, lean: true })[0];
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
  /** One projected cost snapshot per scan batch, not a history query per open card. */
  protected scanBudget(projectId: string): (i: Issue) => boolean {
    const b=this.cfg().budget, costs=this.reading(()=>this.costs());
    const daily=b.daily && this.settings.spent(costs)>=b.daily;
    const project=b.perProject[projectId] && this.settings.spent(costs,projectId)>=b.perProject[projectId];
    const ok=new Map<number,boolean>();
    return i=>{
      if (daily || project) return false;
      if (!b.perIssue || !this.store.lastIssueRun(i.id)) return true;
      if (!ok.has(i.id)) ok.set(i.id,this.runsOf(i.id).reduce((n,t)=>n+this.runCost(t),0)<b.perIssue);
      return ok.get(i.id)!;
    };
  }
  async retryFailed(ref: string) {
    const i = this.find(ref);
    if (i.status !== "todo" || !i.assignee || i.humanBlock || this.goalPaused(i) || this.pauseStarts || this.cfg().paused || this.memoryLow() || this.activeRun(i.id) || this.preparing.has(i.id) || this.depsPending(i).length || this.fileBlockers(i).length) return false;
    // 预算挡着：停在原地等恢复，不反复宣布「自动重试」（重试也起不来，只会刷屏）
    if (this.budgetBlockedFor(i)) return false;
    const last = this.runsOf(i.id).at(-1);
    this.addComment(i.id, "sentinel", "system", last?.status === "completed" ? "🛡 哨兵：上次运行没有走完生命周期就结束了，自动重试"
      : last?.status === "cancelled" ? `🛡 哨兵：上次运行被中断（服务重启等），从「${PHASE_LABEL[i.resumeFrom ?? ""] ?? "中断处"}」继续`
      : "🛡 哨兵：上次运行失败（非需求问题），自动重试");
    return !!(await this.startRun(i, "哨兵"));
  }
  /** 升级后用的底座和模型；没开、底座没配置、或智能体本来就在用它时返回 null */
  protected boostTarget(agent: string | null | undefined): { runtime: string; model: string } | null {
    const S = this.cfg(), E = S.escalation, a = agent ? this.store.getAgent(agent) : null;
    if (!a || !E?.on) return null;
    const cur = { runtime: a.runtime ?? "builtin", model: a.cliModel ?? "" };
    const same = (t: { runtime: string; model: string } | null | undefined) => !!t && t.runtime === cur.runtime && (t.model ?? "") === cur.model;
    const usable = (t: { runtime: string; model: string }) => t.runtime === "builtin" || !!S.runtimes[t.runtime]?.template;
    // 配置的升级目标：角色已经授权、且不是它现在用的那个
    if (E.runtime && S.runtimes[E.runtime]?.template) {
      const target = { runtime: E.runtime, model: E.model ?? "" };
      if (same(target)) return null; // 本来就在用升级目标：不用动
      if (a.allowedModels?.some((c) => c.runtime === target.runtime && c.model === target.model)) return target;
    }
    // 配置目标没授权给这个角色（比如升级模型只开给了别的角色）：退到它自己允许的模型里第一个和现在不同的，
    // 而不是直接放弃升级——否则「先升级模型再重做」在没授权时会静默变成「什么都不做」
    const alt = (a.allowedModels ?? []).find((c) => !same(c) && usable(c));
    return alt ? { runtime: alt.runtime, model: alt.model } : null;
  }
  /** 运行开始时：已升级的工作项，负责它的智能体换用升级模型（只换底座和模型，角色、提示词、技能不变） */
  protected agentFor(task: Task, agent: Agent, explain?: (reason: string) => void): Agent | null {
    if (task.issueId == null || task.parentId !== null || task.source !== "issue") return null;
    const i = this.getIssue(task.issueId);
    if (!i) return null;
    if (i.boost) {
      const b = this.boostTarget(agent.name);
      explain?.(`返工升级：${i.boost.reason}${b ? "" : "（采用角色默认配置）"}`);
      return b ? { ...agent, runtime: b.runtime, cliModel: b.model } : null;
    }
    // 小单分流：只换开发的模型，返工满次数后照常升级回强模型
    const sm = i.assignee === agent.name ? this.smallTarget(i) : null;
    if (sm) explain?.(`小单分流：预计 ${i.size} 行，范围已确定，验收项均可用命令或测试检查`);
    return sm ? { ...agent, runtime: sm.runtime, cliModel: sm.model } : null;
  }
  /**
   * 拆单建的小单改用便宜模型：难的部分（读代码、划范围、定检查方式）拆单时已经由强模型做完，
   * 剩下的是在划定的文件里按标准改代码，做错了命令 / 测试检查会拦下来。
   * 条件：有范围和检查方式、每条标准都是命令或测试、预计行数不超过上限、不是前端（页面要人眼判断）
   */
  smallTarget(i: Issue): { runtime: string; model: string } | null {
    const S = this.cfg(), T = S.smallTickets;
    if (!T?.on || !T.runtime || !S.runtimes[T.runtime]?.template) return null;
    if (i.assignee === "frontend-dev" || devArea(i) === "frontend-dev") return null;
    if (!this.smallAllowed(i)) return null;
    const target = { runtime: T.runtime, model: T.model ?? "" };
    // 没拆过单的：看开工前的难易判断
    if (!i.scope) return i.difficulty?.level === "simple" ? target : null;
    if (!i.checks?.length || !i.size || i.size > (T.maxLines || 300)) return null;
    if (!i.checks.every((c) => c.check === "cmd" || c.check === "test")) return null;
    return target;
  }
  /**
   * 没拆过单的单（Linear 导入、手建）第一次开工前，用便宜模型判断难易，只判一次。
   * 简单 = 需求明确、改动集中、能用命令或单测验证、不碰迁移 / 鉴权 / 资金 / 并发 / 跨模块重构、不是页面视觉。
   * 判断失败按普通处理（照旧用智能体自己的模型）
   */
  private smallAllowed(i: Issue) {
    const a = i.assignee && this.store.getAgent(i.assignee), t = this.cfg().smallTickets;
    return !!a && !!t && ((a.runtime === t.runtime && a.cliModel === t.model) || a.allowedModels?.some(c => c.runtime === t.runtime && c.model === t.model));
  }
  protected async rateDifficulty(i: Issue): Promise<void> {
    const S = this.cfg(), T = S.smallTickets;
    // 每张单只判一次。早就在跑的老单（开关打开之前就开工过）没记录也补判，
    // 但返工 ≥2 次说明便宜模型撑不住，不补判；拆过单的走 smallTarget 的 scope 分支
    if (this.simulate || !T?.on || !this.smallAllowed(i) || i.scope || i.difficulty || this.reworks(i).total > 1) return;
    if (i.assignee === "frontend-dev" || devArea(i) === "frontend-dev") return;
    const prompt = [
      "判断这张开发工作项的难度，决定交给便宜模型还是强模型做。",
      "simple（便宜模型能做好）：需求和验收标准写得明确；改动集中在一两个文件、一个函数或一处逻辑；能用命令或单元测试验证；不涉及数据库迁移、鉴权与权限、金额计费、并发与幂等、跨模块重构、新架构；不是页面视觉与交互设计。",
      "hard：需要设计方案、跨多个模块、涉及上面任一高风险领域、或者需求本身还模糊。",
      "normal：介于两者之间。拿不准时选 normal。",
      `标题：${i.title}`,
      i.labels.length ? `标签：${i.labels.join("、")}` : "",
      `描述：\n${(i.description || "（无）").slice(0, 3000)}`,
      '只输出一行 JSON：{"level":"simple|normal|hard","reason":"一句话"}',
    ].filter(Boolean).join("\n\n");
    try {
      const text = await this.runtime.quickAsk("claude-haiku-5-5", prompt, 60_000);
      const o = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? "{}") as { level?: string; reason?: string };
      const level = (["simple", "normal", "hard"] as const).find((v) => v === o.level);
      if (!level) return;
      i.difficulty = { level, reason: String(o.reason ?? "").slice(0, 200), at: now() };
      this.save(i);
      if (level === "simple") this.addComment(i.id, "system", "system", `🪶 ${this.runsOf(i.id).length ? "补判（之前没记录难易）" : "开工前判断"}为简单任务（${i.difficulty.reason}），交给 ${T.runtime} ${T.model ?? ""} 做；返工 ${S.escalation?.reworks || 2} 次会升级回强模型`);
    } catch { /* 判断失败：按普通处理 */ }
  }
  /** 测试 / 评审未通过、CI 修复、资深评审退回，合计返工了几次 */
  protected reworks(i: Issue) {
    const tests = i.phases.filter((r) => r.result === "fail" && (r.phase === "test" || r.phase === "review")).length;
    const ci = reworkTotal(i, "ci"), senior = reworkTotal(i, "senior");
    return { tests, ci, senior, total: tests + ci + senior };
  }
  /** 还能不能升级（没升级过，且设置里有可用的升级模型） */
  canBoost(i: Issue) { return !i.boost && !!this.boostFor(i); }
  /** 这张单升级后用什么：设置里的升级模型；小单的升级模型和智能体自己的一样时，升级就是回到智能体自己的模型 */
  protected boostFor(i: Issue): { runtime: string; model: string } | null {
    // 分阶段的单：执行层固定用项目的执行模型（现在是 deepseek），返工不再升级回强模型——
    // 返工多说明需求理解/规划不到位（已改为规划层出细活 + 不合格规划打回），不是换模型能修的。
    // 以前这里回 policy.strong，卡片上会写「改由 claude-opus 接手」而实际还在 deepseek 上跑（agentFor 又拦了回去），纯误导。
    if (i.staged) return null;
    const b = this.boostTarget(i.assignee);
    if (b) return b;
    const a = this.smallTarget(i) && i.assignee ? this.store.getAgent(i.assignee) : null;
    return a ? { runtime: a.runtime ?? "builtin", model: a.cliModel ?? "" } : null;
  }
  /** 标记升级并留言；调用方负责保存。返回是否真的升级了 */
  protected boost(i: Issue, reason: string): boolean {
    const b = this.boostFor(i);
    if (i.boost || !b) return false;
    const to = `${b.runtime}${b.model ? ` ${b.model}` : ""}`;
    i.boost = { at: now(), reason, to };
    this.addComment(i.id, "system", "system", `⬆ ${reason}，这张单之后改由 ${to} 接手（仍是 ${i.assignee} 的角色和技能，只换模型）`);
    return true;
  }
  /** 每次开始运行前看一眼质量信号：返工次数到了、或连续没跑完，就升级 */
  protected maybeBoost(i: Issue) {
    if (!this.canBoost(i)) return;
    const r = this.reworks(i), need = Math.max(1, this.settings.get().escalation.reworks || 2);
    if (r.total >= need) {
      const parts = [r.tests ? `检查未通过 ${r.tests} 次` : "", r.ci ? `CI 修复 ${r.ci} 次` : "", r.senior ? `资深评审退回 ${r.senior} 次` : ""].filter(Boolean);
      this.boost(i, `已经返工 ${r.total} 次（${parts.join("、")}）`);
    } else if (this.failStreak(i) >= 2) this.boost(i, `连续 ${this.failStreak(i)} 次运行没有跑完`);
  }
  /**
   * 编号重复（计数器曾被旧对象写回退回去）：同一个编号的单共用工作树和分支。
   * 每组里有 PR 的保留原编号——分支和验收记录已经按这个编号建了；
   * 没有 PR、没结束、此刻没在跑的换一个新编号，以后各用各的目录。
   */
  // ---------- Hub 自身的缺陷：记在「运行诊断」，不混进项目工作项 ----------
  hubDefectAdd(input: { title: string; detail: string; where?: string; agent: string; issue: string | null; projectId: string | null }): HubDefect {
    const d: HubDefect = { id: randomUUID(), at: now(), status: "open", title: input.title.trim().slice(0, 200), detail: input.detail.trim().slice(0, 8000), where: input.where?.slice(0, 40), agent: input.agent, issue: input.issue, projectId: input.projectId };
    this.store.docPut("hub_defects", d.id, d);
    this.emit("issue");
    return d;
  }
  hubDefects(): HubDefect[] { return this.store.docList<HubDefect>("hub_defects").sort((a, b) => b.at.localeCompare(a.at)); }
  hubDefectSet(id: string, status: HubDefect["status"], by = ME): HubDefect {
    const d = this.store.docGet<HubDefect>("hub_defects", id);
    if (!d) throw new WorkError("没有这条 Hub 缺陷记录");
    const cur: HubDefect = { ...d, status, by, doneAt: status === "open" ? undefined : now() };
    this.store.docPut("hub_defects", cur.id, cur);
    this.emit("issue");
    return cur;
  }
  protected fixDuplicateNumbers(): string[] {
    const out: string[] = [];
    for (const p of this.projectsRaw()) {
      const groups = new Map<number, Issue[]>();
      for (const i of this.issues().filter((x) => x.projectId === p.id)) groups.set(i.number, [...(groups.get(i.number) ?? []), i]);
      const max = Math.max(0, ...[...groups.keys()]);
      const fresh = this.proj(p.id)!;
      if (fresh.nextNumber <= max) fresh.nextNumber = max + 1;
      for (const list of groups.values()) {
        if (list.length < 2) continue;
        // 编号的主人：分支已经按它提交过（有 PR，合并了的验收记录也挂在这个编号上）。
        // 没有 PR 的单在这个目录里没有成果，换新编号只是以后各用各的目录；正在跑的不动（下次启动再看），结束了的不管
        const owns = (i: Issue) => !!i.pr;
        const keep = [...list].sort((a, b) => Number(owns(b)) - Number(owns(a)) || a.createdAt.localeCompare(b.createdAt))[0];
        for (const i of list) {
          if (i === keep || owns(i) || i.status === "done" || i.status === "canceled" || this.activeRun(i.id)) continue;
          const old = this.hubKey(i);
          i.number = fresh.nextNumber++;
          this.save(i);
          this.addComment(i.id, "system", "system", `🔢 Hub 编号 ${old} 和别的单重复了（会共用工作目录和分支），这张单还没开工，改用 ${this.hubKey(i)}`);
          out.push(`${this.key(i)}（${old} → ${this.hubKey(i)}）`);
        }
      }
      this.saveProj(fresh);
    }
    return out;
  }
  /**
   * 哨兵每轮调用：智能体还在跑、它拉起的某个进程超过 HOG_MB 的，在工作项里提醒一次（智能体下次读评论能看到），
   * 不结束它——可能是确实需要的大任务。整机内存紧张时靠「不开新单」兜底（memoryLow）
   */
  noteHogs(find: typeof findHogs = findHogs): Leftover[] {
    const list = find((id) => { const t = this.store.getTask(id); return !!t && !TERMINAL.has(t.status); }, HOG_MB);
    const alive = new Set(list.map((x) => x.pid));
    for (const pid of this.hogsNoted) if (!alive.has(pid)) this.hogsNoted.delete(pid);
    const fresh = list.filter((x) => !this.hogsNoted.has(x.pid));
    for (const x of fresh) {
      this.hogsNoted.add(x.pid);
      const t = this.store.getTask(x.taskId);
      const root = t?.parentId ? this.store.getTask(t.rootId) ?? t : t;
      if (root?.issueId == null) continue;
      this.addComment(root.issueId, "system", "system", `⚠ ${t?.agent ?? "智能体"} 拉起的进程占了 ${x.rssMb} MB 内存（超过 ${Math.round(HOG_MB / 1024)} GB）：\n- \`${x.cmd.slice(0, 160)}\`\n本机所有工作项共用内存。如果不是确实需要，只跑和改动相关的测试文件，不要用 \`--root /\` 或扫整个仓库的命令。Hub 不会结束它。`);
    }
    return fresh;
  }
  /**
   * 哨兵每轮调用：结束智能体运行完留下的进程（自测起的 nuxt dev、vitest、浏览器……）。
   * 认 HUB_TASK_ID 环境变量，任务结束超过 1 分钟还活着的才动。详见 reaper.ts
   */
  reapLeftovers(): Leftover[] {
    const list = findLeftovers((id) => {
      const t = this.store.getTask(id);
      return t && TERMINAL.has(t.status) ? Date.parse(t.updatedAt) : null;
    });
    const done = reapLeftovers(list, this.reaped);
    // 首次结束的才留言（SIGKILL 补刀不重复说），按工作项归拢
    const fresh = done.filter((x) => this.reaped.get(x.pid) === undefined || Date.now() - this.reaped.get(x.pid)! < 5_000);
    const byIssue = new Map<number, Leftover[]>();
    for (const x of fresh) {
      const t = this.store.getTask(x.taskId);
      const root = t?.parentId ? this.store.getTask(t.rootId) ?? t : t;
      if (root?.issueId != null) byIssue.set(root.issueId, [...(byIssue.get(root.issueId) ?? []), x]);
    }
    for (const [id, xs] of byIssue) {
      const big = xs.filter((x) => x.rssMb >= 50).sort((a, b) => b.rssMb - a.rssMb);
      const mb = xs.reduce((n, x) => n + x.rssMb, 0);
      this.addComment(id, "system", "system", `🧹 回收了智能体运行结束后留下的 ${xs.length} 个进程（约 ${mb} MB）${big.length ? `：\n${big.slice(0, 5).map((x) => `- \`${x.cmd.slice(0, 120)}\`（${x.rssMb} MB）`).join("\n")}` : ""}\n自己起的开发服务、测试用完请关掉。`);
    }
    return done;
  }
  /**
   * 花费明细：要扫上千条任务，而状态接口、预算判定、看板都会叫它（实测占首页 CPU 的 10%）。
   * 一次读取期间只算一遍；跨请求不复用——预算判定要看到刚结束那笔花费，不能喂它几秒前的旧账。
   */
  costs(): CostRow[] {
    if (this.pin) return (this.pin.costs ??= this.computeCosts());
    return this.computeCosts();
  }
  private computeCosts(): CostRow[] {
    // 每条运行都要找到所属工作项：用快照里的工作项和一次算好的编号，不再逐条查库（原来要一秒多）
    const byId = new Map(this.issues().map((i) => [i.id, i]));
    const keys = new Map<number, string>();
    const tasks = this.store.listTaskCosts(5000);
    const issueOf = new Map(tasks.filter((t) => !t.parentId).map((t) => [t.id, t.issueId]));
    return tasks.map((t) => {
      const issueId = t.parentId ? issueOf.get(t.rootId) ?? this.store.getTask(t.rootId)?.issueId ?? null : t.issueId;
      const i = issueId != null ? byId.get(issueId) : undefined;
      if (i && !keys.has(i.id)) keys.set(i.id, this.key(i));
      return { key: i ? keys.get(i.id)! : null, projectId: i?.projectId ?? null, agent: t.agent, cost: t.cost, startedAt: t.createdAt, model: modelLabel(t), status: t.status, sub: !!t.parentId };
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

  /**
   * 构造时调用：只修正记录与事实对不上的地方。「接下来谁接着推」不在这里决定——
   * 重启打断的单由交接记录统一判定、接好验收队列后由 resumeAfterRestart 接着推（见 docs/handoff-design.md 第三步）。
   */
  protected reconcile() {
    // 负责人代为决定是内置底座的调用，重启时不会交接：做到一半被打断的，记录已标为「问过」、再也不会问。
    // 还在等人的统统重新交给负责人（决定过的单状态已经变了，不会有未结束的等人记录）
    const reopened = this.store.handoffsOpen().filter((h) => h.rescue === "lead" && h.handled);
    for (const h of reopened) this.store.handoffPatch(h.id, { handled: 0 });
    if (reopened.length) console.log(`[系统] ${reopened.length} 条等人的记录重新交给负责人决定`);
    // 旧数据：四个返工计数器折成返工记录
    let migrated = 0;
    for (const i of this.issues()) if ([migrateReworks(i as unknown as Record<string, unknown>), migrateHold(i as unknown as Record<string, unknown>)].some(Boolean)) { this.save(i); migrated++; }
    if (migrated) console.log(`[系统] ${migrated} 张工作项的旧字段（返工次数、开工等待标记）改为新结构`);
    // 「等空位 / 等内存」只对待办有意义（startQueued 只从待办里挑）：别的状态上留着的是旧数据，卡片会一直显示在排队
    let stale = 0;
    for (const i of this.issues()) if ((i.hold?.kind === "slot" || i.hold?.kind === "memory") && i.status !== "todo") { i.hold = null; this.save(i); stale++; }
    if (stale) console.log(`[系统] 清掉 ${stale} 张非待办工作项上残留的「等空位」标记`);
    const renum = this.fixDuplicateNumbers();
    if (renum.length) console.log(`[系统] ${renum.length} 张还没开工的工作项和别的单共用编号，已换新编号：${renum.join("、")}`);
    const healed = this.healActiveRuns();
    if (healed) console.warn(`修正了 ${healed} 个「在跑却显示待办」的工作项`);
  }


}
