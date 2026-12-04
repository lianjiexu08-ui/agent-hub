/**
 * 运行的输入：任务说明、技能、续跑与催促提示、会话钩子
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */
import type { Agent} from "../types.ts";
import { isTransientError, quotaReset} from "../transient.ts";
import { randomUUID } from "node:crypto";
import { TERMINAL, describeTool, now} from "./core.ts";
import type { Task } from "../types.ts";
import { AREA_SKILLS, devArea } from "../roles.ts";
import { DEFAULT_SKILLS } from "../settings.ts";
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { planKey, planSummary } from './staged-delivery.ts';
import { WorkActions } from "./actions.ts";

import { FLOW_SKILL, type Issue, deliveryOf, localDeliveryRule, PHASE_LABEL, PRIORITY_LABEL, SINGLE_GUIDE, WAITING_FOR_SOMEONE } from "./core.ts";
export abstract class WorkInput extends WorkActions {
  /** 写入隔离拦下了越界写入：在工作项里留一条记录（哪次运行、想写哪里） */
  sandboxDenied(task: Task, paths: string[]) {
    const root = task.parentId ? this.store.getTask(task.rootId) ?? task : task;
    if (root.issueId == null) return;
    this.addComment(root.issueId, "system", "system", `🔒 写入隔离拦下了 ${task.agent} 对工作目录之外的写入（运行 ${task.id.slice(0, 8)}）：\n${paths.map((p) => `- \`${p}\``).join("\n")}\n智能体只能修改这个工作项的目录。确实需要写的目录，可以在 设置 → 安全护栏 → 额外允许写入的目录 里加上。`, root.id);
  }
  sessionStarted(task: Task, id: string) {
    const i = task.issueId != null ? this.getIssue(task.issueId) : undefined;
    if (i?.session?.id === id && !i.session.started) { i.session = { ...i.session, started: true }; this.save(i); }
    const alt = i && Object.entries(i.altSessions ?? {}).find(([, a]) => a.id === id && !a.started);
    if (i && alt) { i.altSessions = { ...i.altSessions, [alt[0]]: { ...alt[1], started: true } }; this.save(i); }
  }
  /** 内置底座续跑：把被中断那次运行的对话装回去（去掉末尾没有结果的工具调用），再接上新的一句 */
  resumeMessagesFor(task: Task): BetaMessageParam[] | null {
    if (task.issueId == null || task.parentId !== null || task.source !== "issue") return null;
    const s = this.getIssue(task.issueId)?.session;
    if (!s?.prevTask || s.agent !== task.agent) return null;
    const msgs = this.store.getMessages(s.prevTask);
    if (msgs.length < 2) return null;
    const out = msgs.slice();
    // 末尾是带工具调用的助手消息（结果没回来就被打断了）：去掉，不然接口会报缺少 tool_result
    while (out.length && out.at(-1)!.role === "assistant") out.pop();
    // 末尾是工具结果：后面要接新的用户消息，合并成同一条用户消息
    const tail = out.at(-1);
    const add = { type: "text" as const, text: task.input };
    if (tail?.role === "user") out[out.length - 1] = { role: "user", content: [...(Array.isArray(tail.content) ? tail.content : [{ type: "text" as const, text: String(tail.content) }]), add] as never };
    else out.push({ role: "user", content: task.input });
    return out;
  }
  protected builtinHasHistory(taskId?: string | null): boolean {
    return !!taskId && this.store.getMessages(taskId).length > 1;
  }

  protected buildInput(i: Issue, resume = false): string {
    const p = this.proj(i.projectId)!;
    const parts = [`你被分配了工作项 ${this.key(i)}：${i.title}`, `项目：${p.name}　优先级：${PRIORITY_LABEL[i.priority]}${i.labels.length ? `　标签：${i.labels.join("、")}` : ""}`];
    if (i.parentId) { const par = this.getIssue(i.parentId); if (par) parts.push(`父工作项：${this.key(par)} ${par.title}\n${par.description.slice(0, 1500)}`); }
    parts.push(`## 描述\n${i.description.trim() || "（无）"}`);
    // 被越多次经历印证的经验越靠前
    const knowledge = this.settings.knowledge(p.id).filter((k) => k.on).sort((a, b) => (b.hits ?? 1) - (a.hits ?? 1));
    if (knowledge.length) parts.push(`## 项目知识（务必遵守）\n${knowledge.map((k) => `- [${k.kind}] ${k.text}${(k.hits ?? 1) > 1 ? `（已发生 ${k.hits} 次）` : ""}`).join("\n")}`);
    const comments = this.comments(i.id).filter((c) => c.kind === "user" || c.kind === "lead").slice(-10);
    if (comments.length) parts.push(`## 讨论记录（较早 → 较新）\n${comments.map((c) => `[${c.author}] ${c.body.slice(0, 1500)}`).join("\n\n")}`);
    const review = i.reviewFeedback;
    if (review && (!review.requirementKey || review.requirementKey === planKey(i))) parts.push(
      `## 独立评审退回（提交 ${review.sha?.slice(0, 12) ?? "当前工作区"}）\n${review.body}\n\n逐条修复其中的阻塞项，并分别给出修改与验证证据。只有合并主干、改写提交或重复原交付说明不算修复。`,
    );
    if (resume && i.phase) parts.push(`## 进度\n这是第 ${i.cycle} 轮，此前阶段的结论：\n${i.phases.filter((r) => r.cycle === i.cycle && r.result === "pass").map((r) => `- ${PHASE_LABEL[r.phase]}：${r.note}`).join("\n") || "（无）"}\n请从「${PHASE_LABEL[i.phase]}」阶段继续（工作目录里保留着之前的改动，先查看现状再接着做，不要从头重来）。`);
    const owed = (i.followUps ?? []).filter((f) => !f.done);
    if (owed.length) parts.push(`## 别的工作项在等你的数据\n下面这些验收标准要用这张单取回的数据 / 环境才能验证。这张单拿到数据后，在执行阶段里顺带用它重跑这几条，把结论（通过 / 仍然出现，附证据）用 comment_issue 写到对应的工作项上：\n${owed.map((f) => { const s = this.getIssue(f.fromId); return `- ${s ? this.key(s) : "?"}「${f.title}」：${f.note.slice(0, 600)}`; }).join("\n")}`);
    const fails = this.testFailures(i);
    if (fails.length) parts.push(`## 之前检查未通过的记录（返工时务必逐条对照，不要重复之前的改法）\n${fails.map((x) => `第 ${x.cycle} 轮：\n${x.report}`).join("\n\n").slice(0, 12000)}`);
    // 受保护路径的改动要人放行：让智能体知道边界，别把格式化、顺手重构带进这些文件，整张单因此卡在人这里
    const G = this.settings.guard();
    if (G.protectedPaths.length) parts.push(`## 受保护路径
${G.protectedPaths.map((g) => `\`${g}\``).join("、")} 下的改动要人确认后才能合并。只有需求确实需要时才改这些文件；不要对它们跑格式化、调整缩进或换行、做与需求无关的整理。确实需要改时，在汇报里说明改了什么、为什么。`);
    // 五个步骤写在技能里（界面上可以改）；被删了就用内置的那份
    const flow = this.settings.skill(FLOW_SKILL) ?? DEFAULT_SKILLS.find((x) => x.id === FLOW_SKILL);
    if (i.staged?.plan) parts.push('## 已完成规划 → 执行交接', planSummary(i.staged.plan), '按上述范围实现并自测，完成后 report_phase(do)。Hub 独立执行 QA 和 Review，不要另起重复的规划或评审。');
    else { if (flow) parts.push(flow.instructions); parts.push(SINGLE_GUIDE); }
    // 交付前 Hub 在工作目录里跑的验证命令：告诉智能体，让它汇报前自己先跑同一条
    const dv = deliveryOf(p), verify = dv.testCmd?.trim();
    if (verify && (dv.precheck !== false || dv.ci === "local")) parts.push(`## 验证命令\n你汇报 report_phase(phase="do") 后，Hub 会在工作目录里执行：\n\`\`\`\n${verify}\n\`\`\`\n退出码 0 才算通过。汇报前自己先跑一遍。`);
    if (dv.mode === "local") parts.push(localDeliveryRule(p));
    return parts.join("\n\n");
  }

  protected async continuation(task: Task, finalText = ""): Promise<string | null> {
    if (task.issueId == null || task.parentId !== null) return null;
    const i = this.getIssue(task.issueId);
    // 正在等人回答（需求确认等）时不催
    if (!i || i.humanBlock || i.lifecycleDone || !i.phase || (i.staged && task.agent==='planner')) return null;
    const n = (this.nudges.get(task.id) ?? 0) + 1;
    this.nudges.set(task.id, n);
    if (n > 3) return null;
    this.addComment(i.id, "system", "system", `↻ ${task.agent} 在「${PHASE_LABEL[i.phase]}」阶段停下了，生命周期还没走完，提醒它接着做（第 ${n} 次）`, task.id);
    // 测试阶段：智能体是在等 Hub 的验收结果时停下的（多半是 report_phase(do) 被工具超时打断）。
    // 催它「完成当前阶段」会让它自己去测、去汇报测试（12-01 OPS-379 起了 3.4G 的开发服务手工测，汇报 4 次被拒）
    if (i.phase === "test") return `测试由 Hub 执行，正在进行${(() => { const q = i.phases.findLast((r) => r.phase === "test" && r.result === "active")?.qaRun; return q ? `（验收 ${q}）` : ""; })()}。你上一次 report_phase(phase="do") 多半是被工具超时打断了：现在再单独调用一次 report_phase(phase="do")（超时设 1 小时，如 \`// @options: {"timeout_ms":3600000}\`），Hub 会接上同一次验收并把结果返回给你。不要自己测，不要汇报测试或评审，也不要起开发服务。`;
    // 停下来是在等人（请谁决定 / 批准 / 提供数据）：没有人会回复，Hub 替它问负责人，把答复交回同一个会话接着做
    if (WAITING_FOR_SOMEONE.test(finalText) && this.leadOf(i)) {
      const answer = await this.askLead(i, finalText.slice(-3000), task.agent, task.id).catch(() => null);
      if (answer) return `你在等的决定，项目负责人已经答复（以这条为准，覆盖之前的指示）：\n\n${answer}\n\n按这个答复继续完成「${PHASE_LABEL[i.phase]}」阶段，然后调用 report_phase(phase="${i.phase}") 汇报。不要再结束运行去等人：没有人会回复；之后再需要别人拍板，调用 ask_lead 当场拿答复。`;
    }
    return `你还在「${PHASE_LABEL[i.phase]}」阶段，生命周期没有走完，这次运行不能就此结束。需要别人拍板就调用 ask_lead 当场拿答复，不要停下来等人（没有人会回复）。不要只描述打算怎么做：直接动手完成当前阶段剩下的工作，然后调用 report_phase(phase="${i.phase}") 汇报结论。确实需要人来决定时，用 comment_issue 写清楚问题再结束。`;
  }
  protected systemExtra(task: Task, agent: { skills?: string[] }): string {
    // 工作项的主运行：按这张单属于哪一块（前端 / 后端 / 运维）加挂对应技能，正文常驻
    const i = task.issueId != null && task.parentId === null ? this.getIssue(task.issueId) : null;
    if (i?.staged && task.agent==='planner') return '\n\n只读规划任务，仅输出要求的 JSON，不修改代码或工作项、不调用 report_phase。';
    const area = i ? devArea(i) : null;
    const extra = (area ? AREA_SKILLS[area] ?? [] : []).filter((id) => !(agent.skills ?? []).includes(id));
    const all = [...(agent.skills ?? []), ...extra].map((id) => this.settings.skill(id)).filter(Boolean)
      .map((sk) => (extra.includes(sk!.id) ? { ...sk!, always: true } : sk)) as { id: string; name: string; description: string; instructions: string; always?: boolean }[];
    // 常驻技能直接给正文：实测只挂目录时，智能体三次里有两次不会去加载
    const pinned = all.filter((s) => s.always);
    const rest = all.filter((s) => !s.always);
    return (pinned.length ? `\n\n## 必须遵守的技能规范\n${pinned.map((s) => `### 技能：${s.name}（${s.id}）\n${s.instructions.replace(/^## .*\n+/, "")}`).join("\n\n")}` : "")
      + (rest.length ? `\n\n## 可用技能\n需要时用 load_skill 加载完整指令：\n${rest.map((s) => `- ${s.id}（${s.name}）：${s.description}`).join("\n")}` : "");
  }
  /** 依赖算满足：已完成，或 PR 已合并（代码已进主干，后续工作可以基于它） */
  /**
   * 这张单此刻在发生什么（看板卡片上的状态标记）。不论在哪一列，只要有东西在动或在等，都要让人看得出来。
   * tone：run = 正在进行；wait = 在排队 / 等条件；need = 等人；fail = 出问题了
   */
  protected liveOf(i: Issue, runs: Task[], deps: { key: string; met: boolean }[]): { text: string; tone: "run" | "wait" | "need" | "fail"; title?: string } | null {
    const active = runs.filter((r) => !TERMINAL.has(r.status));
    const qa = this.qa?.runsFor(this.hubKey(i)).find((r) => r.status === "queued" || r.status === "running");
    if (active.length) {
      const slots=active.map(r=>this.runtime.taskSlot(r));
      if (slots.every(s=>s.slot==='queued')) return {text:'排队中',tone:'wait',title:slots.find(s=>s.reason)?.reason ?? '已提交，等待运行槽位'};
      if (qa && slots.every(s=>s.slot==='idle')) return {text:qa.status==='queued'?'验收排队':'验收中',tone:'wait',title:'开发运行未占模型槽'};
      return { text: i.phase ? `${PHASE_LABEL[i.phase]}中` : "执行中", tone: "run" };
    }
    if (qa) return qa.status === "running" ? { text: "验收中", tone: "run" } : { text: "验收排队", tone: "wait", title: "共用测试环境，一次只跑一个" };
    if (i.hold?.kind === "budget" && i.status === "todo") return { text: "预算熔断", tone: "need", title: "预算已用完，暂不执行；在「设置 → 预算与安全」调整后自动继续" };
    if ((i.netRetries ?? 0) > 0 && i.status === "in_progress") return { text: "网络重试中", tone: "wait", title: "网络异常，稍后从中断的阶段继续" };
    const waiting = deps.filter((d) => !d.met);
    if (waiting.length && ["todo", "backlog"].includes(i.status)) return { text: "等依赖", tone: "wait", title: `等 ${waiting.map((d) => d.key).join("、")} 完成` };
    if (this.settings.get().paused && !this.activeRun(i.id) && i.status !== "done" && i.status !== "canceled" && i.status !== "backlog") return { text: "已暂停", tone: "wait", title: "Hub 暂停了流转，继续后接着推" };
    if (this.pauseStarts && i.assignee && i.status === "todo") return { text: "重启后开始", tone: "wait" };
    if (i.hold?.kind === "memory" && i.status === "todo") return { text: "等内存", tone: "wait", title: "机器内存保护：暂缓开新单，内存恢复后自动开始" };
    if (i.hold?.kind === "slot" && i.status === "todo") return { text: "等名额", tone: "wait", title: `同时进行中的工作项已满（${this.settings.get().concurrency.issues} 个），有单结束就自动开始` };
    const last = runs.at(-1);
    const quota = i.status === "todo" && last?.status === "failed" ? quotaReset(last.error, new Date(last.updatedAt)) : null;
    if (quota && +quota > Date.now()) return { text: `等额度 ${quota.toTimeString().slice(0, 5)}`, tone: "wait", title: `模型额度用完，预计 ${quota.toLocaleString()} 恢复后自动继续` };
    // 被重启或网络抖动打断：不是这张单的问题，哨兵会自动续跑，别显示成「失败」
    if (i.status === "todo" && last?.status === "failed" && (/interrupted by service restart|服务重启/.test(last.error ?? "") || isTransientError(last.error)))
      return { text: "等待续跑", tone: "wait", title: `${(last.error ?? "").slice(0, 200)}。不是需求或代码的问题，哨兵会自动从中断的阶段继续` };
    if (i.status === "todo" && last?.status === "failed") return { text: "上次失败", tone: "fail", title: last.error ?? "" };
    // 正常结束却没走完生命周期（智能体提前收工）：哨兵会自动从中断的阶段重试
    if (i.status === "todo" && last?.status === "completed" && !i.lifecycleDone && i.assignee)
      return { text: "等待续跑", tone: "wait", title: `上次运行没有走完生命周期就结束了，哨兵会从「${PHASE_LABEL[(i.resumeFrom ?? "do") as keyof typeof PHASE_LABEL] ?? "中断处"}」自动重试` };
    if (i.status === "in_review" && this.waitingCi.has(i.id)) return { text: "等 CI", tone: "wait", title: `等 GitHub 上的 CI 跑完${i.pr?.ci?.pending?.length ? `（${i.pr.ci.pending.join("、")}）` : ""}，之后自动审核、合并` };
    if (i.status === 'in_review' && this.seniorRunning.has(i.id)) {
      const r=this.collaborationsOf(i.id).find(r=>r.activity==='独立评审');
      const s=r ? this.runtime.taskSlot(r) : null;
      return {text:s?.slot==='busy'?'独立评审中':s?.slot==='queued'?'评审排队':'评审交接中',tone:s?.slot==='busy'?'run':'wait',title:s?.reason ?? '独立评审通过与否以当前提交的结论为准'};
    }
    if (i.status === "in_review" && i.pr?.guard && i.pr.state === "open") return { text: "等你确认合并", tone: "need", title: i.pr.guard };
    if (i.status === "in_review" && i.pr?.local === "local" && i.pr.state === "merged") return { text: "待提测", tone: "wait", title: "已合并本地开发分支，等人工提测" };
    if (i.status === "todo" && i.assignee && !last) return { text: "待开始", tone: "wait" };
    return null;
  }
  /**
   * 运行中的这张单此刻在做什么：取最深一层还在跑的任务（比如开发正在等 code-reviewer，就看 code-reviewer），
   * 读它对话记录里最后一步——调用了什么工具、或者最后说了什么。验收中的单看当前用例与最后一步浏览器操作。
   */
  protected liveDetail(i: Issue, runs: Task[]): { taskId?: string; who: string; action: string; since: string; step?: string } | null {
    const root = runs.find((r) => !TERMINAL.has(r.status));
    const qa = this.qa?.runsFor(this.hubKey(i)).find((r) => r.status === "running") as
      { cases: { id: string; title: string; status: string | null; steps: { desc: string; cmd: string; at?: string }[] }[]; startedAt?: string } | undefined;
    if (!root && qa) {
      const n = qa.cases.findIndex((c) => c.status === "running");
      const c = qa.cases[n >= 0 ? n : 0];
      const st = c?.steps.filter((x) => x.at).at(-1);
      return { who: "tester", action: st ? describeTool(st.cmd.replace(/^browser /, "browser "), "") : "准备中", since: qa.startedAt ?? now(), step: c ? `用例 ${n + 1}/${qa.cases.length}：${c.title.slice(0, 40)}` : undefined };
    }
    if (!root) return null;
    // 最深一层还在跑的子任务
    let cur: Task = root;
    for (let d = 0; d < 5; d++) {
      const kid = this.store.listTasks({ parentId: cur.id, limit: 50, lean: true }).find((t) => !TERMINAL.has(t.status));
      if (!kid) break;
      cur = kid;
    }
    const slot=this.runtime.taskSlot(cur);
    if (slot.slot==='queued') return {taskId:cur.id,who:cur.agent,action:`排队等待${slot.reason ?? '运行槽位'}`,since:cur.createdAt};
    const msgs = this.store.getMessages(cur.id);
    let action = slot.slot==='busy' ? '执行中' : '暂未报告模型活动';
    for (let k = msgs.length - 1; k >= 0 && k >= msgs.length - 4; k--) {
      const m = msgs[k];
      if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
      const blocks = m.content as { type: string; name?: string; input?: unknown; text?: string }[];
      const tool = blocks.filter((b) => b.type === "tool_use").at(-1);
      if (tool) { action = describeTool(tool.name ?? "", tool.input); break; }
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join(" ").trim();
      if (text) { action = text.replace(/\s+/g, " ").slice(0, 80); break; }
    }
    return { taskId:cur.id, who: cur.agent, action, since: (i.phases.at(-1)?.startedAt) ?? root.createdAt, step: i.phase ? PHASE_LABEL[i.phase] : undefined };
  }
  /** 这张单历次测试不通过的完整记录（按时间顺序） */
  protected testFailures(i: Issue): { cycle: number; run: string; report: string }[] {
    return i.phases.filter((r) => r.phase === "test" && r.result === "fail" && r.qaRun)
      .map((r) => ({ cycle: r.cycle, run: r.qaRun!, report: this.qa?.failureReport?.(r.qaRun!, this.shotDir) || r.note }));
  }
  /** 带着原对话续跑时发的那一句：不重复整份需求，提醒它接着做、别重来 */
  /** 新的一轮、接着原会话：说清上一轮为什么没通过，要求先指出错在哪再动手（会话可能被压缩过，原因要随消息带上） */
  protected newRoundInput(i: Issue): string {
    const prevCycle = i.cycle - 1;
    const fail = i.phases.filter((r) => r.cycle === prevCycle && r.result === "fail").at(-1);
    const tf = this.testFailures(i).filter((x) => x.cycle === prevCycle).at(-1);
    const notes = this.comments(i.id).filter((c) => (c.kind === "user" || c.kind === "lead") && c.createdAt >= (i.phases.find((r) => r.cycle === prevCycle)?.startedAt ?? "")).slice(-3);
    return [
      `${this.key(i)} 开始第 ${i.cycle} 轮。上一轮（第 ${prevCycle} 轮）没有通过${fail ? `，卡在「${PHASE_LABEL[fail.phase]}」：${fail.note}` : "。"}`,
      tf ? `\n上一轮最后一次验收的完整记录：\n${tf.report.slice(0, 6000)}` : "",
      notes.length ? `\n这期间的意见：\n${notes.map((c) => `[${c.author}] ${c.body.slice(0, 1500)}`).join("\n\n")}` : "",
      "\n先用两三句话说明：上一轮错在哪、这一轮打算怎么改（不要重复上一轮已经证明不行的做法）。然后按「单会话交付流程」重新走一遍，做完调用 report_phase(phase=\"do\")。工作目录里上一轮的改动都还在，按需要保留或修改。",
    ].filter(Boolean).join("\n");
  }
  protected continueInput(i: Issue): string {
    const review = i.reviewFeedback;
    if (review && (i.phase ?? i.resumeFrom) === "do" && (!review.requirementKey || review.requirementKey === planKey(i))) return [
      `这次不是网络中断：${this.key(i)} 的独立评审没有通过。评审基于提交 ${review.sha?.slice(0, 12) ?? "当前工作区"}，以下是完整退回意见：`,
      review.body,
      "先逐条处理其中的阻塞项，并分别写明修改位置和验证证据。只有合并主干、改写提交或重复原交付说明都不算修复；没有实质修改时不要重新汇报。完成后照常调用 report_phase(phase=\"do\")。",
    ].join("\n\n");
    if (i.retest && (i.phase ?? i.resumeFrom) === "do") return [
      `（上次运行在等 Hub 对 ${this.key(i)} 的验收结果时中断了（服务重启或工具调用超时），不是你的问题。上面是你之前的完整过程，工作目录里的改动都还在。）`,
      "测试阶段由 Hub 执行（验收队列），不由你汇报。请确认改动都已提交、工作区干净后，直接再调用一次 report_phase(phase=\"do\")，Hub 会重新跑验收并告诉你结果；单独调用它、超时设 1 小时（如 // @options: {\"timeout_ms\":3600000}）；验收还在进行的话 Hub 会直接接上，不会重测。不要重做执行阶段，也不要自己测试或汇报测试阶段。",
    ].join("\n");
    return [
      `（运行被中断了——网络异常或服务重启，不是你的问题。上面是你之前的完整过程，工作目录里的改动都还在。）`,
      `请接着做 ${this.key(i)}：先看一眼工作目录现状确认做到哪了，然后从中断的地方继续，不要重做已经完成的步骤。`,
      "全部做完后照常调用 report_phase(phase=\"do\") 汇报。",
      // 正在返工：把最近一次测试失败的完整记录再给一遍（之前可能只拿到了一句总结）
      ...(i.phase === "do" ? (() => { const f = this.testFailures(i).filter((x) => x.cycle === i.cycle).at(-1); return f ? ["", "这次返工要解决的测试失败（完整记录）：", f.report] : []; })() : []),
    ].join("\n");
  }
  /**
   * 运行期间新来的人工 / 负责人留言：智能体每次调用 Hub 工具时附在结果后面。
   * 否则留言只在下次运行开始时才看得到——正在跑的智能体会按过时的指示一路做完。
   */
  protected newNotes(task: Task): string {
    if (task.issueId == null || task.parentId !== null) return "";
    const since = this.notesSeen.get(task.id) ?? task.createdAt;
    const fresh = this.comments(task.issueId).filter((c) => (c.kind === "user" || c.kind === "lead") && c.author !== task.agent && c.createdAt > since);
    if (!fresh.length) return "";
    this.notesSeen.set(task.id, fresh.at(-1)!.createdAt);
    return `\n\n---\n📨 你运行期间工作项里有新留言，请据此调整接下来的做法（与之前的指示冲突时以这里为准）：\n${fresh.map((c) => `[${c.author}] ${c.body.slice(0, 2000)}`).join("\n\n")}`;
  }
  /**
   * CLI 底座询问这次运行用哪个会话。agent 是这次实际用的底座和模型（兜底时与智能体自己的配置不同）。
   * 同一个底座：用主会话（同底座换模型也能续）。兜底到别的底座：用这张单在那个底座上的会话，没有就开一个并记下；
   * 新开的会话没有之前的过程，preamble 给它补上完整的任务背景。
   */
  sessionFor(task: Task, agent?: Pick<Agent, "runtime" | "cliModel">): { id: string; resume: boolean; preamble?: string } | null {
    if (task.issueId == null || task.parentId !== null || task.source !== "issue") return null;
    const i = this.getIssue(task.issueId);
    const s = i?.session;
    if (!i || !s || s.agent !== task.agent || (s.rt && s.rt !== this.rtOf(task.agent, i))) return null;
    const own = (s.rt || this.rtOf(task.agent, i)).split(" ")[0];
    const rt = agent?.runtime ?? own;
    if (rt === own) return { id: s.id, resume: s.started };
    const alts = i.altSessions ?? {};
    let a: (typeof alts)[string] | undefined = alts[rt];
    if (a && (a.agent !== task.agent || a.cycle !== s.cycle)) a = undefined;
    a ??= { id: randomUUID(), started: false, agent: task.agent, cycle: s.cycle, usedAt: now() };
    a.usedAt = now();
    i.altSessions = { ...Object.fromEntries(Object.entries(alts).filter(([, x]) => x.cycle === s.cycle)), [rt]: a };
    this.save(i);
    // 新会话：这次的输入如果是「接着做」的续跑提示，它看不懂，前面补上完整的任务背景
    // 续上旧会话：它不知道期间在主底座上又做了什么，提醒先看工作目录现状
    const preamble = !a.started
      ? (s.continuing ? `${this.buildInput(i, true)}\n\n---\n（你是接手的：之前这张单由同一个角色在另一个模型上做，上面是任务背景。工作目录里已有之前的改动，先看 git log 和 git status 确认做到哪了，再按下面的提示继续。）` : undefined)
      : "（这张单在你上次之后，又在别的模型上继续做过。工作目录以现在为准：先看 git log 和 git status 确认现状，再接着做。）";
    return { id: a.id, resume: a.started, ...(preamble ? { preamble } : {}) };
  }
  /** 智能体当前的底座与模型（用来判断旧会话还能不能接上） */
  protected rtOf(agent: string, i?: Issue): string {
    const a = this.store.getAgent(agent);
    const b = i?.boost ? this.boostTarget(agent) : null;
    return b ? `${b.runtime} ${b.model}`.trim() : a ? `${a.runtime ?? ""} ${a.cliModel ?? ""}`.trim() : "";
  }

}
