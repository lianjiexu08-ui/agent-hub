/**
 * 前端使用的数据快照与 RPC 方法表。
 * - GET /api/state：前端需要的全部数据（不含任何密钥）
 * - POST /api/rpc：{ method, args }，只开放下面白名单里的方法
 */
import type { Store } from "./db.ts";
import type { Runtime } from "./runtime.ts";
import type { Settings } from "./settings.ts";
import type { Notifier } from "./notify.ts";
import type { Work } from "./work.ts";
import type { QA } from "./qa.ts";
import type { Automation } from "./automation.ts";
import type { Assistant } from "./assistant.ts";
import { AgentSchema, BUILTIN_TOOL_META, McpServerSchema, ToolSchema } from "./types.ts";
import { detectRuntimes, knownRuntimeModels } from "./runtimes.ts";
import { hostResources } from "./host-resources.ts";
import { agentLanes, hostHealth, runPurpose } from "./host-health.ts";
import { findHogs } from "./reaper.ts";
import { PRESETS } from "./providers.ts";

import type { Uploads } from "./uploads.ts";
import { listDirs } from "./fsbrowse.ts";
export interface Services {
  uploads?: Uploads;
  dataDir?: string;
  store: Store; runtime: Runtime; settings: Settings; notifier: Notifier; work: Work; qa: QA; automation: Automation; assistant: Assistant; simulate: boolean; /** 热重载：重新读配置并重新检测运行底座 */ reload?: () => Promise<unknown>; /** 进程级重启：拉起新进程后退出；idle = 等运行中的工作项结束再重启 */ restart?: (mode?: "now" | "idle") => unknown; cancelRestart?: () => unknown; restartState?: () => unknown }

/** 掩码占位：保存时遇到它表示"沿用原值" */
const MASK = "••••";

export function buildApi(s: Services) {
  /** 服务器状态页：各并发通道的占用、智能体拉起的大进程（≥ 300 MB，附所属工作项） */
  const agentLoad = () => {
    const S = s.settings.get();
    const rows = s.store.db.prepare("SELECT id, agent, runtime, model, issue_id, source, substr(input, 1, 600) AS input, created_at FROM tasks WHERE status = 'running' AND parent_id IS NULL").all() as { id: string; agent: string; runtime: string | null; model: string | null; issue_id: number | null; source: string; input: string; created_at: string }[];
    const runs = rows.map((r) => {
      // 没挂工作项的（评审、负责人决定、验收）从输入里认出它为哪张单
      const ref = r.issue_id ?? /\b([A-Z][A-Z0-9]*-\d+)\b/.exec(r.input)?.[1] ?? null;
      let issue: string | null = null, title: string | null = null;
      if (ref != null) try { const d = s.work.detail(ref); issue = d.key; title = d.title; } catch { /* 不是工作项编号 */ }
      return { id: r.id, agent: r.agent, runtime: r.runtime, model: r.model, issue_id: r.issue_id, what: runPurpose(r.source, r.input), issue, title, since: r.created_at };
    });
    const used = [...s.store.listAgents().map((a) => ({ runtime: a.runtime ?? "builtin", model: a.cliModel })), ...s.store.listAgents().flatMap(a => a.allowedModels ?? []), S.smallTickets, S.escalation].filter((u) => !!u && (u as { on?: boolean }).on !== false);
    const keyOf = (id: number | null) => { if (id == null) return null; try { return s.work.detail(id).key; } catch { return null; } };
    const procs = findHogs((tid) => { const t = s.store.getTask(tid); return !!t && !["completed", "failed", "cancelled"].includes(t.status); }, 300)
      .sort((a, b) => b.rssMb - a.rssMb).slice(0, 12)
      .map((x) => { const t = s.store.getTask(x.taskId); const root = t && t.rootId !== t.id ? s.store.getTask(t.rootId) : t; return { pid: x.pid, rssMb: x.rssMb, cmd: x.cmd.slice(0, 160), agent: t?.agent ?? null, issue: keyOf(root?.issueId ?? null) }; });
    // 想开工、在排队的单（等名额 / 等内存），以及等槽位的运行
    const queued = s.work.list().filter((i) => i.status === "todo" && (i.hold?.kind === "slot" || i.hold?.kind === "memory")).map((i) => ({ issue: i.key, title: i.title, why: i.hold!.kind === "slot" ? "等工作项名额" : "等内存" }));
    const pending = (s.store.db.prepare("SELECT agent, source, substr(input, 1, 400) AS input FROM tasks WHERE status = 'pending' AND parent_id IS NULL").all() as { agent: string; source: string; input: string }[])
      .map((r) => ({ agent: r.agent, what: runPurpose(r.source, r.input), issue: /\b([A-Z][A-Z0-9]*-\d+)\b/.exec(r.input)?.[1] ?? null }));
    return { lanes: agentLanes(S.runtimes, runs, used), procs, queued, pending, issueLimit: S.concurrency.issues, activeIssues: (s.work as unknown as { activeIssues: () => unknown[] }).activeIssues().length };
  };
  const { store, settings, notifier, work, qa, automation, assistant } = s;
  // 工作项相关的部分一次读完：固定快照，几百张单的视图不重复解析评论（见 WorkCore.reading）
  const heavy = () => work.reading(() => ({
    projects: work.projects(),
    syncLogs: Object.fromEntries(work.projectsRaw().map((p) => [p.id, work.syncLogOf(p.id)])),
    issues: work.list(),
    boardRuns: s.runtime.boardRuns(),
    boardProgress: work.boardProgress(),
    agents: store.listAgents(),
    skills: settings.skills(),
    settings: { ...settings.get(), multicaOrigin: settings.multicaConnection()?.origin ?? null },
    qa: qa.state(),
    auto: automation.snapshot(),
    notifications: notifier.list(),
    knowledge: store.docList("knowledge"),
    /** 智能体配置的模型在本机不可用（检测到的模型清单里没有）：界面上标出来，运行时会直接走兜底 */
    modelProblems: store.listAgents().filter((a) => a.runtime && a.runtime !== "builtin" && a.cliModel).flatMap((a) => {
      const known = knownRuntimeModels(a.runtime!);
      return known && !known.includes(a.cliModel) ? [{ agent: a.name, runtime: a.runtime, model: a.cliModel }] : [];
    }),
    costs: work.costs(),
    attention: work.attention(),
    /** 等你处理（交接记录里在等人的）与最近 7 天时间花在等谁上 */
    waiting: work.waiting(),
    goals: work.goals(),
    projectAnalyses: work.projectAnalyses(),
    pendingPlans: work.pendingPlans(),
    /** 待规划扫描的进度（看板列头、首页项目行显示；明细走 work.backlogScan） */
    backlogScans: work.backlogScanProgress(),
    waitStats: work.waitStats(),
    health: work.health(),
    butler: assistant.conversation(),
    butlerProgress: assistant.progress,
    breakdownProgress: assistant.breakdownProgress(),
    tools: store.listTools(),
    // MCP 的 env / headers 里常有令牌：只回传键名，值一律掩码
    mcpServers: store.listMcpServers().map((m) => ({
      ...m,
      env: m.transport === "stdio" ? Object.fromEntries(Object.keys(m.env ?? {}).map((k) => [k, MASK])) : {},
      headers: m.transport === "http" ? Object.fromEntries(Object.keys(m.headers ?? {}).map((k) => [k, MASK])) : {},
    })),
  }));
  /**
   * 状态接口的短缓存。一次要算几百张单的完整视图 + 6MB JSON（实测单核要 3-6 秒），
   * 而前端每个标签页每 4 秒轮询一次、SSE 事件还会再触发一次，不缓存等于把事件循环焊死。
   * 规则：内容没变（没有写库）就一直复用；写库后最多再复用 5 秒（运行进度允许这点滞后）；
   * RPC 写操作立刻作废，人点完马上能看到结果。
   */
  const STATE_TTL_MS = 8000;
  let stateCache: { at: number; dirty: boolean; data: Record<string, unknown> } | null = null;
  /** 后台重算中：同一时间只算一份，别让并发的轮询各算一遍 */
  let stateRefreshing = false;
  const refreshState = () => {
    if (stateRefreshing) return;
    stateRefreshing = true;
    setImmediate(() => {
      try { stateCache = { at: Date.now(), dirty: false, data: heavy() }; }
      catch (e) { console.warn(`[状态缓存] 后台重算失败：${(e as Error).message}`); }
      finally { stateRefreshing = false; }
    });
  };
  const state = async () => {
    // 过期就后台重算，本次先把手上的快照发出去：轮询不能每次都等算完（单次 2-3 秒）
    if (stateCache && stateCache.dirty) stateCache = { at: Date.now(), dirty: false, data: heavy() };
    else if (!stateCache) stateCache = { at: Date.now(), dirty: false, data: heavy() };
    else if (Date.now() - stateCache.at >= STATE_TTL_MS) refreshState();
    return { ...stateCache.data,
    simulate: s.simulate,
    runtimes: await detectRuntimes(),
    builtinTools: BUILTIN_TOOL_META,
    providerPresets: PRESETS,
    restartPending: s.restartState?.() ?? null,
    concurrency: { ...s.runtime.concurrency(), supportsModelLimits: true, supportsStagedDelivery:true, supportsExecutionMode:true, supportsReviewAlternate:true, cli: (s.runtime.cli as { stats?: () => unknown } | null)?.stats?.() ?? {} },
    /** 暂时用不了、兜底时会避开的底座 + 模型 */
    modelsDown: s.runtime.downList(),
    };
  };
  /**
   * 写操作后作废状态缓存：人点了按钮不该还看到几秒前的旧快照，
   * 所以标脏之后由紧接着的那次拉取同步重算（后台那种滞后只留给运行进度这类自己会刷新的东西）。
   */
  const invalidateState = () => { if (stateCache) stateCache.dirty = true; };

  const saveAgent = (a: Record<string, unknown>, orig?: string | null) => {
    const v = AgentSchema.parse(a);
    if (v.name !== orig && store.getAgent(v.name)) throw new Error(`已存在名为 ${v.name} 的智能体`);
    store.upsertAgent(v);
    if (orig && orig !== v.name) {
      store.deleteAgent(orig);
      for (const x of store.listAgents()) if (Array.isArray(x.delegation) && x.delegation.includes(orig)) store.upsertAgent({ ...x, delegation: x.delegation.map((n) => (n === orig ? v.name : n)) });
      for (const i of work.list().filter((i) => i.assignee === orig)) void work.update(i.key, { assignee: v.name });
    }
    return v;
  };
  const issueOfRun = (id: string) => { const r = qa.run(id); if (!r) throw new Error("验收不存在"); const i = work.findByHubKey(r.issueKey); if (!i) throw new Error(`工作项 ${r.displayKey ?? r.issueKey} 不存在`); return work.view(i); };

  const methods: Record<string, (...args: any[]) => unknown> = {
    "work.detail": (ref) => work.detail(ref),
    "work.activity": (limit, pid) => work.activity(limit, pid),
    "work.create": (input) => work.create(input),
    "work.update": (ref, patch) => work.update(ref, patch),
    "work.createGoal": (input) => work.createGoal(input),
    "work.goals": (projectId, opts) => work.goals(projectId || undefined, opts ?? {}),
    "work.goal": (id) => work.goal(String(id)),
    "work.projectAnalysis": (projectId) => work.projectAnalysis(String(projectId)),
    "work.analyzeProject": (projectId) => work.analyzeProject(String(projectId)),
    "work.applyProjectAnalysis": (projectId, analysisId) => work.applyProjectAnalysis(String(projectId), String(analysisId)),
    "work.setGoalState": (id, state) => work.setGoalState(String(id), state),
    "work.comment": (ref, body) => work.comment(ref, body),
    "work.run": (ref) => work.run(ref),
    "work.unblock": (ref, note) => work.unblock(ref, note),
    "work.stop": (ref) => work.stop(ref),
    "work.handoffExecution": (pid,ref,task,rt,model) => work.handoffExecution(pid,ref,task,rt,model),
    "work.remove": (ref) => work.remove(ref),
    "work.mergePR": (ref, force) => work.mergePR(ref, !!force),
    "work.reReview": (ref) => work.reReview(ref), "work.rerunCi": (ref) => work.rerunCi(ref),
    "work.redeliver": (ref) => work.redeliver(ref),
    "work.rollback": (ref) => work.rollback(ref),
    "work.pushToGithub": (ref) => work.pushToGithub(ref),
    "work.saveProject": (input, orig) => work.saveProject(input, orig),
    "work.deleteProject": (id) => work.deleteProject(id),
    "work.connectRepo": (id, full) => work.connectRepo(id, full),
    "work.disconnectRepo": (id) => work.disconnectRepo(id),
    "work.githubOwners": () => work.githubOwners(),
    "work.createRepo": (id, input) => work.createRepo(id, input),
    "work.sync": (id) => work.sync(id),
    "work.connectLinear": (id, teamId) => work.connectLinear(id, teamId),
    "work.disconnectLinear": (id) => work.disconnectLinear(id),
    "work.multicaWorkspaces": () => work.multicaClient.directory(),
    "work.multicaProjects": (workspace) => {
      if (!workspace) throw new Error("请选择 Multica 工作区");
      return work.multicaClient.directory(workspace);
    },
    "work.syncMultica": (id) => work.syncMultica(id),
    "work.syncLinear": (id) => work.syncLinear(id),
    /** 手动拉取指定 Linear 编号（可带子单）：给导入范围表达不了的「特殊情况」用 */
    "work.pullLinear": (id, ids, children) => work.pullLinear(String(id), (Array.isArray(ids) ? ids : [ids]).map(String), { children: !!children }),
    "work.linearMembers": (id) => work.linearMembers(id),
    "work.linearMe": () => work.linearMe(),
    "work.linearTeamStates": (id) => work.linearTeamStates(id),
    "work.diskUsage": () => work.diskUsage(),
    "work.cleanWorkspaces": () => work.cleanWorkspaces(),
    "work.receipt": (id) => store.docGet("receipts", id),
    "work.pushToLinear": (ref) => work.pushToLinear(ref),
    "work.setLead": (id, patch) => work.setLead(id, patch),
    "qa.enqueue": (key) => qa.enqueue(work.view(work.find(key)), "manual"),
    "qa.rerun": (id) => qa.enqueue(issueOfRun(id), "manual"),
    "work.recheckPage": (key) => work.recheckPage(key),
    "work.healActiveRuns": () => work.healActiveRuns(),
    "work.cancelSuggestedBacklog": (pid,selection) => work.cancelSuggestedBacklog(String(pid),selection),
    "work.cancelSuggestedTodos": (pid,selection) => work.cancelSuggestedTodos(String(pid),selection),
    "work.scanBacklog": (pid) => work.scanBacklog(String(pid)),
    "work.hubDefects": () => work.hubDefects(),
    "work.hubDefectSet": (id, status) => work.hubDefectSet(String(id), status === "fixed" || status === "dismissed" ? status : "open"),
    "work.backlogScan": (pid) => work.backlogScanResult(String(pid)),
    "qa.cancel": (id) => qa.cancel(id),
    "qa.run": (id) => qa.fullRun(String(id)),
    "qa.setSettings": (p) => settings.patch({ qa: p }),
    "qa.setEnv": (pid, env) => { const p = work.proj(pid)!; return work.saveProject({ name: p.name, key: p.key, env }, pid); },
    "work.onboard": (pid) => work.onboardOf(pid),
    "work.inspectRepo": (pid) => work.inspectRepo(pid),
    "work.trialOnboard": (pid) => work.trialOnboard(pid),
    "work.draftKnowledge": (pid) => work.draftKnowledge(pid),
    "work.applyOnboard": (pid, id, ok, edited) => work.applyOnboard(pid, id, !!ok, edited || undefined),
    "work.retros": (pid) => work.retros(pid || undefined),
    "work.runRetro": (pid, days) => work.runRetro(pid, { days: days ? Number(days) : undefined }),
    "work.decideProposal": (rid, pid, ok, edited) => work.decideProposal(rid, pid, !!ok, edited || undefined),
    "auto.run": (id) => automation.runJob(automation.job(id)!, true),
    "auto.saveJob": (j) => automation.saveJob(j),
    "auto.toggle": (id, on) => automation.toggle(id, on),
    "auto.remove": (id) => automation.remove(id),
    "auto.setRule": (k, p) => automation.setRule(k, p),
    "runtime.restoreModel": (key) => s.runtime.restoreModel(String(key ?? "")),
    "settings.patch": (p) => {
      settings.patch(p);
      const limits = settings.get().concurrency;
      s.runtime.setConcurrency(limits.model, limits.total, limits.builtinModels, limits.reservePerStage);
      (s.runtime.cli as { pump?: () => void } | null)?.pump?.();
      // 调了预算：因熔断暂停的工作项立即重试（仍超限会继续等）
      if (p?.budget) void work.resumeBudgetHeld().catch(() => {});
      // 继续流转：暂停期间卡住的单立刻按交接记录接着推，名额空着的排队单也放行（不等 3 分钟的孤儿期限）
      if (p?.paused === false) { work.resumeAfterRestart(); void work.startQueued().catch(() => {}); }
    },
    "settings.verifyProvider": (id, f) => settings.verifyProvider(id, f),
    "settings.listProviderModels": (id) => settings.listProviderModels(id),
    "settings.setAssistantModel": (m) => settings.patch({ assistantModel: m ?? "" }),
    "assistant.draftProject": (brief) => assistant.draftProject(String(brief ?? "")),
    "fs.listDirs": (path) => listDirs(typeof path === "string" ? path : undefined),
    "assistant.draftSkill": (input) => assistant.draftSkill((input ?? {}) as { text?: string; url?: string }),
    "settings.removeProvider": (id) => settings.removeProvider(id),
    "settings.saveModel": (m) => settings.saveModel(m),
    "settings.removeModel": (id) => settings.removeModel(id),
    "settings.connectGithub": (token) => settings.connectGithub(token),
    "settings.refreshGithubRepos": () => settings.refreshGithubRepos(),
    "settings.disconnectGithub": () => settings.disconnectGithub(),
    "settings.connectMultica": (url, token) => settings.connectMultica(url, token),
    "settings.disconnectMultica": () => settings.disconnectMultica(),
    "settings.connectLinear": (token) => settings.connectLinear(token),
    "settings.refreshLinearTeams": () => settings.refreshLinearTeams(),
    "settings.disconnectLinear": () => settings.disconnectLinear(),
    "settings.addSecret": (name, value, scope) => settings.addSecret(name, value, scope),
    "settings.removeSecret": (name) => settings.removeSecret(name),
    "settings.testChannel": async (id) => { const c = settings.get().notify.channels.find((x) => x.id === id); if (!c?.url) throw new Error("先填写地址"); await notifier.send(c, "【Agent Hub】测试消息：通知渠道配置成功"); },
    "runtimes.detect": () => detectRuntimes(true),
    "system.hostHealth": () => ({ ...hostHealth(settings.get().memoryPolicy), ...agentLoad(), resources: hostResources(s.dataDir ?? "./data"), memoryWaiting: s.runtime.memoryWaiting.size, counts: Object.fromEntries((store.db.prepare("SELECT status, COUNT(*) AS n FROM tasks WHERE status IN ('running','pending') GROUP BY status").all() as {status:string;n:number}[]).map((r) => [r.status,r.n])) }),
    "system.reload": () => s.reload?.(),
    "system.restart": (mode) => s.restart?.(mode === "idle" ? "idle" : "now"),
    "system.cancelRestart": () => s.cancelRestart?.(),
    "studio.saveAgent": (a, orig) => saveAgent(a, orig),
    "studio.deleteAgent": (n) => store.deleteAgent(n),
    /** 批量改运行底座：把用 from 的智能体都改成 to（CLI 模型留空，用该 CLI 的默认模型）。返回改了几个 */
    "studio.switchRuntime": (from, to) => {
      if (!["builtin", "claude-code", "codex", "gemini", "pi", "antigravity"].includes(String(to))) throw new Error(`未知的运行底座 ${to}`);
      const list = store.listAgents().filter((a) => (a.runtime ?? "builtin") === from);
      for (const a of list) store.upsertAgent(AgentSchema.parse({ ...a, runtime: to, cliModel: "" }));
      return list.length;
    },
    "studio.saveTool": (t) => store.upsertTool(ToolSchema.parse(t)),
    "studio.saveMcp": (raw) => {
      const parsed = McpServerSchema.parse(raw);
      // 界面回传的是掩码值：把这些键还原成已保存的真实值，避免编辑时把令牌覆盖成 ••••
      const prev = store.getMcpServer(parsed.name);
      const restore = (before: Record<string, string> | undefined, after: Record<string, string>) =>
        Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v === MASK && before?.[k] ? before[k] : v]));
      if (parsed.transport === "stdio" && prev?.transport === "stdio") parsed.env = restore(prev.env, parsed.env);
      if (parsed.transport === "http" && prev?.transport === "http") parsed.headers = restore(prev.headers, parsed.headers);
      const saved = store.upsertMcpServer(parsed);
      void s.runtime.mcp.reset(parsed.name); // 改了配置就断开重连，下次使用时按新配置连
      return saved;
    },
    "studio.deleteMcp": (name) => {
      if (!store.deleteMcpServer(name)) throw new Error(`MCP 服务器 ${name} 不存在`);
      void s.runtime.mcp.reset(name);
      for (const a of store.listAgents().filter((x) => x.mcp.includes(name))) store.upsertAgent({ ...a, mcp: a.mcp.filter((x) => x !== name) });
      return { ok: true };
    },
    "studio.deleteTool": (n) => {
      if (!store.deleteTool(n)) throw new Error(`自定义工具 ${n} 不存在`);
      for (const a of store.listAgents().filter((x) => x.tools.includes(n))) store.upsertAgent({ ...a, tools: a.tools.filter((x) => x !== n) });
      return { ok: true };
    },
    "studio.saveSkill": (sk, orig) => settings.saveSkill(sk, orig),
    "studio.deleteSkill": (id) => { settings.deleteSkill(id); for (const a of store.listAgents().filter((a) => a.skills.includes(id))) store.upsertAgent({ ...a, skills: a.skills.filter((x) => x !== id) }); },
    "knowledge.add": (pid, kind, text) => settings.addKnowledge(pid, kind, text),
    "knowledge.toggle": (id, on) => settings.toggleKnowledge(id, on),
    "knowledge.remove": (id) => settings.removeKnowledge(id),
    "notify.readAll": () => notifier.readAll(),
    "assistant.butler": (text, attachments) => assistant.butler(text, attachments),
    "assistant.append": (m) => assistant.append(m),
    "assistant.breakdown": (project, goal) => assistant.breakdownGoal(String(project ?? ""), String(goal ?? "")),
    "assistant.updateCard": (i, p) => assistant.updateCard(i, p),
    "work.editPlan": (id, patch) => work.editPlan(id, patch),
    "work.confirmPlan": (id, patch) => work.confirmPlan(id, patch),
    "assistant.clear": () => assistant.clear(),
    "assistant.warm": () => assistant.warm(),
    "assistant.builder": (input) => assistant.builder(input),
  };
  const rpc = async (method: string, args: unknown[] = []) => {
    const fn = methods[method];
    if (!fn) throw new Error(`未知方法 ${method}`);
    const out = await fn(...args);
    invalidateState();
    s.runtime.events.emit("event", { type: "work", kind: "rpc" } as never);
    return out ?? { ok: true };
  };
  return { state, rpc, invalidateState };
}
