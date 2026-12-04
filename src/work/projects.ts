/**
 * 项目与项目负责人：项目的增删改、仓库与 Linear 绑定、同步、状态回写；负责人巡检、分诊、验收、学习项目知识。
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上紧挨着 core 的一层。
 */
import { byPriority} from "../priority.ts";
import { devArea, pickDevRole } from "../roles.ts";
import { createHash} from "node:crypto";
import { PRIORITY_LABEL, STATUS_LABEL, TERMINAL, WorkError, defaultLead, defaultLinear, deliveryOf, localDeliveryRule, flowOf, normalizeAutoRun, now, sinceFor } from "./model.ts";
import type     { BacklogScan, BacklogScanBrief, Delivery, Flow, Handoff, Issue, Lead, LearnEvent, LinearBinding, Project} from "./model.ts";
import { validMulticaId } from "../multica.ts";
import { AgentSchema } from "../types.ts";
import { scanPolicy, tightenTestCmd, type FlowScanPolicy } from './scan-policy.ts';
import { WorkCore } from "./core.ts";
import { stagePolicy, stageTarget, executionMode } from './staged-delivery.ts';

import { projectIssueSource } from '../../public/assets/board-policy.js';

/** 一次批处理最多几条经历：一次调用给太多，模型容易只看最后几条 */
const LEARN_BATCH = 12;

export abstract class WorkProjects extends WorkCore {
  // ======================= 项目 =======================
  projects() {
    return this.projectsRaw().map((p) => {
      const its = this.issues().filter((i) => i.projectId === p.id);
      return { ...p, flowScan: scanPolicy(p.flowScan), simRemote: undefined, counts: { total: its.length, open: its.filter((i) => !["done", "canceled"].includes(i.status)).length, inProgress: its.filter((i) => i.status === "in_progress").length, review: its.filter((i) => i.status === "in_review").length } };
    });
  }
  saveProject(input: { name: string; key: string; description?: string; flowScan?: Partial<FlowScanPolicy>; sync?: Partial<Project["sync"]>; multica?: Project["multica"]; linear?: Partial<LinearBinding> | null; env?: Partial<Project["env"]>; delivery?: Partial<Delivery>; flow?: { agentPush?: Partial<Flow["agentPush"]>; start?: Partial<Handoff>; deliver?: Partial<Handoff> } }, origId?: string): Project {
    const key = String(input.key ?? "").trim().toUpperCase();
    if (!input.name?.trim()) throw new WorkError("项目名称不能为空");
    if (!/^[A-Z][A-Z0-9]{1,5}$/.test(key)) throw new WorkError("前缀为 2–6 位大写字母或数字，且以字母开头");
    if (this.projectsRaw().some((p) => p.key === key && p.id !== origId)) throw new WorkError(`前缀 ${key} 已被其他项目使用`);
    let p = origId ? this.proj(origId) : undefined;
    if (!p) p = { id: "p_" + Math.random().toString(36).slice(2, 8), name: "", key, description: "", createdAt: now(), nextNumber: 1, repo: null, sync: { mode: "off", importScope: "all", importLabel: "agent", pushNew: true, postDeliverable: true, source: "manual" }, linear: null, lastSyncAt: null, pendingRemote: 0, lead: defaultLead(), env: { baseUrl: "", preview: "", accounts: [] } };
    if (input.flowScan) p.flowScan = scanPolicy({ ...p.flowScan, ...input.flowScan });
    p.name = input.name.trim();
    p.key = key;
    p.description = input.description ?? p.description;
    if (input.sync) p.sync = { ...p.sync, ...input.sync };
    if (input.multica || p.sync.source === "multica") {
      const b = input.multica ?? p.multica;
      if (!b || !validMulticaId(b.workspace) || !validMulticaId(b.project)) throw new WorkError("请输入 Multica 工作区和项目的 UUID");
      if (this.projectsRaw().some((x) => x.id !== p.id && x.multica?.workspace === b.workspace && x.multica?.project === b.project)) throw new WorkError("该 Multica 项目已绑定其他 Hub 项目");
      p.multica = { workspace: b.workspace, project: b.project, writeBack: b.writeBack === true };
    }
    if (input.env) p.env = { ...p.env, ...input.env };
    if (input.flow) {
      const f = flowOf(p);
      p.flow = { agentPush: { ...f.agentPush, ...(input.flow.agentPush ?? {}) }, start: { ...f.start, ...(input.flow.start ?? {}) }, deliver: { ...f.deliver, ...(input.flow.deliver ?? {}) } };
    }
    if (input.delivery) {
      // 门禁命令只能改严：智能体可以给验证命令追加检查，但不能删减或放宽现有门禁
      if (input.delivery.testCmd !== undefined) {
        const bad = tightenTestCmd(deliveryOf(p).testCmd, input.delivery.testCmd);
        if (bad) throw new WorkError(bad);
      }
      const d = { ...deliveryOf(p), ...input.delivery };
      if (input.delivery.reviewAlternate != null) {
        d.reviewAlternate=stageTarget.parse(input.delivery.reviewAlternate);
        if (!d.staged || d.mode!=='local') throw new WorkError('备用评审模型仅适用于本地三阶段交付');
      }
      if (input.delivery.executionMode !== undefined) d.executionMode=executionMode.parse(input.delivery.executionMode);
      if (input.delivery.staged != null) {
        d.staged = stagePolicy.parse(input.delivery.staged);
        if (d.mode !== 'local') throw new WorkError('分阶段交付目前只支持本地交付项目');
        for (const role of ['planner','developer','code-reviewer']) if (!this.store.getAgent(role)) throw new WorkError(`分阶段交付缺少角色：${role}`);
      }
      d.baseBranch = String(d.baseBranch ?? "").trim();
      if (d.baseBranch && !/^[\w./-]+$/.test(d.baseBranch)) throw new WorkError("基线分支名不合法");
      d.localPath = String(d.localPath ?? "").trim();
      if (d.mode === "local" && !d.localPath) throw new WorkError("本地合并需要填写本机仓库目录");
      p.delivery = d;
    }
    if (input.linear !== undefined) {
      p.linear = input.linear === null ? null : { ...(p.linear ?? defaultLinear({ id: "", key: "", name: "" })), ...input.linear };
      if (p.linear?.autoRun) p.linear.autoRun = normalizeAutoRun(p.linear.autoRun);
      if (p.linear?.teamId) this.linearStates.delete(p.linear.teamId);
    }
    this.saveProj(p, { source: input.sync?.source ? "explicit" : undefined, binding: !!input.multica, flowScan: !!input.flowScan, staged:input.delivery?.staged!==undefined, executionMode:input.delivery?.executionMode!==undefined, reviewAlternate:input.delivery?.reviewAlternate!==undefined });
    this.emit("project");
    // 改了自动执行范围：立即按新范围过一遍已导入的 issue，不必等下次同步
    if (input.linear?.autoRun) void this.linearAutoPass(p.id).catch(() => {});
    return p;
  }
  deleteProject(id: string) {
    for (const i of this.issues().filter((x) => x.projectId === id)) this.remove(i.id);
    this.store.docDelete("projects", id);
    this.emit("project");
  }
  async connectRepo(id: string, fullName: string) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(fullName)) throw new WorkError("仓库格式应为 owner/repo");
    if (this.projectsRaw().some((p) => p.id !== id && p.repo?.fullName === fullName)) throw new WorkError(`${fullName} 已绑定其他项目（一个仓库只能绑定一个项目）`);
    const p = this.proj(id)!;
    if (this.github.available()) {
      const info = await this.github.repo(fullName);
      p.repo = { fullName, defaultBranch: info.default_branch };
    } else if (this.simulate) {
      p.repo = { fullName, defaultBranch: "main" };
      p.simRemote = [{ number: 3, title: "README 补充快速开始", body: "新人反馈不知道如何启动。", labels: ["docs", "agent"] }, { number: 5, title: "CI 偶发超时", body: "e2e 测试偶尔超过 10 分钟。", labels: ["bug"] }];
      p.simGhNext = 6;
    } else throw new WorkError("请先在「设置 → GitHub」配置 Token");
    if (p.sync.mode === "off") p.sync.mode = "two_way";
    // 绑定仓库本身就是"要用这个来源"，所以从「仅手动」自动提升；
    // 已经选了 Linear 的不动——绑仓库是为了推代码，不是把 issue 来源改成 GitHub
    if (!p.sync.source || p.sync.source === "manual") p.sync.source = "github";
    p.pendingRemote = p.simRemote?.length ?? 0;
    this.syncLog(id, "ok", `已绑定仓库 ${fullName}`);
    this.saveProj(p, { source: p.sync.source === "github" ? "initial-binding" : undefined });
    this.emit("project");
    // 第一次绑定仓库：先做一次不调模型、不执行命令的静态检查，给出配置初稿
    if (!this.simulate && !this.onboardOf(id)) void this.inspectRepo(id).catch(() => {});
  }

  /** 新建仓库时可选的归属：自己的账号 + 所在组织 */
  async githubOwners(): Promise<{ login: string; org: boolean }[]> {
    const gh = this.settings.get().github;
    if (this.simulate && !this.github.available()) return [{ login: gh?.login || "demo", org: false }];
    if (!this.github.available()) throw new WorkError("请先在「设置 → 集成」连接 GitHub");
    const [me, orgs] = await Promise.all([this.github.user(), this.github.orgs().catch(() => [] as string[])]);
    return [{ login: me.login, org: false }, ...orgs.map((login) => ({ login, org: true }))];
  }

  /** 新建 GitHub 仓库（带 README 初始化）并绑定到项目 */
  async createRepo(id: string, input: { owner?: string | null; org?: boolean; name: string; private?: boolean; description?: string }) {
    const p = this.proj(id);
    if (!p) throw new WorkError("项目不存在", 404);
    if (p.repo) throw new WorkError(`项目已绑定 ${p.repo.fullName}，先解绑再新建`);
    const name = (input.name ?? "").trim();
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(name) || /^\.+$/.test(name)) throw new WorkError("仓库名只能包含字母、数字、点、横线和下划线，最长 100 个字符");
    let full: string;
    if (this.simulate && !this.github.available()) {
      full = `${input.owner || this.settings.get().github?.login || "demo"}/${name}`;
    } else {
      if (!this.github.available()) throw new WorkError("请先在「设置 → 集成」连接 GitHub");
      try {
        const r = await this.github.createRepo({ org: input.org ? input.owner : null, name, private: input.private !== false, description: input.description ?? p.description });
        full = r.full_name;
      } catch (e) {
        const m = (e as Error).message;
        if (/→ 422/.test(m) && /already exists/i.test(m)) throw new WorkError(`仓库 ${input.owner ? input.owner + "/" : ""}${name} 已存在，换个名字，或直接选择已有仓库绑定`);
        if (/→ (403|404)/.test(m)) throw new WorkError("令牌没有创建仓库的权限：classic token 需要勾选 repo；细粒度令牌需要「All repositories」并给 Administration 读写权限（建到组织下还要组织允许）");
        throw new WorkError(`新建仓库失败：${m}`);
      }
    }
    this.settings.addGithubRepo(full);
    this.syncLog(id, "ok", `已新建仓库 ${full}${input.private === false ? "（公开）" : "（私有）"}`);
    await this.connectRepo(id, full);
    return this.proj(id)!.repo;
  }
  disconnectRepo(id: string) {
    const p = this.proj(id)!;
    this.syncLog(id, "warn", `已解绑仓库 ${p.repo?.fullName}；已关联的工作项保留 GitHub 编号但不再同步`);
    p.repo = null;
    p.sync.mode = "off";
    this.saveProj(p);
    this.emit("project");
  }
  protected syncLog(projectId: string, kind: string, text: string) {
    this.store.docPut("synclog", this.store.nextSeq("synclog"), { id: Date.now(), projectId, at: now(), kind, text });
  }
  syncLogOf(projectId: string) { return this.store.docList("synclog").filter((l) => l.projectId === projectId).reverse().slice(0, 30); }
  /**
   * 工作项的权威来源，三选一，互斥。
   * GitHub 绑定只负责代码与 PR，不等于「issue 从 GitHub 来」——两边都导入会让同一件活在板上出现两次，
   * 也说不清哪边改了算数，所以这里不提供 both。老数据里的 both 折算成有 Linear 就用 Linear。
   */
  protected sourceOf(p?: Project): "github" | "linear" | "multica" | "manual" {
    return projectIssueSource(p);
  }

  protected sourceLabel(p?: Project) {
    return { github: "GitHub 仓库", linear: "Linear 团队", multica: "Multica 项目", manual: "仅手动创建" }[this.sourceOf(p)];
  }
  /** 定时任务挑选项目用：同步开着就要跑（导入或推送至少有一边有事做） */
  githubSyncable(p: Project): boolean { return !!p.repo && p.sync.mode !== "off"; }
  linearSyncable(p: Project): boolean { return !!p.linear && p.linear.mode !== "off"; }


  /** 同步：导入 GitHub 新 issue、推送标记需要同步的工作项、对齐 open/closed 状态 */
  /** incremental：只读上次同步后有更新的 issue（定时同步用）；否则全量 */
  async sync(id: string, opts: { incremental?: boolean } = {}): Promise<string> {
    const p = this.proj(id);
    if (!p?.repo) throw new WorkError("项目尚未绑定 GitHub 仓库");
    if (p.sync.mode === "off") throw new WorkError("同步已关闭，请先在同步设置里开启");
    // 来源不是 GitHub 时不导入 issue，但只要开了推送，已关联的工作项状态照样写回
    if (!this.canImport(p) && !this.canPush(p)) throw new WorkError(`工作项来源是「${this.sourceLabel(p)}」，且未开启推送到 GitHub，没有可同步的内容`);
    let imported = 0, skipped = 0, pushed = 0, states = 0, pulled = 0;
    const mine = this.issues().filter((i) => i.projectId === id);
    const hasLinked = mine.some((i) => i.github);
    // 拉回远端的关闭 / 重新打开（只看上次同步后有更新的 issue；没有关联工作项时不必请求）
    if (hasLinked && (this.canImport(p) || this.canPush(p)) && this.github.available()) {
      const changed = await this.github.listIssues(p.repo.fullName, { state: "all", since: sinceFor(p.lastSyncAt) });
      for (const r of changed) {
        const i = mine.find((x) => x.github?.number === r.number);
        if (!i?.github || r.state === i.github.state) continue;
        const to = r.state === "closed" ? (r.state_reason === "not_planned" ? "canceled" : "done") : ["done", "canceled"].includes(i.status) ? "todo" : null;
        i.github = { ...i.github, state: r.state === "closed" ? "closed" : "open", syncedAt: now() };
        if (to) this.applyRemoteStatus(i, to, `GitHub #${r.number} ${r.state === "closed" ? "已关闭" : "被重新打开"}`);
        else this.save(i);
        pulled++;
      }
    }
    if (this.canImport(p)) {
      const remote = this.github.available()
        ? (await this.github.listIssues(p.repo.fullName, opts.incremental ? { state: "open", since: sinceFor(p.lastSyncAt) } : {})).map((r) => ({ number: r.number, title: r.title, body: r.body ?? "", labels: r.labels.map((l) => (typeof l === "string" ? l : l.name)) }))
        : p.simRemote ?? [];
      const keep: typeof remote = [];
      for (const r of remote) {
        if (mine.some((i) => i.github?.number === r.number)) continue;
        if (p.sync.importScope === "label" && !r.labels.includes(p.sync.importLabel)) { skipped++; keep.push(r); continue; }
        const i = this.newIssue(p, { title: r.title, description: r.body, labels: r.labels, priority: r.labels.includes("bug") ? 2 : 0, createdBy: "GitHub 导入" });
        i.github = { number: r.number, state: "open", syncedAt: now() };
        this.save(i);
        this.addComment(i.id, "system", "system", `从 GitHub #${r.number} 导入`);
        imported++;
      }
      if (!this.github.available()) p.simRemote = keep;
      if (!opts.incremental || !this.github.available()) p.pendingRemote = keep.length;
    }
    if (this.canPush(p)) {
      for (const i of this.issues().filter((x) => x.projectId === id)) {
        try { if (await this.pushState(i)) states++; }
        catch (e) { this.reportSyncError(i, `GitHub ${(e as Error).message}`); }
      }
    }
    const fresh = this.proj(id)!;
    fresh.lastSyncAt = now();
    fresh.pendingRemote = p.pendingRemote;
    if (p.simRemote) fresh.simRemote = p.simRemote;
    this.saveProj(fresh);
    const text = `同步完成：导入 ${imported} 个${skipped ? `（${skipped} 个不在导入范围内，已跳过）` : ""}、拉回远端变更 ${pulled} 个、推送 ${pushed} 个、更新状态 ${states} 个`;
    this.syncLog(id, "ok", text);
    this.emit("sync");
    return text;
  }
  protected async pushNew(i: Issue): Promise<number | null> {
    const p = this.proj(i.projectId);
    if (!this.canPush(p) || i.github) return null;
    let n: number;
    if (this.github.available()) n = (await this.github.createIssue(p!.repo!.fullName, i.title, i.description, i.labels)).number;
    else { p!.simGhNext = (p!.simGhNext ?? 100) + 1; n = p!.simGhNext; this.saveProj(p!); }
    i.github = { number: n, state: "open", syncedAt: now() };
    return n;
  }
  /**
   * 把状态写回 GitHub。
   * GitHub 只有 open / closed，表达不了「待审核」，所以额外用一个标签（默认 in-review）承载：
   * 进入待审核时打上、离开时摘掉，让 GitHub 侧也能看出这张卡在等评审。
   */
  protected async pushState(i: Issue): Promise<string | null> {
    const p = this.proj(i.projectId);
    if (!i.github || !this.canPush(p) || !p?.repo) return null;
    const notes: string[] = [];
    const want = ["done", "canceled"].includes(i.status) ? "closed" : "open";
    if (i.github.state !== want) {
      // 失败时向上抛：由调用方记录，不能悄悄把本地状态标成已同步
      if (this.github.available()) {
        await this.github.setIssueState(p.repo.fullName, i.github.number, want, i.status === "canceled" ? "not_planned" : "completed");
      }
      i.github = { ...i.github, state: want, syncedAt: now() };
      notes.push(want === "closed" ? `↗ 已关闭 GitHub #${i.github.number}${i.status === "canceled" ? "（not planned）" : ""}` : `↗ 已重新打开 GitHub #${i.github.number}`);
    }
    // 待审核标签
    const label = this.settings.get().github.reviewLabel || "in-review";
    const wantReview = i.status === "in_review";
    const hasReview = !!i.github.reviewed;
    if (wantReview !== hasReview && this.github.available()) {
      if (wantReview) await this.github.addLabels(p.repo.fullName, i.github.number, [label]);
      else await this.github.removeLabel(p.repo.fullName, i.github.number, label).catch(() => {});
      i.github = { ...i.github, reviewed: wantReview, syncedAt: now() };
      notes.push(wantReview ? `↗ GitHub #${i.github.number} 标记待审核（${label}）` : `↗ GitHub #${i.github.number} 移除待审核标记`);
    }
    if (!notes.length) { i.github.syncedAt = now(); this.save(i); return null; }
    this.save(i);
    return notes.join("；");
  }


  protected reportSyncError(i: Issue, msg: string) {
    if (this.syncWarned.get(i.id) === msg) return;
    this.syncWarned.set(i.id, msg);
    this.addComment(i.id, "system", "system", `⚠ 状态没能同步到远端：${msg}\n修好权限或配置后，点「同步」或再次修改状态即可重试。`);
    this.syncLog(i.projectId, "warn", `${this.key(i)} 同步失败：${msg}`);
  }

  /**
   * 工作项状态变化后同步到远端（GitHub issue 的 open/closed、Linear 的工作流状态与优先级）。
   * 返回成功提示（用于写进工作项动态）；失败时留下可见记录，不中断本地流程。
   * 注意：由远端事件驱动的状态变更（applyRemoteStatus）不要调用它，否则会来回覆盖。
   */
  protected async syncStatusRemote(i: Issue): Promise<string[]> {
    const ok: string[] = [];
    const errs: string[] = [];
    const gh = await this.pushState(i).catch((e) => { errs.push(`GitHub ${(e as Error).message}`); return null; });
    if (gh) ok.push(gh);
    const ln = await this.pushLinearState(i).catch((e) => { errs.push(`Linear ${(e as Error).message}`); return null; });
    if (ln) ok.push(`↗ Linear → ${ln}`);
    if (errs.length) this.reportSyncError(i, errs.join("；"));
    else this.syncWarned.delete(i.id);
    return ok;
  }

  /**
   * 远端（GitHub / Linear）改了状态时更新工作项：不回推、不触发合并；
   * 离开「进行中」会停止当前运行，回到「待办」且已指派时会重新开始执行。
   */
  /**
   * 待审核但不需要人在 Hub 里处理：等的是人工提测，结果以 Linear 为准（Done = 完成，打回 = 退回智能体）。
   * - 本地交付、已合并到本地开发分支的（页面验收由 Hub 自动排队）
   * - 来源是 Linear、并非经 Hub 交付的单（本来就在 Linear 的 In Review 里）
   */
  protected waitsForTesting(i: Issue): boolean {
    const p = this.proj(i.projectId);
    if (!p) return false;
    if (i.pr?.local === "local" && i.pr.state === "merged") return true;
    return !i.pr && ((this.sourceOf(p) === 'linear' && !!i.linear) || !!i.multica);
  }

  /**
   * 按流转规则在 Linear 上换指派人（开始做 / 做完可提测）。只在配置了指派人时动手，
   * 同一阶段同一轮只交接一次，避免把单反复改来改去、反复给人发通知。
   */
  protected async linearHandoff(id: number, stage: "start" | "deliver") {
    const i = this.getIssue(id);
    const p = i && this.proj(i.projectId);
    if (!i?.linear || i.linear.hidden || !p || !this.canPushLinear(p) || !this.linear.available()) return;
    const h = flowOf(p)[stage];
    const mark = `${stage}:${i.cycle}`;
    if (!h.assignee || i.linear.handedOff === mark) return;
    if (i.linear.assignee?.id === h.assignee.id) { i.linear = { ...i.linear, handedOff: mark }; this.save(i); return; }
    try {
      await this.linear.updateIssue(i.linear.id, { assigneeId: h.assignee.id });
      const cur = this.getIssue(id)!;
      cur.linear = { ...cur.linear!, assignee: h.assignee, handedOff: mark };
      this.save(cur);
      this.addComment(cur.id, "system", "system", `↗ Linear ${cur.linear.identifier} 已指派给 ${h.assignee.name}（${stage === "start" ? "开始执行" : "可以提测"}）`);
      this.emit("issue");
    } catch (e) {
      this.addComment(i.id, "system", "system", `⚠ Linear 指派给 ${h.assignee.name} 失败：${(e as Error).message}`);
    }
  }

  /** 已交付但代码没登记的单：重新登记并走一遍交付后的审核 / 合并（兜底修复用） */
  async redeliver(ref: string | number) {
    const i = this.find(ref);
    if (i.status !== "in_review" || !i.lifecycleDone) throw new WorkError("只有已交付、待审核的工作项可以重新登记");
    await this.afterDeliver(i);
    this.emit("issue");
  }

  /** 提测不通过被打回：带上 Linear 上的最新反馈，退回给原智能体在原分支上修，修完照常重新交付 */
  protected async bounceBack(id: number, why: string) {
    const i = this.getIssue(id);
    if (!i?.assignee) return;
    let feedback = "";
    if (i.linear && this.linear.available()) {
      const since = i.linear.syncedAt ? Date.parse(i.linear.syncedAt) - 7 * 86400_000 : 0;
      const cs = await this.linear.recentComments(i.linear.id).catch(() => []);
      // 只要人写的反馈：Hub 自己回写的交付评论不算
      const human = cs.filter((c) => Date.parse(c.createdAt) >= since && !/交付：\*\*|^\*\*\S+ 交付/.test(c.body)).slice(-5);
      feedback = human.map((c) => `[${c.user}] ${c.body.slice(0, 1500)}`).join("\n\n");
    }
    const cur = this.getIssue(id);
    if (!cur || cur.status!=='in_review' || !cur.lifecycleDone) return;
    cur.leadAccepted=null;
    if (cur.pr?.state === "merged") cur.pr.state = "open"; // 修复的新提交会再合一次
    cur.status = "todo";
    cur.lifecycleDone = false;
    cur.resumeFrom = "do";
    cur.linear = cur.linear ? { ...cur.linear, localStatus: "todo" } : cur.linear;
    this.save(cur);
    this.addComment(cur.id, "lead", "lead", `提测未通过（${why}）。${feedback ? `提测反馈：\n${feedback}` : "任务系统未提供文字反馈，请先复查验收标准与截图，必要时在讨论里问清楚。"}\n\n请在原分支上修复，修好后照常提交，会重新测试、合并并做页面验收。`);
    this.emit("issue");
    void this.startRun(this.getIssue(id)!, "提测打回");
  }

  protected applyRemoteStatus(i: Issue, to: string, why: string) {
    const before = i.status;
    if (before === to) { this.save(i); return; }
    i.status = to;
    // 离开待审核（提测打回、关单）：负责人那次验收作废
    if (to !== "in_review") i.leadAccepted = null;
    if (["done", "canceled", "backlog"].includes(to)) i.phase = null;
    this.save(i);
    this.addComment(i.id, "system", "system", `↙ ${why}：状态 ${STATUS_LABEL[before]} → ${STATUS_LABEL[to]}`);
    const ar = this.activeRun(i.id);
    if (ar && before === "in_progress" && to !== "in_progress") this.runtime.cancel(ar.id);
    this.emit("issue");
    // 自动接手的 issue 已经离开自动执行范围（比如 Linear 上改派给了别人）就不再重启，交给 linearAutoPass 取消指派
    if (to === "todo" && !this.linearAutoOut(this.getIssue(i.id)!)) void this.maybeAutoRun(this.getIssue(i.id)!, "远端同步");
    if (to === "done" || to === "canceled") this.recycle(this.getIssue(i.id), "远端已关闭");
    if (to === "done") this.releaseDependents(i.id);
  }

  // ======================= 项目负责人 =======================
  setLead(id: string, patch: Partial<Omit<Lead, "duties">> & { duties?: Partial<Lead["duties"]> }) {
    const p = this.proj(id)!;
    const before = p.lead.mode;
    const beforeMerge = p.lead.mergePolicy;
    const beforeAccept = p.lead.acceptance ?? "human";
    p.lead = { ...p.lead, ...patch, duties: { ...p.lead.duties, ...(patch.duties ?? {}) } };
    if (patch.mode && patch.mode !== before) this.leadLog(p, `工作模式：${{ off: "关闭", on_demand: "按需", autopilot: "持续迭代" }[patch.mode]}`);
    // 合并方式决定改动会不会不经人确认就进开发分支，改动必须留痕
    if (patch.mergePolicy && patch.mergePolicy !== beforeMerge) this.leadLog(p, `合并方式：${patch.mergePolicy === "manual" ? "手动" : "自动"}`);
    if (patch.acceptance && patch.acceptance !== beforeAccept) this.leadLog(p, `最终验收：${patch.acceptance === "lead" ? "负责人验收（人事后抽查）" : "由人验收"}`);
    if (patch.humanWaitMin !== undefined) this.leadLog(p, patch.humanWaitMin > 0 ? `等人超过 ${patch.humanWaitMin} 分钟交给负责人代为决定` : "等人不设期限，只等人处理");
    this.saveProj(p);
    this.emit("project");
    // 改为负责人验收：已经合并、在等人验收的工作项按新规则处理
    if (patch.acceptance === "lead" && beforeAccept !== "lead") for (const i of this.issues().filter((x) => x.projectId === id && this.leadAccepts(x))) void this.leadAccept(i, "设置改为负责人验收").catch(() => {});
  }
  /** 记录负责人动态并保存项目（p 须是调用方刚读取并修改过的最新对象） */
  protected leadLog(p: Project, text: string) {
    p.lead.activity.push({ at: now(), text });
    p.lead.activity.splice(0, Math.max(0, p.lead.activity.length - 50));
    this.saveProj(p);
  }
  leadActivity(id: string) { return (this.proj(id)?.lead.activity ?? []).slice().reverse(); }
  /** 负责人可以代人做最终验收：设置开启、PR 已由 AI 合并（不是人手工合并的分支 / 本地交付）、测试与 CI 没有失败、不在阻塞中 */
  protected leadAccepts(i: Issue): boolean {
    const L = this.leadOf(i);
    return !!L && L.acceptance === "lead" && i.status === "in_review" && i.pr?.state === "merged" && !i.leadAccepted
      && i.pr.checks !== "failing" && i.pr.ci?.state !== "failing"
      // 本地交付：合并后的页面验收通过了才算（没有 CI 可看，页面验收就是合并后的门禁）
      && (!i.pr.local || this.pageQaSkipped(i) || this.lastPageQa(i) === "passed");
  }
  /** 不涉及界面的单：没有合并后的页面验收（验证命令和独立评审已经把过关） */
  protected pageQaSkipped(i: Issue): boolean {
    return i.assignee !== "frontend-dev" && devArea(i) !== "frontend-dev";
  }
  /** 最近一次合并后页面验收的结果 */
  protected lastPageQa(i: Issue): string | null {
    return this.qa?.runsFor(this.hubKey(i)).find((r) => r.trigger === "post-merge" && r.status !== "cancelled")?.status ?? null;
  }
  protected leadAccept(i: Issue, why: string) { return this.op(i.id, "lead-accept", () => this.leadAcceptInner(i, why)); }
  protected async leadAcceptInner(i: Issue, why: string) {
    const cur = this.getIssue(i.id);
    if (!cur || !this.leadAccepts(cur)) return;
    const L = this.leadOf(cur)!;
    const key = this.key(cur);
    // 关联了 Linear 的：Linear 上留在 In Review、指派给测试同学提测（流转规则），Hub 这边记为负责人已验收、不再等人。
    // 测试同学在 Linear 上改 Done 时同步过来关单；改回 In Progress 就是提测打回，照常退回开发
    if (cur.linear || cur.multica) {
      const source=cur.linear?'Linear':'Multica';
      cur.leadAccepted = { by: L.agent, at: now() };
      this.save(cur);
      this.addComment(cur.id, L.agent, "lead", `✅ 负责人验收完成：测试、评审均已通过，代码已合并${cur.pr!.local==='local'?'本地开发分支':` PR #${cur.pr!.number}`}（${why}）。Hub 这边结束；工作项留在待审核，等测试同学提测后在 ${source} 登记结果。`);
      if (cur.linear && !cur.linear.hidden && this.linear.available()) await this.linear.comment(cur.linear.id, `**✅ 已由项目负责人（${L.agent}）自动验收**\n\n测试、评审均已通过，代码已合并${cur.pr!.local ? "到 dev，合并后的页面验收也已通过（截图见上一条测试报告）" : `（PR #${cur.pr!.number}）`}。请提测抽查：通过改为 Done；有问题改回 In Progress 并写明原因，会自动退回开发。`).catch(() => {});
      void this.linearHandoff(cur.id, "deliver");
      const p = this.proj(cur.projectId);
      if (p) this.leadLog(p, `✅ ${key} 已由负责人验收完成，等测试同学在 ${source} 上登记提测结果`);
      this.emit("issue");
      return;
    }
    cur.status = "done";
    this.save(cur);
    await this.syncStatusRemote(cur).catch(() => []);
    this.addComment(cur.id, L.agent, "lead", `✅ 最终验收：测试、CI 与评审均已通过，PR #${cur.pr!.number} 已合并，按设置由负责人验收完成（${why}）。如有问题，在 Hub 里把它改回进行中，或在 GitHub 上重开 issue。`);
    this.recycle(cur, "负责人验收完成");
    const p = this.proj(cur.projectId);
    if (p) this.leadLog(p, `✅ ${key} 已由负责人验收完成（PR #${cur.pr!.number}）`);
    this.notify.push("review", `${key} 已由负责人验收完成`, `${cur.title}：PR #${cur.pr!.number} 已合并。可事后抽查。`, key);
    this.emit("issue");
  }
  /** 待规划扫描的结果（每个项目一份，界面轮询读取） */
  protected backlogScans = new Map<string, BacklogScan>();
  backlogScanResult(projectId: string): BacklogScan | null { return this.backlogScans.get(projectId) ?? null; }
  /** 各项目的扫描进度摘要：随整体状态下发，界面不开弹窗也能看到进度（明细走 backlogScanResult） */
  backlogScanProgress(): BacklogScanBrief[] {
    const tally = (s: BacklogScan, v: BacklogScan["items"][number]["verdict"]) => s.items.filter((i) => i.verdict === v).length;
    return Array.from(this.backlogScans, ([projectId, s]) => ({
      projectId, at: s.at, doneAt: s.doneAt, running: s.running, agent: s.agent, total: s.total,
      judged: s.items.length, moved: s.items.filter((i) => i.moved).length,
      counts: { start: tally(s, "start"), wait: tally(s, "wait"), clarify: tally(s, "clarify"), cancel: tally(s, "cancel") },
      error: s.error, progress: s.progress,
      verdicts: Object.fromEntries(s.items.map((i) => [i.key, i.verdict])),
    }));
  }
  /**
   * 扫描待规划的单：交给项目负责人逐张判断能不能直接开工。
   * start = 需求和验收标准清楚、不依赖没完成的单，可以进待办；wait = 要等别的单（给出编号）；
   * clarify = 需求或验收标准不清楚，写明缺什么；cancel = 重复或已经不需要。只给建议，由人在界面上确认后执行
   */
  protected flowScanning = new Set<string>();
  protected scanAgent(p: Project) {
    const agent = "backlog-scanner";
    if (!this.store.getAgent(agent)) {
      const template = this.store.getAgent(p.lead?.agent || "project-lead") ?? this.store.getAgent("planner");
      if (!template) throw new WorkError("请先配置 backlog-scanner 或项目负责人智能体");
      this.store.upsertAgent(AgentSchema.parse({ name: agent, description: "待规划扫描：判断可开工性与依赖", system: "只分析输入的工作项快照并返回 JSON，不操作仓库、不修改工作项、不委派。", runtime: template.runtime, model: template.model, cliModel: template.cliModel, effort: template.effort }));
    }
    return agent;
  }
  protected abstract priorScanAdvice(i:Issue): Pick<BacklogScan['items'][number],'verdict'|'reason'|'waitFor'>|null;
  protected abstract scanFingerprint(i:Issue):string;
  protected abstract flowEligible(i:Issue,p:Project,active:Set<number>):boolean;
  protected abstract rememberScanAdvice(i:Issue,it:BacklogScan['items'][number]):void;
  scanBacklog(projectId: string): BacklogScan {
    const p = this.proj(projectId);
    if (!p) throw new WorkError("项目不存在");
    if (this.flowScanning.has(projectId)) throw new WorkError('自动扫描正在进行，请稍后再手动全量扫描');
    const agent = this.scanAgent(p);
    const cur = this.backlogScans.get(projectId);
    if (cur?.running) return cur;
    const all = this.issues().filter((x) => x.projectId === projectId);
    const backlog = all.filter((x) => x.status === "backlog").sort((a, b) => (a.priority || 5) - (b.priority || 5));
    const scan: BacklogScan = { at: now(), running: true, agent, total: backlog.length, items: [] };
    this.backlogScans.set(projectId, scan);
    this.emit("project");
    if (!backlog.length) { scan.running = false; return scan; }
    const open = all.filter((x) => !["backlog", "done", "canceled"].includes(x.status)).map((x) => `- ${this.key(x)} [${STATUS_LABEL[x.status]}] ${x.title}`);
    const done = all.filter((x) => x.status === "done").slice(-40).map((x) => `- ${this.key(x)} ${x.title}`);
    const knowledge = this.settings.knowledge(projectId).filter((k) => k.on).map((k) => `- [${k.kind}] ${k.text}`);
    const card = (x: Issue) => {
      const deps = (x.dependsOn ?? []).map((id) => this.getIssue(id)).filter((d): d is Issue => !!d).map((d) => `${this.key(d)}（${STATUS_LABEL[d.status]}）`);
      return `### ${this.key(x)} ${x.title}
优先级 ${PRIORITY_LABEL[x.priority]}${x.assignee ? `　指派 ${x.assignee}` : "　未指派"}${deps.length ? `　依赖 ${deps.join("、")}` : ""}
${(x.description || "（没有描述）").slice(0, 1200)}`;
    };
    // 分批判断（每批 8 张、同时 3 批）：一批回来就落一批结果，界面能看到进度，单批失败也不拖累其他批
    const SIZE = 8, PAR = 3;
    // A full scan includes cached dispositions in its report, not in the model prompt for rejudgment.
    const signatures=new Map<number,string>();
    const inspect=this.reading(()=>backlog.filter(x=>{
      const prior=this.priorScanAdvice(x);
      if(prior) {scan.items.push({key:this.key(x),title:x.title,...prior});return false;}
      signatures.set(x.id,this.scanFingerprint(x));return true;
    }));
    const batches: Issue[][] = [];
    for (let k = 0; k < inspect.length; k += SIZE) batches.push(inspect.slice(k, k + SIZE));
    scan.progress = { batches: batches.length, done: 0, judging: [] };
    this.leadLog(p, `开始扫描待规划 ${backlog.length} 张（分 ${batches.length} 批判断）`);
    const byKey = new Map(backlog.map((x) => [this.key(x).toUpperCase(), x]));
    const context = [
      "判断标准：",
      "- start：要做什么、做到什么算完都写清楚了（有验收标准，或者从描述能直接推出来），不依赖还没完成的单，一个开发会话能做完。",
      "- wait：要等别的单先完成（数据、接口、环境），在 waitFor 里写那些单的编号。",
      "- clarify：需求或验收标准不清楚、要人拍板，reason 写清楚缺什么、要问谁什么。",
      "- cancel：和别的单重复、已经被别的单做掉了、或者已经不需要。reason 写明和哪张单重复 / 被哪张单做掉。",
      "拿不准时选 clarify，不要为了凑数选 start。只读，不要修改任何工作项。",
      knowledge.length ? `## 项目知识\n${knowledge.join("\n")}` : "",
      `## 进行中 / 待办 / 待审核的单（判断重复和依赖用）\n${open.join("\n") || "（无）"}`,
      done.length ? `## 最近完成的单\n${done.join("\n")}` : "",
      `## 其他待规划的单（只用来判断重复和依赖，不用判断）\n${backlog.map((x) => `- ${this.key(x)} ${x.title}`).join("\n")}`,
    ].filter(Boolean).join("\n\n");
    const judge = async (batch: Issue[]) => {
      const keys = batch.map((x) => this.key(x));
      scan.progress!.judging.push(...keys);
      this.emit("project");
      const prompt = [
        localDeliveryRule(p),
        `你是项目「${p.name}」的负责人。下面是 ${batch.length} 张「待规划」的工作项（共 ${backlog.length} 张，分批判断），逐张判断现在能不能交给开发智能体开工。`,
        context,
        `## 这一批要判断的单\n${batch.map(card).join("\n\n")}`,
        `只输出一个 JSON 数组，这一批每张单一项（${keys.join("、")}），不要别的文字：[{"key":"${keys[0]}","verdict":"start|wait|clarify|cancel","reason":"一两句话","waitFor":["OPS-2"]}]`,
      ].join("\n\n");
      const seen = new Set<number>();
      try {
        const r = await this.runtime.callAgent(agent, prompt, { timeoutMs: 15 * 60_000, priority: 2, boardScope: {projectId, column:'backlog', activity:'手动扫描待规划', issueIds:batch.map(i=>i.id)} });
        if (r.timedOut) this.runtime.cancel(r.taskId);
        if (r.status !== "completed") throw new WorkError(`没有完成：${r.error || r.status}`);
        const m = (r.result ?? "").match(/\[[\s\S]*\]/);
        let out: { key?: string; verdict?: string; reason?: string; waitFor?: string[] }[] = [];
        try { out = m ? JSON.parse(m[0]) : []; } catch { out = []; }
        if (!Array.isArray(out) || !out.length) throw new WorkError("没有返回有效清单");
        for (const o of out) {
          const x = byKey.get(String(o.key ?? "").toUpperCase());
          const verdict = (["start", "wait", "clarify", "cancel"] as const).find((v) => v === o.verdict);
          if (!x || !batch.includes(x) || !verdict || seen.has(x.id) || !o.reason?.trim()) continue;
          seen.add(x.id);
          await settle({ key: this.key(x), title: x.title, verdict, reason: o.reason.trim().slice(0, 400), waitFor: Array.isArray(o.waitFor) ? o.waitFor.map(String).slice(0, 6) : [] }, x);
        }
      } catch (e) { scan.error = `${scan.error ? `${scan.error}；` : ""}${keys[0]} 等 ${keys.length} 张：${(e as Error).message}`; }
      for (const x of batch) if (!seen.has(x.id)) scan.items.push({ key: this.key(x), title: x.title, verdict: "clarify", reason: "本轮没有有效判断，保留待规划", waitFor: [] });
      scan.progress!.judging = scan.progress!.judging.filter((k) => !keys.includes(k));
      scan.progress!.done++;
      this.emit("project");
    };
    // 一张单的结论落地：再核对一次依赖和更新时间，能开工的移到待办，留一条评论
    const settle = async (it: BacklogScan["items"][number], snapshot: Issue) => {
      scan.items.push(it);
      const x = this.getIssue(snapshot.id);
      if (!x || x.status !== "backlog") return;
      if (x.humanBlock || x.updatedAt !== snapshot.updatedAt || signatures.get(x.id)!==this.scanFingerprint(x)) { it.verdict='clarify';it.reason=x.humanBlock?.reason || '扫描期间输入已改变，保留待规划';return; }
      const prior=this.priorScanAdvice(x);
      if(prior) {Object.assign(it,prior);return;}
      const deps=this.depsPending(x).map(d=>this.key(d));
      if(deps.length || (it.verdict==='start' && it.waitFor.length)) {it.verdict='wait';it.waitFor=[...new Set([...deps,...it.waitFor])];it.reason=`依赖未满足：${it.waitFor.join('、')}`;}
      if(it.verdict==='start') {
        const project=this.proj(projectId),role=x.assignee || pickDevRole(this.store,x,'developer');
        if(!project || !role || !this.store.getAgent(role) || !this.flowEligible(x,project,this.store.activeIssueIds())) {it.verdict='clarify';it.reason='来源、依赖、角色或工作目录不满足本地推进条件';}
        else {
          // This is intake, not execution: never use update(), which can sync or immediately launch a writer.
          x.status='todo';x.assignee=role;if(x.multica)x.multica.scanLocalStatus='todo';
          this.save(x);this.emit('issue');it.moved=true;
        }
      } else this.rememberScanAdvice(x,it);
      const note = `待规划扫描 · ${{ start: it.moved ? "已进待办" : "推进失败", wait: "等依赖", clarify: "需澄清", cancel: "建议取消，未改状态" }[it.verdict]}：${it.reason}`;
      if (this.comments(x.id).findLast(c => c.author === agent && c.body.startsWith("待规划扫描 ·"))?.body !== note) this.addComment(x.id, agent, "agent", note);
    };
    void (async () => {
      const queue = [...batches];
      await Promise.all(Array.from({ length: Math.min(PAR, queue.length) }, async () => { while (queue.length) await judge(queue.shift()!); }));
    })().catch((e) => { scan.error = (e as Error).message; }).finally(() => {
      scan.running = false;
      scan.doneAt = now();
      const p2 = this.proj(projectId);
      if (p2 && scan.items.length) this.leadLog(p2, `扫描待规划 ${backlog.length} 张：可以开工 ${scan.items.filter((x) => x.verdict === "start").length}（已移到待办 ${scan.items.filter((x) => x.moved).length}）、等依赖 ${scan.items.filter((x) => x.verdict === "wait").length}、要澄清 ${scan.items.filter((x) => x.verdict === "clarify").length}、建议取消 ${scan.items.filter((x) => x.verdict === "cancel").length}`);
      this.emit("project");
    });
    return scan;
  }
  learn(i: Issue, what: string, detail: string) {
    const L = this.leadOf(i);
    if (!detail.trim()) return;
    const key = this.key(i);
    // 没有负责人可以归纳：评审未通过的原因照旧原样记下（总比什么都不记好），其余不记
    if (!L || !this.store.getAgent(L.agent)) {
      if (what === "评审未通过") this.settings.addKnowledge(i.projectId, "教训", `${key}：${detail}（评审未通过的原因，后续同类工作需避免）`, "自动沉淀");
      return;
    }
    // 不立刻起一条运行：经验归纳每小时整点批处理一次（同批一条运行、一次调用），
    // 否则每张单一条协作运行，会跟开发抢同一条底座队列。
    this.loadLearning();
    const qk = `${i.projectId}|${L.agent}`;
    const q = this.learningQueue.get(qk) ?? [];
    if (!q.some((e) => e.issueId === i.id && e.what === what && e.detail === detail.slice(0, 6000))) {
      q.push({ projectId: i.projectId, issueId: i.id, key, title: i.title, what, detail: detail.slice(0, 6000), agent: L.agent, at: now() });
      this.learningQueue.set(qk, q);
      this.saveLearning();
    }
    this.scheduleLearning();
  }
  /** 整点跑：一次批处理消化排队的经验，期间新进队的留到下一个整点 */
  scheduleLearning() {
    if (this.learnTimer) return;
    const delay = 3_600_000 - (Date.now() % 3_600_000);
    this.learnTimer = setTimeout(() => { this.learnTimer = null; void this.flushLearning(); }, delay);
    this.learnTimer.unref?.();
  }
  /** 立刻把排队的经验交负责人归纳（整点自动调用；测试、手动触发也用它） */
  async flushLearning() {
    this.loadLearning();
    const jobs: Promise<unknown>[] = [];
    for (const [qk, events] of [...this.learningQueue]) {
      this.learningQueue.delete(qk);
      const batch = events.slice(0, LEARN_BATCH);
      if (events.length > LEARN_BATCH) this.learningQueue.set(qk, events.slice(LEARN_BATCH));
      const job = this.learnBatch(batch).catch(() => {});
      jobs.push(job);
      this.learning.add(job);
      void job.finally(() => this.learning.delete(job));
    }
    this.saveLearning();
    await Promise.all(jobs);
    if (this.learningQueue.size) this.scheduleLearning();
  }
  private loadLearning() {
    if (this.learningLoaded) return;
    this.learningLoaded = true;
    // 重启不丢：整点前攒下的经历落在 meta 文档里，下一次 flush 接着归纳
    for (const e of this.store.docGet<{ items?: LearnEvent[] }>("meta", "learnQueue")?.items ?? []) {
      const qk = `${e.projectId}|${e.agent}`;
      const q = this.learningQueue.get(qk) ?? [];
      q.push(e);
      this.learningQueue.set(qk, q);
    }
  }
  private saveLearning() {
    const items = [...this.learningQueue.values()].flat();
    if (items.length) this.store.docPut("meta", "learnQueue", { id: "learnQueue", items, at: now() });
    else this.store.docDelete("meta", "learnQueue");
  }
  /** 一批经历一次调用：负责人逐条判断 merge / new / skip，结果按编号回填 */
  private async learnBatch(events: LearnEvent[]) {
    if (!events.length) return;
    const first = events[0];
    const known = this.settings.knowledge(first.projectId).filter((k) => k.kind === "教训" || k.kind === "约定");
    const evText = events.map((e, n) => `${n + 1}. [${e.what}] ${e.key}「${e.title}」\n   ${e.detail.replace(/\s+/g, " ").slice(0, 1500)}`).join("\n");
    const prompt = [
      `你是项目负责人，负责沉淀团队经验。下面是${events.length > 1 ? `刚发生的 ${events.length} 次经历（同一批，一起判断）` : "刚发生的一次经历"}：`,
      evText,
      known.length ? `## 已有经验（编号：内容）\n${known.map((k) => `${k.id}：${k.text}`).join("\n")}` : "## 已有经验\n（无）",
      [
        "逐条判断这次经历能不能归纳成对之后其他工作项也有用的做法：",
        "- 和已有某条经验是同一类问题：merge，id 给那条的编号；如果这次让它可以说得更准确，在 text 里给出改写后的完整表述，否则 text 留空。",
        "- 是新的、可推广的问题：new，text 写一条经验：一两句话，说清在什么情况下要怎么做（例：并行开发时新增数据库迁移，交付前先 fetch 主干，编号接在主干最新迁移之后，确认 alembic heads 只有一个）。不写这张单的具体字段、文件名。",
        "- 只和这张单的具体需求有关、或是偶发的环境问题：skip。",
        events.length > 1 ? "- 同一批里同类问题只输出一次 new，其余 skip，别把同一类问题记两遍。" : null,
        '只输出一个 JSON 数组，按经历编号逐条给出：[{"i":1,"action":"merge"|"new"|"skip","id":编号或null,"text":"…"}]',
      ].filter(Boolean).join("\n"),
    ].join("\n\n");
    const r = await this.runtime.callAgent(first.agent, prompt, { timeoutMs: Math.min(15, 5 + events.length) * 60_000, priority: 2, collaboration: { issueId: first.issueId, activity: "经验归纳" } });
    // callAgent 会收起没启动的协作；已经在跑的接着等它的结论，别把答案丢掉
    const done = r.timedOut ? await this.runtime.waitFor(r.taskId) : r;
    if (done.status !== "completed") return;
    const text = done.result ?? "";
    let items: { i?: number; action?: string; id?: number | null; text?: string }[] = [];
    const arr = text.match(/\[[\s\S]*\]/), obj = text.match(/\{[\s\S]*\}/);
    try { items = arr ? JSON.parse(arr[0]) : obj ? [JSON.parse(obj[0])] : []; } catch { items = []; }
    const p = this.proj(first.projectId);
    for (const [n, out] of items.entries()) {
      const ev = typeof out?.i === "number" ? events[Number(out.i) - 1] : events[n];
      if (!ev) continue;
      if (out?.action === "merge" && out.id != null && known.some((k) => k.id === Number(out.id))) {
        // 只累加次数，不进负责人动态：一张单一条，会把首页的动态刷满（次数在项目知识里看得到）
        this.settings.reinforceKnowledge(Number(out.id), ev.key, out.text);
      } else if (out?.action === "new" && out.text?.trim()) {
        const v = this.settings.addLearned(ev.projectId, "教训", out.text, ev.key);
        if (v && p) this.leadLog(p, `从 ${ev.key} 沉淀了一条经验：${v.text.slice(0, 80)}`);
      }
    }
    this.emit("project");
  }
  /**
   * 智能体取消工作项：只用于收拾重复或已不需要的单。只能取消自己建的单（负责人可以取消本项目任何一张），
   * 且必须还没开工（待规划 / 待办、没有在跑、没有 PR），并写明原因。
   */
  protected checkAgentCancel(i: Issue, actor: string, reason?: string) {
    const lead = this.leadOf(i)?.agent;
    if (i.createdBy !== actor && lead !== actor) throw new WorkError(`只能取消自己建的工作项（${this.key(i)} 由 ${i.createdBy ?? "人"} 创建）；需要取消请留言说明，交给负责人或人处理`);
    if (!["backlog", "todo"].includes(i.status) || this.activeRun(i.id) || i.pr) throw new WorkError(`${this.key(i)} 已经开工，不能由智能体取消；请留言说明，交给人处理`);
    if (!reason?.trim()) throw new WorkError("取消工作项需要写明原因（reason），比如「与 S2T-52 重复」");
  }

  /** 同项目其他未完成的工作项（给验收用来划清范围）：依赖本单的排前面，最多 15 条 */
  protected openSiblings(i: Issue): string[] {
    const list = this.issues().filter((x) => x.projectId === i.projectId && x.id !== i.id && !["done", "canceled"].includes(x.status));
    const dep = (x: Issue) => (x.dependsOn ?? []).includes(i.id);
    return list.sort((a, b) => Number(dep(b)) - Number(dep(a))).slice(0, 15).map((x) => `${this.key(x)} ${x.title}${dep(x) ? "（依赖本单）" : ""}`);
  }

  protected leadOf(i: Issue): Lead | null { const l = this.proj(i.projectId)?.lead; return l && l.mode !== "off" ? l : null; }

  async leadTick() {
    const day = new Date().toDateString();
    for (const p of this.projectsRaw()) {
      const L = p.lead;
      if (L.mode === "off") continue;
      if (L.runsDay !== day) { L.runsDay = day; L.runsToday = 0; this.saveProj(p); }
      if (L.runsToday >= L.dailyRuns) continue;
      const its = this.issues().filter((i) => i.projectId === p.id);
      const bug = L.duties.bugs && its.filter((i) => i.labels.includes("bug") && !i.assignee && ["backlog", "todo"].includes(i.status) && this.linearAutoAllows(i) && !this.outsideLocalWork(i,p)).sort(byPriority)[0];
      if (bug) {
        bug.assignee = pickDevRole(this.store, bug, L.agent);
        this.addComment(bug.id, L.agent, "lead", `分诊：判定为 bug，指派给 ${bug.assignee} 修复。`);
        bug.status = "todo";
        this.save(bug);
        await this.syncStatusRemote(bug).catch(() => []);
        this.leadLog(p, `分诊 ${this.key(bug)}「${bug.title}」：bug，指派给 ${bug.assignee} 修复`);
        p.lead.runsToday++;
        this.saveProj(p);
        await this.startRun(bug, L.agent);
        this.emit("lead");
        continue;
      }
      if (L.mode !== "autopilot" || its.filter((i) => i.status === "in_progress").length >= 2) continue;
      if (this.simulate) {
        const pool = [["优化首屏加载", "首屏 LCP 偏高，压缩图片并延迟加载非关键资源。\n\n验收标准：\n- LCP 低于 2.5s\n- 页面功能不受影响"], ["补充关键流程的端到端测试", "为核心流程补充浏览器验收用例。\n\n验收标准：\n- 覆盖登录、创建、删除三条主流程\n- CI 中可重复运行"]]
          .filter(([t]) => !its.some((i) => i.title === t));
        if (!pool.length || Math.random() > 0.35) continue;
        const [title, description] = pool[0];
        const i = this.newIssue(p, { title, description, labels: ["负责人提议"], priority: 3, assignee: pickDevRole(this.store, { title, description }, L.agent), createdBy: L.agent, status: "todo" });
        this.addComment(i.id, L.agent, "lead", `持续迭代：发现改进点，创建本工作项。\n${description}`);
        this.leadLog(p, `持续迭代：提出并开始 ${this.key(i)}「${title}」`);
        await this.startRun(i, L.agent);
      } else {
        // 真实模式：让负责人智能体巡检项目，必要时用 create_issue 提出改进项
        if (!this.store.getAgent(L.agent)) continue;
        const open = its.filter((i) => !["done", "canceled"].includes(i.status)).map((i) => `- ${this.key(i)} [${STATUS_LABEL[i.status]}] ${i.title}`).join("\n");
        // 巡检要花一次完整的模型调用（负责人通常用最贵的模型）：上次巡检还没结束、距上次不到 30 分钟、
        // 或者工作项状态和上次巡检时完全一样（例如夜里都在等额度），就跳过
        const sig = createHash("sha1").update(open).digest("hex").slice(0, 16);
        const prev = L.patrol;
        const prevTask = prev?.taskId ? this.store.getTask(prev.taskId) : null;
        if (prevTask && !TERMINAL.has(prevTask.status)) continue;
        if (prev && (Date.now() - Date.parse(prev.at) < this.patrolGapMs || prev.sig === sig)) continue;
        const patrolTask = this.runtime.submit(L.agent, `你是项目「${p.name}」的负责人，正在做例行巡检。\n${localDeliveryRule(p)}\n\n未完成的工作项：\n${open || "（无）"}\n\n如果发现明确、有价值且不与现有工作项重复的改进点，用 create_issue 提出至多 1 个（写清验收标准，指派给合适的智能体并设为 todo）；没有就直接回复「无需新增」。另外，未完成列表里如果有明确与其他工作项重复、或已经不再需要的待规划 / 待办单，用 update_issue 设为 canceled 并在 reason 里写明原因（比如「与 S2T-52 重复」）。`, { source: "issue" });
        p.lead.patrol = { at: now(), sig, taskId: patrolTask.id };
        this.leadLog(p, "持续迭代：开始例行巡检");
      }
      p.lead.runsToday++;
      this.saveProj(p);
      this.emit("lead");
    }
  }

}
