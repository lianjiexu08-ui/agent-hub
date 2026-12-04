/**
 * 自动化：哨兵 + 定时任务。
 * 哨兵定期巡检执行中的工作项：阶段超时按处理链逐级升级（提醒 → 重启 → 改派 → 上报负责人），
 * 无心跳直接重启，测试排队过久提升优先级，失败自动重试，需求待确认过久提醒人。
 */
import type { Store } from "./db.ts";
import type { Runtime } from "./runtime.ts";
import type { HubEvent } from "./types.ts";
import type { Work } from "./work.ts";
import type { QA } from "./qa.ts";
import type { Assistant } from "./assistant.ts";
import { priorityRank } from "./priority.ts";
import { SCAN_QUEUE_RETRY_MS } from './work/scan-policy.ts';
import { pickReassignTarget } from "./roles.ts";

export interface Rules {
  phaseTimeout: { on: boolean; sla: Record<string, number>; chain: string[] };
  heartbeat: { on: boolean; minutes: number };
  queueWait: { on: boolean; minutes: number };
  retryFailed: { on: boolean; times: number };
  /** 交接记录的自动处理总开关：关掉后只记录「在等谁」、不自动恢复、不交给负责人代为决定 */
  watch: { on: boolean };
}
export interface Job { id: string; name: string; cron: string; action: "sentinel" | "sync" | "report" | "create" | "regression" | "lead" | "retro" | "flow-scan"; system?: boolean; on: boolean; projectId?: string; params?: { title: string; description: string; assignee: string }; history: { at: string; ok: boolean; result: string; manual: boolean }[]; lastAt?: string; nextAt?: string | null }

const DEFAULT_RULES: Rules = {
  phaseTimeout: { on: true, sla: { do: 90, test: 30 }, chain: ["nudge", "restart", "reassign", "escalate"] },
  heartbeat: { on: true, minutes: 10 },
  queueWait: { on: true, minutes: 15 },
  retryFailed: { on: true, times: 1 },
  watch: { on: true },
};
const DEFAULT_JOBS: Job[] = [
  { id: "j_sentinel", name: "哨兵巡检", cron: "* * * * *", action: "sentinel", system: true, on: true, history: [] },
  { id: "j_lead", name: "项目负责人巡检", cron: "*/5 * * * *", action: "lead", system: true, on: true, history: [] },
  { id: 'j_flow_scan', name: '按水位扫描待办与待规划', cron: '*/5 * * * *', action: 'flow-scan', system: true, on: true, history: [] },
  { id: "j_sync", name: "同步 GitHub / Linear", cron: "*/5 * * * *", action: "sync", on: true, history: [] },
  { id: "j_morning", name: "管家晨报", cron: "0 9 * * *", action: "report", on: true, history: [] },
  { id: "j_retro", name: "每周复盘", cron: "0 9 * * 1", action: "retro", on: true, history: [] },
];

// ---------- cron：分 时 日 月 周（* / 数字 / */N / 逗号列表） ----------
const match = (f: string, v: number) => f === "*" || f.split(",").some((p) => (p.startsWith("*/") ? v % Number(p.slice(2)) === 0 : Number(p) === v));
export function nextRun(cron: string, from = new Date()): Date | null {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [mi, ho, dm, mo, dw] = parts;
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let n = 0; n < 60 * 24 * 370; n++) {
    if (match(mi, d.getMinutes()) && match(ho, d.getHours()) && match(dm, d.getDate()) && match(mo, d.getMonth() + 1) && match(dw, d.getDay())) return d;
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

export class Automation {
  private store: Store;
  private runtime: Runtime;
  private work: Work;
  private qa: QA;
  private assistant: Assistant;
  private state = new Map<string, { level: number; lastAt?: string; reminded?: string }>();
  private retried = new Set<string>();
  private lastSweep = 0;
  private flowJobBusy = false;
  private nextSentinelAt: number;
  private flowRetryTimer?: NodeJS.Timeout;

  private armFlowRetry(backoffIfStillDue = false) {
    clearTimeout(this.flowRetryTimer);
    if (this.flowJobBusy || !this.job('j_flow_scan')?.on) return;
    const pending=this.store.flowScanQueueRetries();
    if (!pending.length) return;
    const now=Date.now();
    const ms=pending[0].at>now ? pending[0].at-now : backoffIfStillDue
      ? Math.min(SCAN_QUEUE_RETRY_MS,(pending.find(m=>m.at>now)?.at ?? now+SCAN_QUEUE_RETRY_MS)-now) : 0;
    this.flowRetryTimer=setTimeout(()=>{
      const job=this.job('j_flow_scan');
      if (job?.on) void this.runJob(job,false,true);
    },ms).unref();
  }

  constructor(store: Store, runtime: Runtime, work: Work, qa: QA, assistant: Assistant, opts: { sentinelMs: number; leadMs: number }) {
    this.store = store;
    this.runtime = runtime;
    this.work = work;
    this.qa = qa;
    this.assistant = assistant;
    if (!store.docGet("auto", "rules")) store.docPut("auto", "rules", { id: "rules", ...DEFAULT_RULES });
    for (const j of DEFAULT_JOBS) if (!store.docGet("jobs", j.id)) store.docPut("jobs", j.id, { ...j, nextAt: nextRun(j.cron)?.toISOString() ?? null });
    this.armFlowRetry(); // restart: recover pending one-minute retries without running a full scan
    // 旧版默认每小时同步：没被人改过的升级为每 5 分钟增量同步（官方 SaaS 的 Webhook 进不了内网，靠轮询）
    const sj = store.docGet<Job>("jobs", "j_sync");
    if (sj && sj.cron === "0 * * * *" && sj.name === "同步 GitHub（所有绑定仓库）") store.docPut("jobs", sj.id, { ...sj, name: "同步 GitHub / Linear", cron: "*/5 * * * *", nextAt: nextRun("*/5 * * * *")?.toISOString() ?? null });
    // 哨兵巡检：上一次还没结束（多半卡在某个没有超时的调用上）就不叠着跑；
    // 但超过 5 分钟仍未返回时另起一次并记日志——否则一次卡死会让重试、交接处理、负责人决定全部停摆（12-03 事故）
    let sentinelTick = 0, sentinelBusy = false, sentinelSince = 0;
    this.nextSentinelAt = Date.now()+opts.sentinelMs;
    setInterval(() => {
      this.nextSentinelAt = Date.now()+opts.sentinelMs;
      const j = this.job("j_sentinel");
      if (!j?.on) return;
      if (sentinelBusy && Date.now() - sentinelSince < 5 * 60_000) return;
      if (sentinelBusy) this.addLog("job", `上一次哨兵巡检超过 ${Math.round((Date.now() - sentinelSince) / 60000)} 分钟没结束，本次另起（旧的那次可能卡在模型调用上）`);
      const my = ++sentinelTick;
      sentinelBusy = true; sentinelSince = Date.now();
      void this.runJob(j).finally(() => { if (my === sentinelTick) sentinelBusy = false; });
    }, opts.sentinelMs);
    setInterval(() => { const j = this.job("j_lead"); if (j?.on) void this.runJob(j); }, opts.leadMs);
    setInterval(() => {
      for (const j of this.jobs()) if (j.on && !["sentinel", "lead"].includes(j.action) && j.nextAt && new Date(j.nextAt) <= new Date()) { j.nextAt = nextRun(j.cron)?.toISOString() ?? null; this.store.docPut("jobs", j.id, j); void this.runJob(j); }
      // 占内存很大的进程（智能体自测吃掉几个 GB）：提醒一次，不结束
      try {
        const hogs = this.work.noteHogs();
        if (hogs.length) this.addLog("reap", `${hogs.length} 个智能体进程内存超过 4 GB，已在工作项里提醒（${hogs.map((x) => `${x.rssMb} MB`).join("、")}）`);
      } catch { /* 检查失败不影响定时任务 */ }
    }, 15_000);
  }
  private emit() { this.runtime.events.emit("event", { type: "work", kind: "auto" } as unknown as HubEvent); }
  rules(): Rules { return { ...DEFAULT_RULES, ...this.store.docGet<Rules>("auto", "rules") }; }
  setRule(k: keyof Rules, p: Record<string, unknown>) { const r = this.rules(); (r as any)[k] = { ...(r as any)[k], ...p }; this.store.docPut("auto", "rules", { id: "rules", ...r }); this.emit(); }
  jobs(): Job[] { return this.store.docList<Job>("jobs"); }
  job(id: string) { return this.store.docGet<Job>("jobs", id); }
  log() { return this.store.docList("autolog").reverse().slice(0, 200); }
  private addLog(kind: string, text: string, key?: string) {
    const id = this.store.nextSeq("autolog");
    this.store.docPut("autolog", id, { id, at: new Date().toISOString(), kind, text, key });
  }
  snapshot() { return { nextSentinelAt:new Date(this.nextSentinelAt).toISOString(), rules: this.rules(), jobs: this.jobs(), log: this.log(), state: Object.fromEntries(this.state) }; }

  saveJob(j: Job) {
    if (!j.name?.trim()) throw new Error("名称不能为空");
    if (!nextRun(j.cron)) throw new Error("cron 表达式无效");
    const old = j.id ? this.job(j.id) : undefined;
    if (old?.system) throw new Error("系统任务不能修改");
    const v: Job = { ...old, ...j, history: j.history ?? old?.history ?? [], on: j.on ?? true, id: j.id || "j_" + this.store.nextSeq("job"), nextAt: nextRun(j.cron)!.toISOString() };
    this.store.docPut("jobs", v.id, v);
    this.emit();
  }
  toggle(id: string, on: boolean) { const j = this.job(id)!; j.on = on; j.nextAt = nextRun(j.cron)?.toISOString() ?? null; this.store.docPut("jobs", id, j); if (id==='j_flow_scan') this.armFlowRetry(); this.emit(); }
  remove(id: string) { const j = this.job(id); if (j && !j.system) this.store.docDelete("jobs", id); this.emit(); }

  async runJob(j: Job, manual = false, queueRetryOnly = false) {
    if (j.action === 'flow-scan' && this.flowJobBusy) return;
    if (j.action === 'flow-scan') this.flowJobBusy = true;
    let result = "", ok = true;
    try {
      if (j.action === "sentinel") { const n = await this.sentinel(); result = n ? `处理 ${n} 项` : "一切正常"; }
      if (j.action === 'flow-scan') {
        const lines: string[] = [];
        const due = queueRetryOnly ? this.store.flowScanQueueRetries().filter(m=>m.at<=Date.now()) : null;
        for (const p of this.work.projectsRaw()) {
          const ids=due && new Set(due.filter(m=>m.projectId===p.id).map(m=>m.id));
          if (ids && !ids.size) continue;
          const r = await this.work.flowScanTick(p.id, ids ?? undefined);
          if (r.todo || r.backlog) lines.push(`${p.name}${queueRetryOnly ? '（排队重试）' : ''}：待办检查 ${r.todo}、开工 ${r.started}；待规划检查 ${r.backlog}、转待办 ${r.moved}${r.queueRetry ? `；${r.queueRetry} 张排队未启动，1 分钟后重试` : ''}${r.errors ? `；判断失败 ${r.errors} 张，稍后重试` : ''}`);
          if (r.errors) ok = false;
        }
        result = lines.join('；') || '无需补单';
      }
      if (j.action === "lead") { await this.work.leadTick(); result = "已巡检"; }
      if (j.action === "sync") {
        // 按来源挑项目：只接了 Linear 的项目不该每 5 分钟尝试一次 GitHub 同步再被拒绝
        const gh = this.work.projectsRaw().filter((p) => this.work.githubSyncable(p));
        const ln = this.work.projectsRaw().filter((p) => this.work.linearSyncable(p));
        const mc = this.work.projectsRaw().filter((p) => p.multica && p.sync.source === "multica");
        const errs: string[] = [];
        for (const p of mc) await this.work.syncMultica(p.id).catch((e) => errs.push(`${p.name}（Multica）：${e.message}`));
        // 单个项目失败不影响其他项目；定时同步走增量
        for (const p of gh) await this.work.sync(p.id, { incremental: !manual }).catch((e) => errs.push(`${p.name}（GitHub）：${e.message}`));
        for (const p of ln) await this.work.syncLinear(p.id, { incremental: !manual }).catch((e) => errs.push(`${p.name}（Linear）：${e.message}`));
        result = `已同步 ${gh.length} 个 GitHub 仓库、${ln.length} 个 Linear 团队${mc.length ? `、${mc.length} 个 Multica 项目` : ""}${errs.length ? `；失败 ${errs.length} 个：${errs.join("；")}` : ""}`;
        if (errs.length) ok = false;
      }
      if (j.action === "report") { this.assistant.postReport(); result = "已推送到首页"; }
      if (j.action === "retro") {
        const out: string[] = [];
        for (const p of this.work.projectsRaw().filter((x) => x.lead.mode !== "off" && (!j.projectId || x.id === j.projectId))) {
          const r = await this.work.runRetro(p.id).catch((e) => ({ status: "failed", error: (e as Error).message, proposals: [], events: 0 }) as never as { status: string; error?: string; proposals: unknown[]; events: number });
          out.push(`${p.name}：${r.status === "skipped" ? "没有返工" : r.status === "done" ? `${r.events} 条返工，${r.proposals.length} 条修改待批准` : `失败（${r.error}）`}`);
        }
        result = out.join("；") || "没有启用负责人的项目";
      }
      if (j.action === "create" && j.projectId && j.params) {
        const v = await this.work.create({ projectId: j.projectId, title: j.params.title.replace("{date}", new Date().toLocaleDateString("zh-CN")), description: j.params.description, assignee: j.params.assignee || null, priority: 3 }, `定时任务「${j.name}」`);
        result = `已创建 ${v.key}`;
      }
      if (j.action === "regression" && j.projectId) {
        const its = this.work.list(j.projectId).filter((i) => i.status === "done").slice(0, 3);
        for (const i of its) this.qa.enqueue(i, "manual");
        result = `已加入 ${its.length} 个回归验收`;
      }
    } catch (e) { ok = false; result = (e as Error).message; }
    finally { if (j.action === 'flow-scan') { this.flowJobBusy = false; this.armFlowRetry(queueRetryOnly); } }
    if (queueRetryOnly && result==='无需补单') return result;
    const fresh = this.job(j.id) ?? j;
    fresh.history = [{ at: new Date().toISOString(), ok, result, manual }, ...(fresh.history ?? [])].slice(0, 20);
    fresh.lastAt = new Date().toISOString();
    this.store.docPut("jobs", fresh.id, fresh);
    if (result !== '无需补单' && (!["sentinel", "lead"].includes(j.action) || (result !== "一切正常" && result !== "已巡检"))) this.addLog("job", `定时任务「${j.name}」${manual ? "（手动）" : ""}：${result}`);
    this.emit();
    return result;
  }

  stuck(key: string) { const s = this.state.get(key); return s?.level ? s : null; }

  async sentinel(): Promise<number> {
    const R = this.rules();
    let acted = 0;
    // 余额不足的模型：用极小的请求探额度，恢复了就放行（不靠每 15 分钟拿工作项去撞）
    try {
      const back = await this.runtime.probeDown();
      if (back.length) { this.addLog("retry", `额度恢复：${back.map((k) => k.split("|")[1] || k).join("、")}`); acted++; }
    } catch { /* 探测失败不影响其余巡检 */ }
    // 智能体运行结束后留下的进程（自测起的开发服务等）：不回收会一直占内存，直到把机器拖垮
    try {
      const reaped = this.work.reapLeftovers();
      if (reaped.length) { this.addLog("reap", `回收了 ${reaped.length} 个运行结束后留下的进程（约 ${reaped.reduce((n, x) => n + x.rssMb, 0)} MB）`); acted++; }
    } catch { /* 回收失败不影响其余巡检 */ }
    // 交接记录：逐张核对「在等谁」，孤儿和超时的按记录接着推（总开关关掉时只记录）
    try {
      const n = await this.work.watch(R.watch?.on !== false,true);
      if (n) { acted += n; this.addLog("watch", `交接巡检已派发 ${n} 项（不代表已经推进）`); }
    } catch { /* 交接检查出错不影响其余巡检 */ }
    for (const x of this.work.health() as NonNullable<ReturnType<Work["health"]>[number]>[]) {
      const st = this.state.get(x.key) ?? { level: 0 };
      this.state.set(x.key, st);
      if (x.testing) continue;
      const sla = R.phaseTimeout.sla[x.phase ?? ""] ?? 30;
      const overSla = R.phaseTimeout.on && x.phaseMin >= sla;
      const noBeat = R.heartbeat.on && x.idleMin >= R.heartbeat.minutes;
      if (!overSla && !noBeat) { if (st.level) this.state.set(x.key, { level: 0 }); continue; }
      // 只超时、心跳正常 = 还在干活，只是慢：只提醒和上报，不重启 / 改派（会打断正在写的代码）；
      // 两步之间至少隔半个时限，走完一遍就不再重复。没有心跳才是真卡住，走完整的处理链
      const alive = !noBeat;
      let chain = noBeat && st.level === 0 ? ["restart", ...R.phaseTimeout.chain.filter((a) => a !== "restart" && a !== "nudge")] : R.phaseTimeout.chain;
      if (alive) {
        chain = chain.filter((a) => a === "nudge" || a === "escalate");
        if (!chain.length || st.level >= chain.length) continue;
        if (st.lastAt && (Date.now() - new Date(st.lastAt).getTime()) / 60000 < Math.max(5, sla / 2)) continue;
      }
      const step = chain[Math.min(st.level, chain.length - 1)];
      const reason = noBeat ? `${Math.round(x.idleMin)} 分钟无心跳` : `「${x.phase}」已 ${Math.round(x.phaseMin)} 分钟（时限 ${sla} 分钟）`;
      const issue = this.work.list().find((i) => i.key === x.key);
      const to = pickReassignTarget(this.store, x.agent, issue);
      // 只有一个开发智能体、没有可换的：改派等于重启
      const action = step === "reassign" && to === x.agent ? "restart" : step;
      await this.work.sentinelAct(x.key, action, { minutes: Math.round(Math.max(x.phaseMin, x.idleMin)), to, alive });
      this.addLog(action, `${x.key} ${reason} → ${{ nudge: "提醒", restart: "重启当前阶段", reassign: `改派给 ${to}`, escalate: "上报项目负责人" }[action]}`, x.key);
      st.level++;
      st.lastAt = new Date().toISOString();
      acted++;
    }
    if (R.queueWait.on) for (const r of this.qa.runs().filter((r) => r.status === "queued" && !r.boosted)) {
      const m = (Date.now() - new Date(r.queuedAt).getTime()) / 60000;
      if (m >= R.queueWait.minutes) { r.boosted = true; r.hotfix = true; this.store.docPut("qa_runs", r.id, r); this.addLog("boost", `${r.issueKey} 验收排队 ${Math.round(m)} 分钟，已提升优先级`, r.issueKey); acted++; }
    }
    // 失败的运行，以及「正常结束但没走完生命周期」的运行（智能体提前收工，比如工具调用出错后自己结束了）都自动重试
    // 记了续跑点（resumeFrom）的也重试：那是基础设施原因中断的（重启、哨兵重启时撞上服务重启……），即使最后一次运行显示「已取消」；
    // 人主动停止的不会留续跑点，不会被自动拉起
    const unfinished = (i: { status: string; lastRun?: { status: string } | null; lifecycleDone?: boolean; resumeFrom?: string | null }) =>
      i.lastRun?.status === "failed" || (i.lastRun?.status === "completed" && !i.lifecycleDone) || (!!i.resumeFrom && i.lastRun?.status === "cancelled");
    if (R.retryFailed.on) for (const i of this.work.list().filter((i) => i.status === "todo" && unfinished(i) && !this.retried.has(i.lastRun!.id)).sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority))) {
      // 额度用完：等到恢复时间再续跑（不记为已重试，到点后下一轮巡检会拉起）
      if (i.quotaUntil && Date.parse(i.quotaUntil) > Date.now()) continue;
      const tries = i.runs;
      // 按最近连续失败次数限流（见 Work.failStreak）；以前用总运行次数，跑过几轮的工作项就再也不会被重试
      // 重试次数用完：还能升级模型的再给一次机会（startRun 里会按「连续没跑完」升级），升级过的就交给人
      if (/需求|预算|轮仍未通过/.test(i.lastRun!.error ?? "") || ((i.failStreak ?? tries) > R.retryFailed.times && !i.canBoost)) continue;
      if (await this.work.retryFailed(i.key)) { this.retried.add(i.lastRun!.id); this.addLog("retry", `${i.key} 运行失败（${(i.lastRun!.error ?? "").slice(0, 40)}），自动重试`, i.key); acted++; }
    }
    // 因预算熔断暂停的工作项：跨天额度重置、或预算被调高后自动继续
    const resumed = await this.work.resumeBudgetHeld().catch(() => 0);
    if (resumed) { this.addLog("retry", `${resumed} 个因预算暂停的工作项已恢复执行`); acted++; }
    // 名额空出来了：放行排队等名额的工作项
    const started = await (this.work.startQueued?.() ?? Promise.resolve(0)).catch(() => 0);
    if (started) { this.addLog("retry", `${started} 个排队等名额的工作项开始执行`); acted++; }
    // 每小时清扫一次已结束工作项残留的 worktree
    if (Date.now() - this.lastSweep > 3600_000) {
      this.lastSweep = Date.now();
      const n = await this.work.sweepWorkspaces().catch(() => 0);
      if (n) { this.addLog("sweep", `回收了 ${n} 个已结束工作项的工作目录`); acted++; }
    }
    if (acted) this.emit();
    return acted;
  }
}
