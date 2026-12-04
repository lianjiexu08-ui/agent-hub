/**
 * Linear 同步：绑定团队、导入与推送、状态流转、自动执行范围
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */
import { byPriority } from "../priority.ts";
import { WorkProjects } from "./projects.ts";
import { pickDevRole } from "../roles.ts";
import { pickState, type LinearIssue, type LinearState } from "../linear.ts";
import { type Issue, type LinearAutoRun, ME, PRIORITY_LABEL, type Project, STATUS_LABEL, defaultLinear, flowOf, normalizeAutoRun, now, remoteStatusOf, sinceFor, WorkError } from "./core.ts";

import { linearAutoAllowsCard, linearWhoMatches } from '../../public/assets/board-policy.js';

export abstract class WorkLinear extends WorkProjects {
  // ======================= Linear 同步 =======================
  protected canPushLinear(p?: Project): boolean { return !!p?.linear && (p.linear.mode === "two_way" || p.linear.mode === "push"); }
  protected canImportLinear(p?: Project): boolean { return !!p?.linear && this.fromLinear(p) && (p.linear.mode === "two_way" || p.linear.mode === "import"); }

  protected async linearStatesFor(teamId: string): Promise<LinearState[]> {
    const hit = this.linearStates.get(teamId);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.states;
    const states = await this.linear.states(teamId);
    this.linearStates.set(teamId, { at: Date.now(), states });
    return states;
  }

  async connectLinear(id: string, teamId: string) {
    const p = this.proj(id);
    if (!p) throw new WorkError("项目不存在", 404);
    const team = this.settings.get().linear.teams?.find((t) => t.id === teamId);
    if (!team) throw new WorkError("Linear 团队不存在，请先在设置里刷新团队列表");
    if (this.projectsRaw().some((x) => x.id !== id && x.linear?.teamId === teamId))
      throw new WorkError(`${team.name} 已绑定其他项目（一个 Linear 团队只能绑定一个项目）`);
    p.linear = defaultLinear(team);
    // 同上：绑定团队就是选定 Linear 作为 issue 来源
    if (!p.sync.source || p.sync.source === "manual") p.sync.source = "linear";
    this.linearStates.delete(teamId);
    this.saveProj(p, { source: p.sync.source === "linear" ? "initial-binding" : undefined });
    this.syncLog(id, "ok", `已绑定 Linear 团队 ${team.name}（${team.key}）`);
    this.emit("project");
  }

  // ---------- 自动执行范围 ----------
  protected linearAuto(p?: Project): LinearAutoRun { return normalizeAutoRun(p?.linear?.autoRun); }
  /** 这个 issue 的 Linear 指派人是否在自动执行范围内 */
  protected linearWhoOk(A: LinearAutoRun, i: Issue): boolean {
    return linearWhoMatches(A,i);
  }
  /** 项目是否启用了自动执行范围（来源含 Linear、同步未关闭、范围不是 off） */
  protected linearAutoOn(p?: Project): p is Project { return !!p?.linear && this.fromLinear(p) && p.linear.mode !== "off" && this.linearAuto(p).scope !== "off"; }
  /** 是否允许智能体不经人指派就接手这个工作项。非 Linear 工作项、或项目没启用范围时不限制 */
  protected linearAutoAllows(i: Issue): boolean {
    return linearAutoAllowsCard(this.proj(i.projectId),i);
  }
  /** Existing in-progress, assigned writer only. Intake states gate new claims, not
   * the same operator-approved execution round; the current assignee scope still applies. */
  protected linearAllowsContinuation(i:Issue) {
    const p=this.proj(i.projectId);
    return this.linearAutoAllows(i) || (i.status==='in_progress' && !!i.assignee && this.linearAutoOn(p) && this.linearWhoOk(this.linearAuto(p),i));
  }
  /** 曾被自动接手、现在已不在范围内 */
  protected linearAutoOut(i: Issue): boolean { return !!i.linear?.auto?.claimed && !this.linearAutoAllows(i); }

  /**
   * 按自动执行范围过一遍项目里的 Linear 工作项，返回本次开始执行的数量。
   * - 进入范围（指派人命中 + 状态命中）且还没有智能体：按内容选研发角色，指派并开始执行。每次进入范围只触发一次，
   *   所以你在 Hub 里手动取消指派后不会被反复接回去；在 Linear 上拖出再拖回范围才会重新触发。
   * - 离开范围：还没开跑的取消自动指派；正在跑的不打断，只留一条提示。
   */
  async linearAutoPass(id: string): Promise<number> {
    const p = this.proj(id);
    if (!this.linearAutoOn(p)) return 0;
    if (this.autoPassing.has(id)) { this.autoPassAgain.add(id); return 0; }
    this.autoPassing.add(id);
    let started = 0;
    try {
      const A = this.linearAuto(p);
      const ids = this.issues().filter((x) => x.projectId === id && x.linear?.state === "open").sort(byPriority).map((x) => x.id);
      for (const iid of ids) {
        const i = this.getIssue(iid);
        if (!i?.linear || ["done", "canceled"].includes(i.status)) continue;
        const st = i.linear.auto ?? {};
        const whoOk = this.linearWhoOk(A, i);
        const unstarted = ["backlog", "todo"].includes(i.status);
        const out = !whoOk || (unstarted && !A.states.includes(i.status));
        const who = i.linear.assignee?.name ?? "未指派";
        if (out) {
          if (!st.claimed && !st.fired) continue;
          const running = !!this.activeRun(i.id);
          const why = whoOk ? `状态「${STATUS_LABEL[i.status]}」不在自动执行范围内` : `Linear 指派人（${who}）不在自动执行范围内`;
          if (st.claimed && running && !st.warned) {
            this.addComment(i.id, "system", "system", `⚠ ${why}。当前运行不会被打断，如需停止请手动停止。`);
            st.warned = true;
          } else if (st.claimed && !running && unstarted && i.assignee) {
            this.addComment(i.id, "system", "system", `↩ ${why}，已取消自动指派（${i.assignee}）。`);
            i.assignee = null;
            st.claimed = false;
          }
          st.fired = false;
          i.linear.auto = st;
          this.save(i);
          continue;
        }
        if (!A.states.includes(i.status) || i.assignee || st.fired || this.activeRun(i.id) || this.outsideLocalWork(i,p)) continue;
        const agent = pickDevRole(this.store, i, null);
        if (!agent) continue;
        i.assignee = agent;
        i.linear.auto = { claimed: true, fired: true, warned: false };
        this.save(i);
        this.addComment(i.id, "system", "system", `⚡ Linear 自动执行：${A.scope === "all" ? "团队 issue" : `${who} 的 issue`}处于「${STATUS_LABEL[i.status]}」，指派给 ${agent} 并开始执行。`);
        await this.startRun(i, "Linear 自动执行");
        started++;
      }
    } finally { this.autoPassing.delete(id); }
    if (started) this.emit("issue");
    if (this.autoPassAgain.delete(id)) started += await this.linearAutoPass(id);
    return started;
  }

  /** 可选的 Linear 成员：团队成员 + 已导入 issue 上出现过的指派人（API 不可用时只返回后者） */
  /** 项目所在 Linear 团队的工作流状态（流转规则里选「改成哪个状态」用） */
  async linearTeamStates(id: string): Promise<{ id: string; name: string; type: string }[]> {
    const p = this.proj(id);
    if (!p?.linear) return [];
    return (await this.linearStatesFor(p.linear.teamId)).slice().sort((a, b) => a.position - b.position).map((x) => ({ id: x.id, name: x.name, type: x.type }));
  }
  /** 当前连接 Linear 用的账号，用于「只导入指派给我的」 */
  async linearMe(): Promise<{ id: string; name: string; email: string } | null> {
    return this.linear.available() ? this.linear.viewer().catch(() => null) : null;
  }
  async linearMembers(id: string): Promise<{ id: string; name: string }[]> {
    const p = this.proj(id);
    if (!p?.linear) return [];
    const seen = new Map<string, string>();
    for (const m of await this.linear.members(p.linear.teamId).catch(() => [])) seen.set(m.id, m.name);
    for (const i of this.issues()) if (i.projectId === id && i.linear?.assignee && !seen.has(i.linear.assignee.id)) seen.set(i.linear.assignee.id, i.linear.assignee.name);
    for (const a of this.linearAuto(p).assignees) if (!seen.has(a.id)) seen.set(a.id, a.name);
    return [...seen].map(([mid, name]) => ({ id: mid, name })).sort((a, b) => a.name.localeCompare(b.name));
  }

  disconnectLinear(id: string) {
    const p = this.proj(id);
    if (!p) throw new WorkError("项目不存在", 404);
    const name = p.linear?.teamName;
    p.linear = null;
    this.saveProj(p);
    this.syncLog(id, "warn", `已解绑 Linear 团队 ${name ?? ""}；已关联的工作项保留 Linear 编号但不再同步`);
    this.emit("project");
  }

  /** 同步：从 Linear 导入 open issue、把已关联工作项的状态/优先级写回、对齐关闭状态 */
  async syncLinear(id: string, opts: { incremental?: boolean } = {}): Promise<string> {
    const p = this.proj(id);
    if (!p) throw new WorkError("项目不存在", 404);
    const cfg = p.linear;
    if (!cfg) throw new WorkError("项目尚未绑定 Linear 团队");
    if (cfg.mode === "off") throw new WorkError("Linear 同步已关闭，请先在项目设置里开启");
    // 来源不是 Linear 时不导入，但只要开了推送，已关联的工作项照样写回
    if (!this.canImportLinear(p) && !this.canPushLinear(p)) throw new WorkError(`工作项来源是「${this.sourceLabel(p)}」，且未开启推送到 Linear，没有可同步的内容`);
    let imported = 0, skipped = 0, pushed = 0, pulled = 0;
    // 创建时没推成的（网络不通等）：先补推，免得一次失败就永远不在 Linear 上
    if (this.canPushLinear(p)) for (const i of this.issues().filter((x) => x.projectId === id && x.linearPending && !x.linear)) {
      const ln = await this.pushLinearNew(i).catch(() => null);
      if (!ln) continue;
      const cur = this.getIssue(i.id)!;
      cur.linearPending = undefined;
      this.save(cur);
      this.addComment(i.id, "system", "system", `↗ 补建了 Linear ${ln}（创建时没推成）`);
      pushed++;
    }
    // Include hidden mirrors so a restored or reassigned issue keeps its local history.
    const mine = this.snapshot().issues.filter((i) => i.projectId === id);
    const matchesScope = (r: LinearIssue) => cfg.importScope === "assignee"
      ? (cfg.importAssignees ?? []).some((a) => a.id === r.assignee?.id)
      : cfg.importScope !== "label" || r.labels.includes(cfg.importLabel);
    const touched = new Set<number>();
    if (this.canImportLinear(p)) {
      const incremental = !!opts.incremental && !!cfg.lastSyncAt;
      const remote = await this.linear.issues(cfg.teamId, incremental ? { updatedAfter: sinceFor(cfg.lastSyncAt) } : {});
      // 已关联的：远端状态或优先级相对上次同步有变化时，以远端为准拉回
      for (const r of remote) {
        const i = mine.find((x) => x.linear?.id === r.id);
        if (!i?.linear) continue;
        // 直接比较「远端状态映射后」与本地状态：只看 stateId 会漏掉
        // stateId 已对齐、但本地 status 落后的历史数据（导入时被写成待规划的那批）
        const remoteStatus = remoteStatusOf(r.state);
        const stateChanged = !!remoteStatus && remoteStatus !== i.status;
        const prioChanged = (r.priority ?? 0) !== (i.linear.priority ?? i.priority);
        // 创建人/指派人只做镜像：以远端为准刷新，缺席（null）就记为 null，
        // 绝不反过来写 Linear——Hub 的 assignee 是智能体，写过去就是把别人的单改成陌生人
        const remoteCreator = r.creator ? { id: r.creator.id, name: r.creator.name } : null;
        const remoteAssignee = r.assignee ? { id: r.assignee.id, name: r.assignee.name } : null;
        const sameWho = (a: { id: string; name: string } | null | undefined, b: { id: string; name: string } | null) =>
          (a?.id ?? null) === (b?.id ?? null) && (a?.name ?? null) === (b?.name ?? null);
        const whoChanged = !sameWho(i.linear.creator, remoteCreator) || !sameWho(i.linear.assignee, remoteAssignee);
        // 「不在导入范围」只对从 Linear 导入的单成立：Hub 自己建、推到 Linear 的单（负责人分诊、拆单）在 Linear 上没有指派人，
        // 按「只导入指派给我的」判会被误藏（12-02 OPS-529 进行中被藏、运行被拒）
        const imported = i.createdBy === "Linear 导入";
        const hidden = r.trashed ? "deleted" : r.archivedAt ? "archived" : imported && !i.linear.manual && !matchesScope(r) ? "out_of_scope" : undefined;
        const visibilityChanged = i.linear.hidden !== hidden;
        if (!stateChanged && !prioChanged && !whoChanged && !visibilityChanged) continue;
        const notes: string[] = [];
        if (prioChanged && r.priority !== i.priority) { notes.push(`优先级 ${PRIORITY_LABEL[i.priority]} → ${PRIORITY_LABEL[r.priority ?? 0]}`); i.priority = r.priority ?? 0; }
        const closed = r.state?.type === "completed" || r.state?.type === "canceled";
        i.linear = { ...i.linear, hidden, stateId: r.state?.id, priority: r.priority ?? 0, state: closed ? "closed" : "open", localStatus: i.status, syncedAt: now(), creator: remoteCreator, assignee: remoteAssignee };
        if (hidden) {
          if (visibilityChanged || whoChanged || prioChanged) { this.save(i); pulled++; }
          touched.add(i.id);
          continue;
        }
        let to = stateChanged ? remoteStatus : null;
        // 提测打回：Hub 交付过（有智能体、走完了生命周期）的单在待审核，Linear 上被改回 Todo / In Progress
        // → 按提测反馈退回给原智能体修，而不是只改个状态
        if (to && ["todo", "in_progress"].includes(to) && i.status === "in_review" && i.assignee && i.lifecycleDone) {
          this.save(i);
          void this.bounceBack(i.id, `Linear ${r.identifier} 被改回「${r.state.name}」`);
          touched.add(i.id);
          pulled++;
          continue;
        }
        // 远端回到未开始，但本地正在执行 / 待审核：保留本地进度，不打断
        if (to && ["backlog", "todo"].includes(to) && ["in_progress", "in_review"].includes(i.status)) to = null;
        if (to && to !== i.status) this.applyRemoteStatus(i, to, `Linear ${r.identifier} 变为「${r.state.name}」${notes.length ? `，${notes.join("，")}` : ""}`);
        else {
          this.save(i);
          if (notes.length) this.addComment(i.id, "system", "system", `↙ Linear ${r.identifier}：${notes.join("，")}`);
        }
        touched.add(i.id);
        pulled++;
      }
      for (const r of remote) {
        if (r.trashed || r.archivedAt || r.state?.type === "completed" || r.state?.type === "canceled") continue;
        if (mine.some((i) => i.linear?.id === r.id)) continue;
        if (!matchesScope(r)) { skipped++; continue; }
        this.importLinearIssue(p, r, { manual: false });
        imported++;
      }
    }
    if (this.canPushLinear(p)) {
      for (const i of mine) {
        if (touched.has(i.id)) continue; // 本次刚从远端拉回，不回推
        const cur = this.getIssue(i.id);
        if (cur && await this.pushLinearState(cur).catch(() => null)) pushed++;
      }
    }
    const fresh = this.proj(id)!;
    if (fresh.linear) {
      fresh.linear.lastSyncAt = now();
      if (!opts.incremental) fresh.linear.pendingRemote = skipped;
      this.saveProj(fresh);
    }
    const auto = await this.linearAutoPass(id).catch(() => 0);
    const text = `Linear 同步完成：导入 ${imported} 个${skipped ? `（${skipped} 个不在导入范围内，已跳过）` : ""}、拉回远端变更 ${pulled} 个、写回 ${pushed} 个${auto ? `、自动开始执行 ${auto} 个` : ""}`;
    this.syncLog(id, "ok", text);
    this.emit("sync");
    return text;
  }

  /** 把一条远端 issue 建成本地工作项（同步与手动拉取共用）。parent 用于手动拉子单时挂到父单下面 */
  protected importLinearIssue(p: Project, r: LinearIssue, opts: { manual?: boolean; parentId?: number | null } = {}): Issue {
    // 已导入过（可能被范围藏了）：恢复出来，不重复建单
    const exist = this.snapshot().issues.find((x) => x.linear?.id === r.id);
    if (exist) {
      const cur = this.getIssue(exist.id)!;
      cur.linear = { ...cur.linear!, hidden: undefined, manual: opts.manual ?? cur.linear?.manual ?? false, syncedAt: now() };
      if (opts.parentId != null) cur.parentId = opts.parentId;
      this.save(cur);
      return cur;
    }
    // 导入时必须按远端状态映射本地状态：否则本地默认「待规划」，
    // 紧接着的回推会把 Linear 上原本 Todo / In Progress 的 issue 覆盖成 Backlog。
    const mapped = remoteStatusOf(r.state) ?? "backlog";
    const i = this.newIssue(p, { title: r.title || "(无标题)", description: r.description ?? "", labels: r.labels, priority: r.priority ?? 0, status: mapped, createdBy: "Linear 导入", parentId: opts.parentId ?? null });
    i.linear = {
      id: r.id, identifier: r.identifier, url: r.url, state: "open", stateId: r.state?.id,
      priority: r.priority ?? 0, localStatus: mapped, syncedAt: now(),
      ...(opts.manual ? { manual: true } : {}),
      // 只读镜像：记下 Linear 上的真名，供展示。不写进 i.assignee（那是智能体名），也不回推
      creator: r.creator ? { id: r.creator.id, name: r.creator.name } : null,
      assignee: r.assignee ? { id: r.assignee.id, name: r.assignee.name } : null,
    };
    this.save(i);
    this.addComment(i.id, "system", "system", `从 Linear ${r.identifier} 导入${opts.manual ? "（手动拉取，不受导入范围限制）" : ""}`);
    return i;
  }

  /**
   * 手动把指定编号的 Linear issue 拉进看板（可带子单）。
   * 导入范围是按「指派给谁 / 标签」批量的，团队里偶发的特殊情况没法用范围表达；
   * 手动拉进来的打上 manual 标记，后续同步不会再把它们按范围藏起来。
   */
  async pullLinear(projectId: string, identifiers: string[], opts: { children?: boolean } = {}): Promise<string> {
    const p = this.proj(projectId);
    if (!p) throw new WorkError("项目不存在", 404);
    const cfg = p.linear;
    if (!cfg) throw new WorkError("项目尚未绑定 Linear 团队");
    if (!Array.isArray(identifiers) || !identifiers.length) throw new WorkError("请给出要拉取的 Linear 编号，如 OPS-401");
    const done: string[] = [], missing: string[] = [];
    for (const raw of identifiers) {
      // 走代理访问 Linear 偶发 ECONNRESET：重试两次再判「没找到」，别让人以为自己编号打错了
      let got: Awaited<ReturnType<typeof this.linear.issueByIdentifier>> = null, err = "";
      for (let n = 0; n < 3 && !got; n++) {
        if (n) await new Promise((r) => setTimeout(r, 1500 * n));
        got = await this.linear.issueByIdentifier(raw, { children: !!opts.children }).catch((e: Error) => { err = e.message; return null; });
      }
      if (!got) { missing.push(`${raw}${err ? `（${err}）` : "（Linear 上没这个编号）"}`); continue; }
      const parent = this.importLinearIssue(p, got.issue, { manual: true });
      done.push(got.issue.identifier);
      for (const c of got.children) {
        if (c.trashed || c.state?.type === "canceled") continue;
        this.importLinearIssue(p, c, { manual: true, parentId: parent.id });
        done.push(c.identifier);
      }
    }
    const text = `手动拉取 Linear：${done.length ? `已导入 ${[...new Set(done)].join("、")}` : "没有可导入的单"}${missing.length ? `；没拉到 ${missing.join("、")}` : ""}`;
    this.syncLog(projectId, missing.length ? "warn" : "ok", text);
    this.emit("sync");
    return text;
  }

  protected async pushLinearNew(i: Issue): Promise<string | null> {
    const p = this.proj(i.projectId);
    const cfg = p?.linear;
    if (!cfg || i.linear || !this.canPushLinear(p)) return null;
    // 子单：挂到父单的 Linear issue 下，指派人跟父单一致（团队在父单下面就能看到拆分和进度）
    const parent = i.parentId != null ? this.getIssue(i.parentId) : undefined;
    const parentLin = parent?.linear;
    const state = pickState(await this.linearStatesFor(cfg.teamId).catch(() => []), i.status);
    const origin = i.createdBy !== ME && parent ? `\n\n---\n由 Hub 智能体 ${i.createdBy} 从 ${this.key(parent)}${parentLin ? `（${parentLin.identifier}）` : ""} 拆分。` : "";
    const created = await this.linear.createIssue({
      teamId: cfg.teamId, title: i.title, description: `${i.description}${origin}`, priority: i.priority,
      ...(state ? { stateId: state.id } : {}),
      ...(parentLin ? { parentId: parentLin.id } : {}),
      ...(parentLin?.assignee?.id ? { assigneeId: parentLin.assignee.id } : {}),
    });
    i.linear = { id: created.id, identifier: created.identifier, url: created.url, state: "open", stateId: created.state?.id, priority: i.priority, localStatus: i.status, syncedAt: now(), assignee: parentLin?.assignee ?? null };
    this.save(i);
    this.addComment(i.id, "system", "system", `↗ 已创建 Linear ${created.identifier}${parentLin ? `（挂在 ${parentLin.identifier} 下）` : ""}`);
    return created.identifier;
  }

  /** 把工作项的状态与优先级写回 Linear；没有变化时返回 null */
  protected async pushLinearState(i: Issue): Promise<string | null> {
    const p = this.proj(i.projectId);
    const cfg = p?.linear;
    if (!cfg || !i.linear || i.linear.hidden || !this.canPushLinear(p)) return null;
    const states = await this.linearStatesFor(cfg.teamId);
    // 流转规则里指定了「开始做 / 做完」时用的状态，就用它；否则按工作项状态自动对应
    const fl = flowOf(p!);
    const want = i.status === "in_progress" ? fl.start.stateId : i.status === "in_review" ? fl.deliver.stateId : null;
    const target = (want && states.find((x) => x.id === want)) || pickState(states, i.status);
    if (!target) return null;
    // 以「上次对齐时的本地状态」为准：本地没变就不推，避免把远端状态改回去
    const statusDirty = i.linear.localStatus !== i.status;
    const prioDirty = i.linear.priority !== i.priority;
    if (!statusDirty && !prioDirty) return null;
    if (statusDirty && i.linear.stateId === target.id) {
      // 本地状态变了但目标状态与远端一致：只需记下已对齐，不必请求
      i.linear = { ...i.linear, localStatus: i.status, priority: i.priority, syncedAt: now() };
      this.save(i);
      if (!prioDirty) return null;
    }
    await this.linear.updateIssue(i.linear.id, { stateId: target.id, priority: i.priority });
    const closed = ["done", "canceled"].includes(i.status);
    i.linear = { ...i.linear, stateId: target.id, priority: i.priority, localStatus: i.status, state: closed ? "closed" : "open", syncedAt: now() };
    this.save(i);
    return target.name;
  }

  async pushToLinear(ref: string | number) {
    const i = this.find(ref);
    const p = this.proj(i.projectId);
    if (!p?.linear) throw new WorkError("项目尚未绑定 Linear 团队");
    if (!this.canPushLinear(p)) throw new WorkError("当前同步方向不允许推送到 Linear");
    const id = await this.pushLinearNew(i);
    if (!id) throw new WorkError("这个工作项已经关联了 Linear issue");
    this.emit("issue");
  }

}
