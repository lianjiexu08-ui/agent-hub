/**
 * 运行的输入：任务说明、技能、续跑与催促提示、会话钩子
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */
import type { Task } from "../types.ts";
import { AREA_SKILLS, devArea } from "../roles.ts";
import { DEFAULT_SKILLS } from "../settings.ts";
import { join } from "node:path";
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { WorkActions } from "./actions.ts";

import { FLOW_SKILL, type Issue, PHASE_LABEL, PRIORITY_LABEL, SINGLE_GUIDE, WAITING_FOR_SOMEONE } from "./core.ts";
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
    if (flow) parts.push(flow.instructions);
    parts.push(SINGLE_GUIDE);
    return parts.join("\n\n");
  }

  protected async continuation(task: Task, finalText = ""): Promise<string | null> {
    if (task.issueId == null || task.parentId !== null) return null;
    const i = this.getIssue(task.issueId);
    // 正在等人回答（需求确认等）时不催
    if (!i || i.lifecycleDone || !i.phase) return null;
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

}
