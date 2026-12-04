/**
 * 智能体工具：report_phase、comment_issue、ask_lead、load_skill 等 Hub 工具的注册
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */
import { z } from "zod";
import type { Task } from "../types.ts";
import { WorkSentinel } from "./sentinel.ts";

import { type Issue, PHASES, PHASE_LABEL, PRIORITY_LABEL, STATUS_LABEL } from "./core.ts";
import { WorkError } from "./model.ts";
export abstract class WorkTools extends WorkSentinel {
  // ======================= 智能体工具 =======================
  protected ctxIssue(task: Task): Issue | undefined {
    const root = task.parentId ? this.store.getTask(task.rootId) : task;
    return root?.issueId != null ? this.getIssue(root.issueId) : undefined;
  }
  protected registerTools() {
    const ref = { type: "string", description: "工作项编号，如 HUB-12" };
    /** 这次运行负责的工作项（子任务沿任务树找根）：它对话里的旧编号要优先认成自己这张单 */
    const ownOf = (task: Task) => (task.parentId ? this.store.getTask(task.rootId) ?? task : task).issueId ?? null;
    const fmt = (i: Issue) => `${this.key(i)} [${STATUS_LABEL[i.status]}] P:${PRIORITY_LABEL[i.priority]} ${i.assignee ?? "未指派"} — ${i.title}`;
    const wrap = <T>(schema: z.ZodType<T>, fn: (input: T, task: Task, agent: string, signal: AbortSignal) => Promise<string> | string) =>
      async (raw: unknown, ctx: { task: Task; agent: { name: string }; signal: AbortSignal }) => {
        const parsed = schema.safeParse(raw);
        if (!parsed.success) return { content: `参数不合法：${parsed.error.message}`, isError: true };
        try { return { content: (await fn(parsed.data, ctx.task, ctx.agent.name, ctx.signal)) + this.newNotes(ctx.task) }; }
        catch (err) { return { content: (err instanceof Error ? err.message : String(err)) + this.newNotes(ctx.task), isError: true }; }
      };
    const isIssueRoot = (task: Task) => task.issueId != null && task.parentId === null && !!this.getIssue(task.issueId) && !(task.agent==='planner' && this.getIssue(task.issueId)?.staged);

    this.runtime.addTool({
      name: "report_phase",
      description: "单会话交付流程里，执行完成时调用一次 report_phase(phase=\"do\", result=\"pass\")。需求理解、计划、评审都在会话内自己完成，不要汇报；测试由 Hub 自动执行。确实缺少人工授权或外部操作、无法继续时，result 填 blocked，note 写明原因和人要做什么，然后结束运行。排队、依赖、可重试故障不算人工阻塞。",
      input_schema: { type: "object", properties: { phase: { type: "string", enum: ["do"] }, result: { type: "string", enum: ["pass", "fail", "blocked"] }, note: { type: "string", description: "本阶段的结论摘要（1-3 句）" } }, required: ["phase", "result", "note"], additionalProperties: false },
    }, wrap(z.object({ phase: z.enum(PHASES), result: z.enum(["pass", "fail", "blocked"]), note: z.string() }), (input, task, _a, signal) => this.reportPhase(task, input, signal)), (task) => isIssueRoot(task));

    this.runtime.addTool({
      name: "load_skill",
      description: "加载一个技能的完整指令（技能目录见系统提示）。",
      input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    }, wrap(z.object({ id: z.string() }), ({ id }) => { const s = this.settings.skill(id); if (!s) throw new Error(`技能 ${id} 不存在`); return `# ${s.name}\n\n${s.instructions}`; }), (_t, agent) => (agent.skills ?? []).length > 0);

    this.runtime.addTool({
      name: "list_issues",
      description: "列出工作项。默认当前项目；可按状态、负责人、关键词过滤。",
      input_schema: { type: "object", properties: { project: { type: "string", description: "项目前缀，如 HUB" }, status: { type: "array", items: { type: "string" } }, assignee: { type: "string" }, query: { type: "string" } }, additionalProperties: false },
    }, wrap(z.object({ project: z.string().optional(), status: z.array(z.string()).optional(), assignee: z.string().optional(), query: z.string().optional() }), (i, task) => {
      const pid = i.project ? this.projectsRaw().find((p) => p.key === i.project!.toUpperCase())?.id : this.ctxIssue(task)?.projectId;
      const list = this.issues().filter((x) => (!pid || x.projectId === pid) && (!i.status?.length || i.status.includes(x.status)) && (!i.assignee || x.assignee === i.assignee) && (!i.query || `${x.title}${x.description}`.includes(i.query))).slice(0, 50);
      return list.length ? list.map(fmt).join("\n") : "没有符合条件的工作项";
    }));
    this.runtime.addTool({
      name: "get_issue",
      description: "查看工作项详情：描述、讨论记录、阶段结论。",
      input_schema: { type: "object", properties: { issue: ref }, required: ["issue"], additionalProperties: false },
    }, wrap(z.object({ issue: z.string() }), ({ issue }, task) => {
      const i = this.find(issue, ownOf(task));
      return [fmt(i), `描述：\n${i.description || "（无）"}`, `阶段：\n${i.phases.map((r) => `第${r.cycle}轮 ${PHASE_LABEL[r.phase]}：${r.result} ${r.note}`).join("\n") || "（无）"}`,
        `讨论：\n${this.comments(i.id).filter((c) => c.kind !== "system").slice(-10).map((c) => `[${c.author}] ${c.body.slice(0, 800)}`).join("\n\n") || "（无）"}`].join("\n\n");
    }));
    this.runtime.addTool({
      name: "create_issue",
      description: "创建工作项（默认在当前工作项所属项目，处理中的工作项会作为父项）。指派给智能体且状态为 todo 会自动开始执行。priority: 0 无,1 紧急,2 高,3 中,4 低。",
      input_schema: { type: "object", properties: { title: { type: "string" }, description: { type: "string", description: "背景、要求和验收标准" }, assignee: { type: "string" }, status: { type: "string", enum: ["backlog", "todo"] }, priority: { type: "integer" }, labels: { type: "array", items: { type: "string" } }, depends_on: { type: "array", items: { type: "string" }, description: "依赖的工作项编号（如 S2T-1）：它们完成或 PR 合并后才会开始" }, project: { type: "string" } }, required: ["title"], additionalProperties: false },
    }, wrap(z.object({ title: z.string(), description: z.string().optional(), assignee: z.string().optional(), status: z.enum(["backlog", "todo"]).optional(), priority: z.number().int().min(0).max(4).optional(), labels: z.array(z.string()).optional(), project: z.string().optional(), depends_on: z.array(z.string()).optional() }), async (input, task, agent) => {
      const ctx = this.ctxIssue(task);
      const pid = input.project ? this.projectsRaw().find((p) => p.key === input.project!.toUpperCase())?.id : ctx?.projectId ?? this.projectsRaw()[0]?.id;
      if (!pid) throw new Error("找不到项目");
      const v = await this.create({ projectId: pid, title: input.title, description: input.description, assignee: input.assignee, status: input.status, priority: input.priority, labels: input.labels, parent: ctx ? String(ctx.id) : null, dependsOn: input.depends_on }, agent);
      return `已创建 ${v.key}`;
    }));
    // Hub 自身的缺陷：不建工作项（改不了 Hub 源码，建了也只会空转），记到「运行诊断」由 Hub 维护者直接修
    this.runtime.addTool({
      name: "report_hub_issue",
      description: "发现 Hub 平台本身的缺陷（不是当前项目的代码问题：工作项流转、验证命令、合并门禁、沙箱、会话恢复、输入构造等）时使用。不要用 create_issue 给 Hub 的缺陷建工作项——智能体改不了 Hub 源码，建了只会空转。记录到「运行诊断」里的 Hub 缺陷清单，由 Hub 维护者直接处理。",
      input_schema: { type: "object", properties: { title: { type: "string", description: "一句话说清缺陷" }, detail: { type: "string", description: "现象、复现步骤、证据（日志 / 提交 / 工作项编号）、建议怎么修" }, where: { type: "string", description: "在哪个环节遇到的：验证命令 / 合并门禁 / 沙箱 / 会话恢复 / 交付判定 / 其他" } }, required: ["title", "detail"], additionalProperties: false },
    }, wrap(z.object({ title: z.string().min(1), detail: z.string().min(1), where: z.string().optional() }), (input, task, agent) => {
      const i = this.ctxIssue(task);
      const d = this.hubDefectAdd({ title: input.title, detail: input.detail, where: input.where, agent, issue: i ? this.key(i) : null, projectId: i?.projectId ?? null });
      return `已记入运行诊断的 Hub 缺陷清单（${d.id.slice(0, 8)}）：${d.title}。不要为它建工作项；在你的交付说明里提一句即可。`;
    }));
    this.runtime.addTool({
      name: "update_issue",
      description: "更新工作项的标题、描述、状态（最多到 in_review）、负责人、优先级或标签。发现自己建的单重复或已不需要、且还没开工时，可以设为 canceled 并在 reason 里写明原因（负责人可以取消本项目任何一张没开工的单）。",
      input_schema: { type: "object", properties: { issue: ref, title: { type: "string" }, description: { type: "string" }, status: { type: "string", enum: ["backlog", "todo", "in_progress", "in_review", "canceled"] }, reason: { type: "string", description: "设为 canceled 时必填：为什么取消，比如「与 S2T-52 重复」" }, assignee: { type: "string" }, priority: { type: "integer" }, labels: { type: "array", items: { type: "string" } }, depends_on: { type: "array", items: { type: "string" }, description: "依赖的工作项编号；传空数组表示移除全部依赖" } }, required: ["issue"], additionalProperties: false },
    }, wrap(z.object({ issue: z.string(), title: z.string().optional(), description: z.string().optional(), status: z.string().optional(), reason: z.string().optional(), assignee: z.string().optional(), priority: z.number().int().optional(), labels: z.array(z.string()).optional(), depends_on: z.array(z.string()).optional() }), async ({ issue, depends_on, ...patch }, task, agent) => `已更新 ${(await this.update(this.find(issue, ownOf(task)).id, { ...patch, ...(depends_on ? { dependsOn: depends_on } : {}) }, agent)).key}`));
    this.runtime.addTool({
      name: "ask_lead",
      description: "需要别人拍板时调用（能不能放行、选哪种做法、数据从哪来、之前的指示还算不算数…）：项目负责人当场答复，答复就是最终决定。全流程没有人参与，不要结束运行去等人的回复——用这个。",
      input_schema: { type: "object", properties: { question: { type: "string", description: "要决定的事：现状、选项、你的倾向" } }, required: ["question"], additionalProperties: false },
    }, wrap(z.object({ question: z.string().min(1) }), async ({ question }, task, agent) => {
      const own = ownOf(task);
      const i = own != null ? this.getIssue(own) : undefined;
      if (!i) return "当前不在工作项里，按最保守的做法自行决定。";
      return `负责人答复（以这条为准）：\n${await this.askLead(i, question, agent, task.id)}`;
    }));
    this.runtime.addTool({
      name: "set_test_command",
      description:
        "把当前项目的验证命令（合并前门禁）改成更严的版本。必须按顺序完整保留现有的每一步检查，只能追加（例如追加类型检查）。不能删减、替换或放宽现有门禁，否则会被拒绝。",
      input_schema: { type: "object", properties: { command: { type: "string", description: "新的完整验证命令：要包含现有的每一步，再追加新的检查" } }, required: ["command"], additionalProperties: false },
    }, wrap(z.object({ command: z.string().min(1) }), async ({ command }, task) => {
      const own = ownOf(task);
      const i = own != null ? this.getIssue(own) : undefined;
      if (!i) throw new WorkError("当前不在工作项里，不能改项目门禁");
      const p = this.proj(i.projectId);
      if (!p) throw new WorkError("工作项所属项目不存在");
      this.saveProject({ name: p.name, key: p.key, delivery: { testCmd: command } });
      this.addComment(i.id, "system", "system", "🔧 验证命令改为（更严，只追加检查）：" + command);
      return "已更新 " + p.key + " 的验证命令，下一次合并前生效：\n" + command;
    }));
    this.runtime.addTool({
      name: "comment_issue",
      description: "在工作项下发表评论，用于记录进展、提问或交接。",
      input_schema: { type: "object", properties: { issue: ref, body: { type: "string" } }, required: ["issue", "body"], additionalProperties: false },
    }, wrap(z.object({ issue: z.string(), body: z.string().min(1) }), ({ issue, body }, task, agent) => { this.comment(this.find(issue, ownOf(task)).id, body, agent); return "已评论"; }));
  }
}
