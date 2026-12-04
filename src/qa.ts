/**
 * 测试队列：生命周期的「测试」阶段由这里排队执行。
 * - 调度：自动（互不冲突的并行）/ 串行；冲突 = 同一环境下测试账号相同，或会修改同一类数据
 * - 真实模式：由 tester 智能体执行验收，逐条 report_case；有浏览器后端（默认内置驱动，见 browser.ts）时可用 browser 工具操作浏览器
 * - 演示模式：模拟逐步执行
 */
import { execFile } from "node:child_process";
import type { Store } from "./db.ts";
import type { Runtime } from "./runtime.ts";
import type { Settings } from "./settings.ts";
import type { HubEvent, Task } from "./types.ts";
import type { Project, QAPort } from "./work.ts";
import { z } from "zod";
import { priorityRank } from "./priority.ts";
import type { Previews } from "./preview.ts";

interface Step { desc: string; cmd: string; status: "passed" | "failed" | "skipped" | null; ms?: number; error?: string | null; found?: string; at?: string; locate?: boolean; assert?: boolean; /** 截图文件名（在截图目录下），作为这一步的证据 */ shot?: string }
interface Case { id: string; criterion: number | null; kind: "browser" | "unit" | "check" | "health"; title: string; mutates: string[]; status: "passed" | "failed" | "running" | "skipped" | "unverified" | "deferred" | null; steps: Step[]; note?: string; /** deferred 且依赖别的工作项取数据 / 环境：那张单的编号 */ dependsOn?: string }
export interface QARun {
  id: string; /** Hub 内部编号（工作目录、预览隔离、反查工作项都按它） */ issueKey: string; /** 给人和智能体看的编号（来源系统的） */ displayKey?: string; title: string; projectId: string; pr: number | null; hotfix: boolean; priority: number;
  status: "queued" | "running" | "passed" | "failed" | "cancelled"; trigger: string; browser: string | null; env: string; account: string | null;
  mutates: string[]; cases: Case[]; queuedAt: string; others?: string[]; startedAt?: string; endedAt?: string; wait: string | null; cursor: { c: number; s: number } | null;
  simulated: boolean; taskId?: string; failAt?: number; boosted?: boolean;
  /** 超过验收时限被 Hub 停掉的：没汇报的用例记为没验完（不是缺陷） */
  timedOut?: boolean;
  /** 测试任务真正开始跑的时间（拿到运行名额之后）。验收时限从这里算，排队等名额不计时 */
  runningAt?: string;
  /**
   * check = 本地交付合并前的代码层检查（测试阶段的一步，不是「验收」）：不开浏览器，只能在页面上验证的标准
   * 报 deferred 留给合并后的页面验收。「验收」板块不显示它，显示在工作项详情的「合并前检查」里
   */
  stage?: "check";
  /** 本次验收的预览环境（工作项分支）与无头浏览器 */
  previewUrl?: string | null; previewError?: string | null; browserId?: string | null;
  /** false = 只做代码层验收（不开浏览器）；true = 页面验收。缺省按环境自动判断 */
  web?: boolean;
}
/** 一次验收的结论。onlyUnverified = 没有一条是「验过不符合预期」，只是有几条没验完 */
/**
 * Hub 自己填的「没验完」：测试任务没跑起来、被取消、超时、没汇报。这些什么都没验，要补验
 */
const INFRA_UNVERIFIED = /没有汇报这条用例|测试运行(失败|已取消)|验收超过 \d+ 分钟还没做完/;
/**
 * 「没验完」能不能直接放行：tester 真的跑了（至少一条验过且通过、没有一条发现缺陷），
 * 剩下没验完的都是它自己判断本机验不了（要真实批次数据、线上环境…）而不是没跑起来。
 * 代码层面没问题就过——补验多少次结果都一样（12-01 OPS-386 同一句话验了 13 次）
 */
function unverifiedPasses(r: { cases: { status: string | null; note?: string }[] }): boolean {
  const unver = r.cases.filter((c) => c.status === "unverified");
  return unver.length > 0 && !r.cases.some((c) => c.status === "failed") && r.cases.some((c) => c.status === "passed")
    && unver.every((c) => !INFRA_UNVERIFIED.test(c.note ?? ""));
}
/**
 * 测试任务一律按「紧急」排 CLI 名额：验收是流水线的咽喉，开发智能体把名额占满时，
 * 按工作项自己的优先级排会一直轮不上（12-01 有验收排了 40 分钟没开始）。
 */
const QA_PRIORITY = 1;
export interface QAResult { passed: boolean; note: string; cases: number; onlyUnverified: boolean; unverified: string[]; /** 依赖别的工作项才能验的用例：Hub 挂到那张单上，数据回来后由它重跑 */ deferredTo?: { title: string; dependsOn: string; note: string }[] }
type IssueLike = { key: string; /** Hub 内部编号：验收记录、工作目录、本机隔离都按它 */ hubKey?: string; title: string; description: string; labels: string[]; projectId: string; pr: { number: number } | null; priority: number; quality: { criteria: string[] } };

const WEB = /页面|首页|导航|按钮|登录|博客|表单|移动端|样式|展示|定价|seo|前端|UI/i;
const now = () => new Date().toISOString();

export function detectDevEye(): Promise<boolean> {
  return new Promise((r) => execFile("/bin/sh", ["-c", "command -v deveye"], (e, out) => r(!e && !!out.trim())));
}

export class QA implements QAPort {
  private store: Store;
  private runtime: Runtime;
  private settings: Settings;
  private proj: (id: string) => Project | undefined;
  private simulate: boolean;
  /** 本机装了 deveye 命令（没有注入 previews 时的旧用法：直接把命令交给 deveye CLI） */
  cliDevEye = false;
  /** 能为验收提供浏览器：有预览模块时看所选后端（默认内置驱动），否则看 deveye 命令 */
  get browserOn() { return this.previews ? this.previews.hasBrowser() : this.cliDevEye; }
  /** 预览环境与浏览器（由 index 注入）；没有时不做本地预览 */
  previews: Previews | null = null;
  /** 工作项的 worktree 目录（由 index 注入） */
  worktreeFor: ((issueKey: string) => string | null) | null = null;
  /** 按编号找工作项（tester 报「依赖别的工作项」时校验用）：返回显示编号、Hub 内部编号、状态；找不到返回 null */
  resolveIssue: ((ref: string) => { key: string; hubKey: string; status: string } | null) | null = null;
  private waiters = new Map<string, ((r: QAResult) => void)[]>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private browsers: { id: string; status: "idle" | "busy"; runId: string | null }[] = [];
  private ticker: ReturnType<typeof setInterval>;
  /** 测试 / 关闭时停止调度 */
  stop() { clearInterval(this.ticker); this.timers.forEach(clearTimeout); }
  /** 强制下一次验收通过或失败（测试用） */
  forceFail: boolean | null = null;

  private stepMs: number;
  constructor(store: Store, runtime: Runtime, settings: Settings, proj: (id: string) => Project | undefined, simulate: boolean, opts: { stepMs?: number } = {}) {
    this.stepMs = opts.stepMs ?? 450;
    this.store = store;
    this.runtime = runtime;
    this.settings = settings;
    this.proj = proj;
    this.simulate = simulate;
    // 重启后：生命周期里的验收（开发运行在等它的结果）随重启一起中断了，没人等结果，直接取消，
    // 工作项重新运行时会重新排队；人手动发起的验收重新排队执行
    // 测试任务被接回（Hub 重启时交接给新进程、还在跑）的不动，结果照常回来
    const alive = (r: QARun) => r.status === "running" && !!r.taskId && ["pending", "running"].includes(store.getTask(r.taskId)?.status ?? "");
    for (const r of this.runs().filter((r) => (r.status === "running" || r.status === "queued") && !alive(r))) {
      if (r.trigger === "manual") {
        if (r.status === "running") { r.status = "queued"; r.cases.forEach((c) => { c.status = null; c.steps.forEach((s) => (s.status = null)); }); }
      } else {
        r.status = "cancelled";
        r.endedAt = now();
        r.cursor = null;
        r.cases.forEach((c) => { if (c.status === "running" || c.status === null) { c.status = "skipped"; c.note ||= "服务重启，验收已取消（工作项重新运行时会重新排队）"; } });
      }
      this.save(r);
    }
    runtime.events.on("event", (e: HubEvent) => {
      if (e.type === "task" && ["completed", "failed", "cancelled"].includes(e.task.status)) {
        const r = this.runs().find((x) => x.taskId === e.task.id && x.status === "running");
        if (r) this.finishReal(r, e.task);
      }
    });
    this.registerTools();
    this.ticker = setInterval(() => this.tick(), 1000);
  }
  private emit() {
    // SAFETY: HubEvent is a discriminated union and its "work" member is exactly { type: "work", kind, ...extra }; this literal matches that member, TypeScript just can't narrow a hand-built literal against the union.
    this.runtime.events.emit("event", { type: "work", kind: "qa" } as unknown as HubEvent);
  }
  runs(): QARun[] { return this.store.docList<QARun>("qa_runs"); }
  run(id: string) { return this.store.docGet<QARun>("qa_runs", id); }
  private save(r: QARun) { this.store.docPut("qa_runs", r.id, r); this.byIssue = null; }
  /** 按工作项分组的验收记录（只读缓存，任何写入都会让它失效）。看板每次刷新要给每张卡片查一遍，不能每次都整表解析 */
  private byIssue: Map<string, QARun[]> | null = null;
  /** 测试任务属于哪张工作项（CLI 底座据此在该工作项的 worktree 里跑验收） */
  issueKeyOfTask(taskId: string): string | null { return this.runs().find((r) => r.taskId === taskId)?.issueKey ?? null; }
  runsFor(key: string) {
    if (!this.byIssue) {
      this.byIssue = new Map();
      for (const r of this.runs()) { const l = this.byIssue.get(r.issueKey); if (l) l.push(r); else this.byIssue.set(r.issueKey, [r]); }
    }
    return (this.byIssue.get(key) ?? []).slice().reverse();
  }
  /**
   * 状态接口里的验收记录：结束了的不带每一步的命令（占整个状态接口的大半，界面只有打开某次验收时才用），
   * 打开时用 fullRun 取完整的。进行中、排队中的照旧带全，详情页要实时显示
   */
  private lite(r: QARun): QARun & { lite?: boolean } {
    if (r.status === "running" || r.status === "queued") return r;
    // 列表、卡片、详情摘要只看步骤的状态、截图、是不是断言；其余（命令、说明、报错、时间）打开详情时再取
    return { ...r, lite: true, cases: r.cases.map((c) => ({ ...c, steps: c.steps.map((st) => ({ status: st.status, cmd: "", desc: "", ...(st.shot ? { shot: st.shot } : {}), ...(st.assert ? { assert: st.assert } : {}), ...(st.found ? { found: st.found } : {}) }) as typeof st) })) };
  }
  fullRun(id: string): QARun | null { return this.run(id) ?? null; }
  state() { return { runs: this.runs().slice(-200).map((r) => this.lite(r)), settings: this.settings.get().qa, browsers: this.browsers, browserReady: this.browserOn, engine: this.previews?.engine() ?? (this.cliDevEye ? "deveye" : null), deveyeInstalled: this.cliDevEye }; }

  private buildCases(i: IssueLike, webOverride?: boolean): Case[] {
    // 浏览器用例要有地方可打开、有工具可用：真实模式下必须配置了测试地址且装有 DevEye。
    // 只凭描述里出现「页面」「前端」就生成浏览器用例，会让项目骨架这类任务全是跑不了的浏览器验收。
    const env = this.proj(i.projectId)?.env;
    const auto = this.simulate ? WEB.test(`${i.title}${i.description}`) || !!env?.baseUrl : this.browserOn && !!(env?.baseUrl || env?.preview || (env?.previewCmd && this.previews));
    // 显式要求不开浏览器（例如合并前的代码层验收）时一律不开；要求开时还得真有浏览器和地址
    const web = webOverride === false ? false : webOverride === true ? auto : auto;
    const mut = (t: string) => (/提交|创建|删除|支付|订单|登录|注册/.test(t) ? [/支付|订单/.test(t) ? "orders" : /登录|注册/.test(t) ? "session" : "content"] : []);
    const cases: Case[] = i.quality.criteria.map((c, n) => web ? {
      id: `c${n + 1}`, criterion: n, kind: "browser", title: c, mutates: mut(c), status: null,
      steps: [
        { desc: "打开页面", cmd: "browser navigate goto {url} --wait-for main", status: null },
        { desc: "获取可交互元素快照，定位目标元素", cmd: "browser snapshot --interactive-only --compact", status: null, locate: true },
        { desc: n % 2 ? "输入测试数据" : "点击目标元素", cmd: n % 2 ? 'browser type --uid e{uid} "测试数据" --enter' : "browser click --uid e{uid}", status: null },
        { desc: "等待结果出现", cmd: 'browser wait --text "成功" --timeout 8000', status: null },
        { desc: `断言：${c}`, cmd: "browser screenshot -o shots/{run}-{case}.png", status: null, assert: true },
      ],
    } : {
      id: `c${n + 1}`, criterion: n, kind: i.labels.includes("bug") ? "unit" : "check", title: c, mutates: [], status: null,
      // 演示模式沿用示意命令；真实模式由 tester 在 worktree 里自己决定读哪些代码、跑哪些命令
      steps: this.simulate
        ? [{ desc: "准备", cmd: "pnpm test:setup", status: null }, { desc: `验证：${c}`, cmd: `pnpm vitest run -t "${c.slice(0, 16)}"`, status: null, assert: true }]
        : [{ desc: "阅读相关代码与测试", cmd: "（tester 在工作项的 worktree 中查看）", status: null }, { desc: `验证：${c}`, cmd: "（运行相关测试 / 构建 / 命令并核对结果）", status: null, assert: true }],
    });
    if (web) cases.push({ id: "health", criterion: null, kind: "health", title: "页面健康检查（控制台 / 网络 / 无障碍）", mutates: [], status: null, steps: [
      { desc: "控制台无报错", cmd: "browser console --level error --compact", status: null, assert: true },
      { desc: "关键接口无 5xx", cmd: "browser network --status 5xx --compact", status: null, assert: true },
      { desc: "无障碍审计无严重问题", cmd: "browser accessibility --compact", status: null, assert: true },
    ] });
    return cases;
  }
  /** 本地预览（每个工作项单独起一份）：开始验收时才有地址，先记为 preview */
  private localPreview(r: QARun) { return !this.simulate && !!this.previews && !!this.proj(r.projectId)?.env.previewCmd; }
  private envFor(r: QARun) {
    if (r.web === false) return "CI";
    if (this.localPreview(r)) return "preview";
    const e = this.proj(r.projectId)?.env;
    return r.pr && e?.preview ? e.preview.replace("{pr}", String(r.pr)) : e?.baseUrl || "CI";
  }

  enqueue(i: IssueLike, trigger: string, opts: { web?: boolean; others?: string[]; stage?: "check" } = {}): string {
    const cases = this.buildCases(i, opts.web);
    const r: QARun = { web: opts.web, ...(opts.stage ? { stage: opts.stage } : {}), ...(opts.others?.length ? { others: opts.others } : {}), id: "qr_" + this.store.nextSeq("qa"), issueKey: i.hubKey ?? i.key, displayKey: i.key, title: i.title, projectId: i.projectId, pr: i.pr?.number ?? null, hotfix: i.labels.includes("hotfix"), priority: i.priority ?? 0, status: "queued", trigger, browser: null, env: "", account: null, mutates: [...new Set(cases.flatMap((c) => c.mutates))], cases, queuedAt: now(), wait: "等待调度", cursor: null, simulated: this.simulate };
    r.env = this.envFor(r);
    this.save(r);
    this.emit();
    setTimeout(() => this.tick(), 20);
    return r.id;
  }
  rerun(_id: string, issue: IssueLike) { return this.enqueue(issue, "manual"); }
  /**
   * 按现在的规则重判一次已结束的验收：当时因为「没验完」判了不通过、但没验完的都是 tester 判断本机验不了的
   * （至少一条通过、没有缺陷），现在应算通过。改判了返回新结论，否则 null
   */
  rejudge(id: string): string | null {
    const r = this.run(id);
    if (!r || r.status !== "failed" || !unverifiedPasses(r)) return null;
    r.status = "passed";
    this.save(r);
    this.emit();
    return this.result(r).note;
  }
  cancel(id: string) {
    const r = this.run(id);
    if (!r || !["queued", "running"].includes(r.status)) return;
    if (r.taskId) this.runtime.cancel(r.taskId);
    this.finish(r, "cancelled");
  }
  wait(id: string, signal?: AbortSignal) {
    return new Promise<QAResult>((resolve, reject) => {
      const r = this.run(id);
      if (r && !["queued", "running"].includes(r.status)) return resolve(this.result(r));
      const list = this.waiters.get(id) ?? [];
      list.push(resolve);
      this.waiters.set(id, list);
      signal?.addEventListener("abort", () => { this.cancel(id); reject(new Error("已取消")); }, { once: true });
    });
  }
  /**
   * 一次验收的完整失败报告，交给开发智能体返工用：每条用例的结论、tester 的说明与复现、失败步骤的命令与报错、截图文件。
   * 只给一句「x/y 通过」的话，智能体只能猜，常常修错地方。
   */
  failureReport(id: string, shotDir?: string): string {
    const r = this.run(id);
    if (!r) return "";
    const ok = r.cases.filter((c) => c.status === "passed").length;
    const lines = [`### ${r.stage === "check" ? "合并前检查" : "验收"} ${r.id}（${r.trigger === "post-merge" ? "合并后的页面验收" : r.stage === "check" ? "代码层，不开浏览器" : "交付后的验收"}）：${ok}/${r.cases.length} 通过`,
      `环境：${r.env}${r.browser ? `，浏览器 ${r.browser}` : ""}${r.account ? `，测试账号 ${r.account}` : ""}${r.previewError ? `\n预览环境问题：${r.previewError.slice(0, 500)}` : ""}`];
    for (const c of r.cases) {
      if (c.status === "passed") { lines.push(`- ✓ ${c.id} ${c.title}`); continue; }
      if (c.status === "deferred") { lines.push(`- ⏭ ${c.id} ${c.title}（${c.dependsOn ? `依赖 ${c.dependsOn}，数据回来后由它重跑` : "留到合并后的页面验收"}，不是问题）`); continue; }
      lines.push("", `#### ${c.status === "unverified" ? "◌" : "✕"} ${c.id} ${c.title}（${c.status === "unverified" ? "没验完，不是发现缺陷" : c.status ?? "未执行"}）`);
      if (c.note) lines.push(`tester 的结论与复现：\n${c.note.slice(0, 2500)}`);
      const bad = c.steps.filter((st) => st.status === "failed");
      if (bad.length) lines.push("失败的步骤：", ...bad.slice(0, 6).map((st) => `- \`${st.cmd.slice(0, 200)}\`${st.error ? `\n  报错：${st.error.slice(0, 600)}` : ""}`));
      const shots = c.steps.filter((st) => st.shot).map((st) => st.shot!);
      if (shots.length) lines.push(`截图：${shots.map((f) => (shotDir ? `${shotDir}/${f}` : f)).join("、")}`);
    }
    return lines.join("\n");
  }

  /** 一次验收里通过的浏览器用例留下的截图（文件名），给视觉评审看成品用 */
  shots(id: string): string[] {
    const r = this.run(id);
    if (!r) return [];
    return [...new Set(r.cases.filter((c) => c.kind === "browser" && c.status === "passed").flatMap((c) => c.steps.filter((st) => st.shot).map((st) => st.shot!)))];
  }

  private result(r: QARun): QAResult {
    const ok = r.cases.filter((c) => c.status === "passed").length;
    const bad = r.cases.find((c) => c.status === "failed");
    const unver = r.cases.filter((c) => c.status === "unverified");
    const err = bad?.note ?? bad?.steps.find((s) => s.status === "failed")?.error ?? r.status;
    const env = r.browser ? `（${r.browser === "local" ? "远程 Chrome" : "浏览器 " + r.browser}）` : r.env === "CI" ? "（CI）" : "";
    // 没有一条是「验过不符合预期」，只是有几条没验完：产品没发现问题，缺的是验证本身
    const onlyUnverified = !bad && unver.length > 0;
    const deferred = r.cases.filter((c) => c.status === "deferred");
    const later = deferred.length;
    const toDeps = deferred.filter((c) => c.dependsOn);
    const toPage = later - toDeps.length;
    const what = r.stage === "check" ? "合并前检查" : "验收";
    const tail = (toPage ? `，${toPage} 条留到合并后的页面验收` : "") + (toDeps.length ? `，${toDeps.length} 条依赖 ${[...new Set(toDeps.map((c) => c.dependsOn))].join("、")}（数据回来后由它重跑）` : "");
    const waived = r.status === "passed" && unver.length ? `，${unver.length} 条本机验不了（没发现缺陷，按通过处理）：${unver.map((c) => `「${c.title}」`).join("、").slice(0, 300)}` : "";
    const note = r.status === "passed" ? `${what} ${ok}/${r.cases.length - later} 通过${tail}${waived}${env}`
      : r.status === "cancelled" ? `${what}已取消`
      : onlyUnverified ? `${what} ${ok}/${r.cases.length - later} 通过${tail}，${unver.length} 条没验完（没发现缺陷）：${unver.map((c) => `「${c.title}」${c.note ?? ""}`).join("；").slice(0, 600)}`
      : `${what} ${ok}/${r.cases.length - later} 通过${tail}；「${bad?.title ?? "?"}」未通过：${err}`;
    return { passed: r.status === "passed", cases: r.cases.length, note, onlyUnverified, unverified: unver.map((c) => c.id),
      ...(toDeps.length ? { deferredTo: toDeps.map((c) => ({ title: c.title, dependsOn: c.dependsOn!, note: c.note ?? "" })) } : {}) };
  }

  // ---------- 调度 ----------
  /** 浏览器验收的并发：远程 Chrome / 串行 / 真实 DevEye（单浏览器会话）时为 1 */
  private capacity() {
    const s = this.settings.get().qa;
    if (s.browser === "local" || s.schedule === "serial") return 1;
    // 真实浏览器：Hub 为每次验收各建一个浏览器会话时可以并行；否则共用 deveye 的一个会话，只能串行
    if (!this.simulate && this.browserOn) return this.previews ? s.maxParallel : 1;
    return s.maxParallel;
  }
  /** 不需要浏览器的验收（CI：单元测试 / 检查）不占浏览器，单独限并发（ciParallel，没设时沿用浏览器数） */
  private ciCapacity() { const s = this.settings.get().qa; return s.schedule === "serial" ? 1 : Math.max(1, s.ciParallel ?? s.maxParallel); }
  private conflict(a: QARun, b: QARun): string | null {
    // 本地预览每个工作项独立（端口、数据库都隔离），互不冲突
    if (a.env !== b.env || a.env === "CI" || a.env === "preview") return null;
    // 共用的测试环境（如本机 8100）：页面验收一个一个来，避免互相改数据、互相截到对方的页面
    return `测试环境 ${a.env} 一次只跑一个页面验收`;
  }
  tick() {
    if (this.settings.get().paused) return; // 暂停流转：排着的验收不开始
    const s = this.settings.get().qa;
    let changed = false;
    const running = this.runs().filter((r) => r.status === "running");
    const queued = this.runs()
      .filter((r) => r.status === "queued")
      .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || Number(b.hotfix) - Number(a.hotfix) || a.queuedAt.localeCompare(b.queuedAt));
    // 验收时限：tester 会做长时间观察（sleep 七八分钟盯数据库），一次验收占着浏览器一两个小时，后面全堵住。
    // 超时就停掉，没汇报的用例记为没验完——没发现缺陷，补验即可，不退回开发
    const limit = Math.max(5, s.timeoutMin ?? 40) * 60_000;
    for (const r of running) {
      if (r.simulated || r.timedOut || !r.taskId) continue;
      // 时限从测试任务真正开始跑算起：还在排队等 CLI 名额的不计时（否则没开始就被判超时，循环排队）
      if (!r.runningAt) {
        if (this.store.getTask(r.taskId)?.status !== "running") continue;
        r.runningAt = now();
        this.save(r);
        continue;
      }
      if (Date.now() - Date.parse(r.runningAt) < limit) continue;
      r.timedOut = true;
      this.save(r);
      this.runtime.cancel(r.taskId);
    }
    for (const r of queued) {
      const prev = r.wait;
      const ci = this.envFor(r) === "CI";
      const busy = ci ? running.filter((x) => x.env === "CI").length >= this.ciCapacity() : running.filter((x) => x.env !== "CI").length >= this.capacity();
      if (ci && busy) r.wait = `并行已满（${this.ciCapacity()} 个 CI 验收）`;
      else if (busy) r.wait = s.browser === "local" ? "远程 Chrome 一次只执行一个验收" : s.schedule === "serial" ? "串行模式：等待前一个验收完成" : `并行已满（${this.capacity()} 个浏览器）`;
      else {
        r.env = this.envFor(r);
        const accounts = this.proj(r.projectId)?.env.accounts ?? [];
        const used = new Set(running.filter((x) => x.env === r.env).map((x) => x.account));
        r.account = accounts.find((a) => !used.has(a)) ?? accounts[0] ?? null;
        const c = running.map((x) => [x, this.conflict(x, r)] as const).find(([, why]) => why);
        if (c) r.wait = `与 ${c[0].issueKey} 冲突：${c[1]}`;
        else { r.wait = null; this.start(r); running.push(r); }
      }
      if (prev !== r.wait) { changed = true; this.save(r); }
    }
    if (changed) this.emit();
  }
  private browserFor(r: QARun): string | null {
    if (r.env === "CI") return null;
    const s = this.settings.get().qa;
    if (s.browser === "local") return "local";
    let b = this.browsers.find((x) => x.status === "idle");
    if (!b && this.browsers.length < s.maxParallel) { b = { id: `b-${this.browsers.length + 1}`, status: "idle", runId: null }; this.browsers.push(b); }
    if (!b) return null;
    b.status = "busy";
    b.runId = r.id;
    return b.id;
  }
  private start(r: QARun) {
    r.status = "running";
    r.startedAt = now();
    r.browser = this.browserFor(r);
    r.cursor = { c: 0, s: 0 };
    r.cases[0].status = "running";
    if (r.simulated) {
      const tries = this.runs().filter((x) => x.issueKey === r.issueKey && x.id !== r.id).length;
      const failRoll = this.forceFail ?? Math.random() < (tries ? 0.12 : 0.3);
      r.failAt = failRoll ? Math.floor(Math.random() * Math.max(1, r.cases.length - 1)) : -1;
      this.save(r);
      this.stepLater(r.id);
    } else {
      const agent = this.store.getAgent("tester") ? "tester" : this.store.listAgents()[0]?.name;
      if (!agent) return this.finish(r, "failed");
      if (r.env === "preview") { this.save(r); void this.startWithPreview(r.id, agent); this.emit(); return; }
      const t = this.submitQaTask(agent,r);
      r.taskId = t.id;
      this.save(r);
    }
    this.emit();
  }
  /** 先在工作项的 worktree 里起预览、建浏览器，再交给 tester；预览起不来时照样交给 tester，并说明原因 */
  private async startWithPreview(id: string, agent: string) {
    let r = this.run(id)!;
    const cwd = this.worktreeFor?.(r.issueKey) ?? null;
    const cmd = this.proj(r.projectId)?.env.previewCmd ?? "";
    r.wait = "正在启动本分支的预览环境…";
    this.save(r);
    this.emit();
    if (cwd && cmd && this.previews) {
      const slug = r.issueKey.toLowerCase().replace(/[^a-z0-9]+/g, "_");
      const h = await this.previews.start(r.id, cwd, cmd, { HUB_ISSUE_KEY: r.issueKey, HUB_ISSUE_SLUG: slug });
      r = this.run(id)!;
      if (h.ready) {
        r.previewUrl = h.url;
        r.env = h.url;
        if (this.browserOn) r.browserId = await this.previews.browser(r.id).catch((e) => { r.previewError = `浏览器启动失败：${(e as Error).message}`; return null; });
      } else r.previewError = `${h.error}。日志末尾：\n${h.log}`;
    } else r.previewError = !cwd ? "找不到这个工作项的工作目录" : "项目没有配置预览命令";
    r = { ...this.run(id)!, previewUrl: r.previewUrl, env: r.env, browserId: r.browserId, previewError: r.previewError, wait: null };
    // 准备期间被取消了：收拾掉预览
    if (r.status !== "running") { this.previews?.stop(r.id); this.save(r); return; }
    const t = this.submitQaTask(agent,r);
    r.taskId = t.id;
    this.save(r);
    this.emit();
  }
  private submitQaTask(agent: string, r: QARun) {
    return this.runtime.submit(agent,this.taskInput(r),{source:'qa',priority:QA_PRIORITY,
      boardScope:{projectId:r.projectId,issueKey:r.issueKey,activity:r.stage==='check'?'合并前检查':'测试验收'}});
  }
  private taskInput(r: QARun) {
    const parts = [`请对工作项 ${r.displayKey ?? r.issueKey}「${r.title}」做验收测试。`];
    if(this.proj(r.projectId)?.delivery?.mode==='local') parts.push('本地交付只在配置的本地仓库和本地测试环境验证。依赖远端合并、部署或人工现场复测的条目，在原单说明本地证据与远端未验证部分，交人工提测，不为此建单或挂外部依赖。本地能验证的条目照常执行，缺证据不得报通过。');
    if (r.previewUrl) parts.push(`测试环境：${r.previewUrl}（这个工作项分支的本地预览，Hub 刚刚启动，后端为假模型，数据库独立）`);
    else if (r.env && r.env !== "CI" && r.env !== "preview") parts.push(`测试环境：${r.env}`);
    if (r.account) parts.push(`测试账号：${r.account}`);
    if (r.previewError) parts.push(`⚠ 本分支的预览环境没有启动成功：${r.previewError}\n请先判断原因：如果是这个分支的代码问题（构建失败、启动报错），把相关浏览器用例判为失败并写清原因；如果是环境问题，在结论里说明，并尽量用检查型方式（读代码、跑测试）验证。`);
    parts.push(`用例（逐条执行，每条完成后调用 report_case 汇报）：\n${r.cases.map((c) => `- ${c.id}：${c.title}`).join("\n")}`);
    // 只判这张单的事：别的工作项负责的问题、主干上本来就有的问题，不该让这张单返工（返工的开发会越界去改别人的范围）
    // 依赖别的工作项才能验的标准（要真实批次数据、要另一张单回填的取证……）：直接标出来挂到那张单上，
    // 不要一遍遍报「没验完」——补验多少次都一样（12-01 OPS-386 同一句话验了 10 次）
    if (r.trigger !== "post-merge") parts.push([
      "依赖别的工作项的标准：如果某条只能用另一张工作项取回的数据 / 环境才能验证（例如要求「在真实批次重跑里不再出现」，而那批数据的取证由 OPS-xxx 负责、还没回填），",
      "先用能拿到的东西把能验的部分验掉（同型构造回归、单测、读代码），然后报 status=\"deferred\"，depends_on 填那张单的编号，note 写清已验了什么、还差什么数据。",
      "Hub 会把这条挂到那张单上，数据回来后由它重跑。只有确实由别的工作项负责提供的才能这样报；本来能用现有代码、测试、环境验证的照常验，不确定该找哪张单就报 unverified。",
    ].join("\n"));
    parts.push([
      "报 failed 之前先确认两件事，并写进 note 开头：",
      "1. 这个反例是这个分支的改动引入的，还是历史遗留？升级 / 迁移前写入的旧数据、主干上本来就有的问题、别的工作项负责的模块，**不算本分支缺陷**，报 passed 并在 note 里写「历史遗留 / 属于 XXX」——除非验收标准明确要求处理历史数据。",
      "2. 如果这张单之前因为同一条标准被打回过，这次是不是同一个根因？是的话写「同一根因：…」；是新的反例就写清它和上次有什么不同。",
    ].join("\n"));
    parts.push(`判定范围：只有**这个分支的改动引入的问题**，或**本单验收标准要求解决的问题**，才判 failed。健康检查等用例里看到的问题，如果主干上本来就有（不是这个分支引入的，可以用 git diff 主干 确认改动没碰到相关代码），或者明确属于下面其他未完成工作项的范围，报 passed，并在 note 里写明「已知问题，不是本分支引入」或「属于 XXX-N」。${r.others?.length ? `\n其他未完成的工作项（标了「依赖本单」的会在本单之后接着做）：\n${r.others.map((o) => `- ${o}`).join("\n")}` : ""}`);
    if (this.browserOn && (r.browserId || (r.env !== "CI" && r.env !== "preview")))
      parts.push(`用 browser 工具操作浏览器（已为你准备好一个独立的无头浏览器）：先 navigate goto <测试环境地址>，再 snapshot --interactive-only 拿到元素编号（e1、e2…），用 click --uid eN / type --uid eN "文本" --enter / select --uid eN "选项" / wait --text "文字" 操作与断言；点击、输入后会直接返回新的元素快照，编号以最新一次为准。console --level error 看控制台报错，network --status 5xx 看失败的接口，screenshot 截图。每条浏览器用例都要真的在页面上操作，并把看到的结果写进汇报。
**每条浏览器用例在汇报 passed 之前，必须对验证点所在的页面 screenshot 至少一张**（停在能看到被验证内容的位置；需要整页时加 --full）。没有截图的浏览器用例报 unverified 并说明原因（没截到图属于没验完，不是产品有缺陷）。截图会作为验收证据展示给人看，也会交给视觉评审看成品：这个工作项改动或新增的每个页面，至少有一张 screenshot --full 的整页截图（数据加载完、处于正常使用时的样子）。
同一个页面能同时证明几条标准时，截一张图、在每条的说明里写上这张截图的文件名即可，不必反复截。`);
    else if (r.stage === "check") parts.push([
      "这是**合并前检查**：代码还在开发分支上，没有合进本机开发服务，所以这次不开浏览器。合并进 dev 之后还会有一次页面验收，在页面上把所有标准再验一遍。",
      "逐条判断：",
      "- 能通过读代码、跑测试 / 构建 / 命令验证的：照常验，报 passed 或 failed。",
      "- **只能在页面上看到效果才能验证的**（页面显示、交互、样式、跳转），或者是流程类、要人确认的：报 **deferred**，note 里写一句为什么要留到合并后。不要报 unverified，也不要硬判 failed。",
      "- 本来能用代码验证、但这次没能验（环境起不来、缺数据）：报 unverified 并写明原因。",
      "页面类标准涉及的后端接口、数据和计算逻辑，仍然要在这次验掉。只有「页面上看起来对不对」这一层可以留到合并后。",
    ].join("\n"));
    else parts.push("当前没有可用的浏览器，请根据交付内容和代码做检查型验收。");
    parts.push("资源：本机多张单共用。跑测试只跑相关的文件，不要用 `--root /` 或扫整个文件系统的命令；单个进程超过 4 GB 会在工作项里提醒。");
    parts.push(`时间：一次验收最多 ${Math.max(5, this.settings.get().qa.timeoutMin ?? 40)} 分钟，超时没汇报的用例记为没验完。**不要做长时间观察**（sleep 超过 1 分钟、连续盯几分钟看数据会不会变）：需要观察一段时间才能下结论的，用代码 / 测试 / 日志论证，做不到就报 unverified 写明要怎么观察。每验完一条就立刻 report_case，不要攒到最后。`);
    parts.push("当前工作目录就是这个工作项的代码（开发分支）。可以阅读代码、安装依赖、运行测试和构建命令来验证；**不要修改、新增或提交任何文件**，发现问题如实汇报即可，修复由开发智能体负责。\n全部用例汇报完后，用一句话给出总体结论。");
    return parts.join("\n\n");
  }
  private stepLater(id: string) { this.timers.set(id, setTimeout(() => this.step(id), this.stepMs + Math.random() * this.stepMs)); }
  private step(id: string) {
    const r = this.run(id);
    if (!r || r.status !== "running" || !r.cursor) return;
    const c = r.cases[r.cursor.c];
    const s = c.steps[r.cursor.s];
    s.ms = 250 + Math.floor(Math.random() * 900);
    s.at = now();
    if (s.locate) s.found = `e${12 + r.cursor.c * 3} ${["button「提交」", "textbox「搜索」", "link「详情」", "button「登录」"][r.cursor.c % 4]}`;
    const fail = !!s.assert && r.failAt === r.cursor.c;
    s.status = fail ? "failed" : "passed";
    if (fail) s.error = c.kind === "health" ? "控制台有 2 条报错：TypeError: Cannot read properties of undefined (reading 'map')" : c.kind === "browser" ? "断言失败：未找到文本「成功」，实际显示「网络错误，请重试」" : "核对未通过：交付内容缺少这一条标准要求的信息";
    r.cursor.s++;
    if (fail || r.cursor.s >= c.steps.length) {
      c.status = fail ? "failed" : "passed";
      if (fail) c.steps.slice(r.cursor.s).forEach((x) => (x.status = "skipped"));
      r.cursor = { c: r.cursor.c + 1, s: 0 };
      if (r.cursor.c < r.cases.length) r.cases[r.cursor.c].status = "running";
    }
    if (r.cursor.c >= r.cases.length) return this.finish(r);
    this.save(r);
    this.emit();
    this.stepLater(id);
  }
  private finishReal(r: QARun, t: Task) {
    const mins = Math.max(5, this.settings.get().qa.timeoutMin ?? 40);
    if (r.timedOut) for (const c of r.cases) if (c.status === null || c.status === "running") { c.status = "unverified"; c.note = `验收超过 ${mins} 分钟还没做完，Hub 停掉了（没发现缺陷，补验即可）`; }
    // 测试智能体没给结论（没跑起来：没模型 / 余额不足 / 被取消；或者没汇报就结束）：没验完，不是发现缺陷。
    // 记成 failed 会算一次「测试没过」、退回开发，满 3 次还会开新一轮（12-01 OPS-380 第 1 轮就这样被推进了第 2 轮）
    for (const c of r.cases) if (c.status === null || c.status === "running") { c.status = "unverified"; c.note = t.status === "completed" ? "测试智能体没有汇报这条用例（没验完，补验即可）" : `测试运行${t.status === "cancelled" ? "已取消" : `失败：${(t.error ?? "").slice(0, 300)}`}（没验完，补验即可）`; }
    this.finish(r);
  }
  private finish(r: QARun, status?: QARun["status"]) {
    clearTimeout(this.timers.get(r.id));
    this.timers.delete(r.id);
    this.previews?.stop(r.id);
    // deferred（留到合并后页面验收）不算没通过：合并后那次会把所有标准在页面上再验一遍。
    // 本机验不了的（tester 验过能验的部分、写明缺什么才报 unverified）：没发现缺陷就按通过，不补验、不退回
    r.status = status ?? (r.cases.some((c) => c.status === "failed") || !unverifiedPasses(r) && r.cases.some((c) => c.status === "unverified") ? "failed" : "passed");
    r.endedAt = now();
    r.cursor = null;
    const b = this.browsers.find((x) => x.runId === r.id);
    if (b) { b.status = "idle"; b.runId = null; }
    this.save(r);
    const res = this.result(r);
    for (const w of this.waiters.get(r.id) ?? []) w(res);
    this.waiters.delete(r.id);
    this.emit();
    setTimeout(() => this.tick(), 30);
  }

  // ---------- 测试智能体的工具 ----------
  private registerTools() {
    const runOf = (task: Task) => this.runs().find((r) => r.taskId === (task.parentId ? task.rootId : task.id) && r.status === "running");
    this.runtime.addTool({
      name: "report_case",
      description: "汇报一条验收用例的结果。status：passed = 验过且符合预期；failed = 验过，发现不符合预期（写清现象与复现）；unverified = 没能验（环境起不来、缺数据、没权限、浏览器工具不配合等），不是发现缺陷。拿不准时用 unverified，不要用 failed——failed 会让开发去改代码，unverified 只会把这条补验一次。",
      input_schema: { type: "object", properties: { case_id: { type: "string" }, status: { type: "string", enum: ["passed", "failed", "unverified", "deferred"] }, depends_on: { type: "string", description: "status=deferred 且这条只能用别的工作项取回的数据 / 环境才能验证时，填那张单的编号（如 OPS-427）" }, note: { type: "string", description: "结论；failed 写明现象与复现步骤；unverified 写明还差什么才能验" } }, required: ["case_id", "status", "note"], additionalProperties: false },
    }, async (raw, { task }) => {
      const p = z.object({ case_id: z.string(), status: z.enum(["passed", "failed", "unverified", "deferred"]), note: z.string(), depends_on: z.string().optional() }).safeParse(raw);
      if (!p.success) return { content: `参数不合法：${p.error.message}`, isError: true };
      const r = runOf(task);
      if (!r) return { content: "当前不在验收任务中", isError: true };
      let dependsOn: string | undefined;
      if (p.data.status === "deferred" && p.data.depends_on?.trim()) {
        // 依赖别的工作项：合并后的页面验收是最后一道，不能再往外推；被依赖的单要存在、不是自己、还没结束
        if (r.trigger === "post-merge") return { content: "合并后的页面验收是最后一道，不能再留给别的工作项。验不了请报 unverified 并写明原因。", isError: true };
        const dep = this.resolveIssue?.(p.data.depends_on.trim()) ?? null;
        if (!dep) return { content: `找不到工作项 ${p.data.depends_on}。写被依赖那张单的编号（如 OPS-427）；不确定是哪张单就报 unverified。`, isError: true };
        if (dep.hubKey === r.issueKey) return { content: "depends_on 不能是这张单自己。", isError: true };
        if (dep.status === "done" || dep.status === "canceled") return { content: `${dep.key} 已经${dep.status === "done" ? "完成" : "取消"}了，它负责的数据 / 环境应该已经有了（或不会再有）：照常验证这条，验不了报 unverified。`, isError: true };
        dependsOn = dep.key;
      } else if (p.data.status === "deferred" && r.stage !== "check")
        return { content: "deferred 只能在合并前检查里用（合并后还会有页面验收），或者在 depends_on 里写明依赖哪张工作项。这次验收就是最后一道，验不了请报 unverified 并写明原因。", isError: true };
      const c = r.cases.find((x) => x.id === p.data.case_id);
      if (!c) return { content: `用例 ${p.data.case_id} 不存在，可用：${r.cases.map((x) => x.id).join("、")}`, isError: true };
      if (c.kind === "browser" && p.data.status === "passed" && !c.steps.some((s) => s.shot)) claimShots(r, c, p.data.note);
      if (c.kind === "browser" && p.data.status === "passed" && !c.steps.some((s) => s.shot))
        return { content: `${c.id} 是浏览器用例，报 passed 前先用 browser screenshot 在验证点截一张图作为证据，然后再汇报。`, isError: true };
      c.status = p.data.status;
      c.note = p.data.note;
      if (dependsOn) c.dependsOn = dependsOn; else delete c.dependsOn;
      if (!c.steps.some((s) => s.status)) c.steps = [{ desc: p.data.note, cmd: "report_case", status: p.data.status === "passed" ? "passed" : p.data.status === "deferred" ? "skipped" : "failed", error: p.data.status === "passed" || p.data.status === "deferred" ? null : p.data.note, at: now() }];
      const next = r.cases.findIndex((x) => !x.status || x.status === "running");
      r.cursor = next >= 0 ? { c: next, s: 0 } : null;
      if (next >= 0) r.cases[next].status = "running";
      this.save(r);
      this.emit();
      return { content: `已记录 ${c.id}：${c.status}` };
    }, (task) => !!runOf(task));

    this.runtime.addTool({
      name: "browser",
      description: "执行一条浏览器命令，如：navigate goto https://example.com、snapshot --interactive-only、click --uid e12、type --uid e7 \"文本\" --enter、select --uid e3 \"选项\"、wait --text \"成功\"、console --level error、network --status 5xx、screenshot、eval \"document.title\"。",
      input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
    }, async (raw, { task, signal }) => {
      const cmd = String((raw as { command?: string })?.command ?? "").trim();
      const args = splitArgs(cmd);
      const ALLOW = new Set(["navigate", "open", "snapshot", "screenshot", "click", "type", "fill", "fill-form", "select", "check", "uncheck", "hover", "scroll", "keyboard", "press", "wait", "console", "network", "accessibility", "performance", "page-info", "dom", "eval", "tabs"]);
      if (!ALLOW.has(args[0] ?? "")) return { content: `不支持的命令：${args[0]}`, isError: true };
      const r = runOf(task);
      const started = Date.now();
      // 有预览模块：发给这次验收的浏览器会话（还没有就现建）；否则沿用旧办法直接调 deveye 命令
      const out = r && this.previews
        ? await this.previews.exec(r.id, args, signal)
        : await new Promise<{ ok: boolean; text: string }>((resolve) => {
          const child = execFile("deveye", args, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (e, stdout, stderr) => resolve({ ok: !e, text: `${stdout}${stderr}`.slice(0, 8000) }));
          signal.addEventListener("abort", () => child.kill(), { once: true });
        });
      if (r?.cursor) {
        const c = r.cases[r.cursor.c];
        if (c.steps.every((s) => s.cmd !== "report_case")) {
          if (!c.steps.some((s) => s.at)) c.steps = [];
          const shot = args[0] === "screenshot" && out.ok ? out.text.match(/截图已保存：(.+)$/m)?.[1]?.split("/").pop() : undefined;
          c.steps.push({ desc: args[0], cmd: `browser ${cmd}`, status: out.ok ? "passed" : "failed", ms: Date.now() - started, error: out.ok ? null : out.text.slice(0, 300), at: now(), ...(shot ? { shot } : {}) });
          this.save(r);
          this.emit();
        }
      }
      return { content: out.text || (out.ok ? "OK" : "命令失败"), isError: !out.ok };
    }, (task) => this.browserOn && !!runOf(task));
  }
}

/**
 * 截图是按「当前光标所在的用例」记的，tester 不按顺序验时，给后面用例截的图会挂到光标那条上，
 * 轮到汇报那条时就被判「没截图」。汇报 passed 时认领两类截图：
 * 1. 光标所在、还没汇报的用例里截的图（就是刚为这条截的）；
 * 2. 说明里点名的本次验收截图（同一个页面验证多条标准时复用一张）。
 */
export function claimShots(r: QARun, c: QARun["cases"][number], note: string) {
  const cur = r.cursor ? r.cases[r.cursor.c] : null;
  if (cur && cur !== c && !cur.status?.match(/passed|failed/)) {
    const moved = cur.steps.filter((s) => s.cmd.startsWith("browser "));
    if (moved.some((s) => s.shot)) {
      cur.steps = cur.steps.filter((s) => !moved.includes(s));
      c.steps = [...c.steps.filter((s) => s.at), ...moved];
      return;
    }
  }
  const all = new Set(r.cases.flatMap((x) => x.steps.map((s) => s.shot).filter(Boolean) as string[]));
  const named = [...new Set(note.match(/[\w.-]+\.png/g) ?? [])].filter((f) => all.has(f));
  for (const f of named) c.steps.push({ desc: "引用本次验收的截图", cmd: "browser screenshot（引用）", status: "passed", at: now(), shot: f });
}

export function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = "", q: string | null = null, has = false;
  for (const ch of s) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (cur || has) out.push(cur); cur = ""; has = false; continue; }
    cur += ch;
  }
  if (cur || has) out.push(cur);
  return out;
}
