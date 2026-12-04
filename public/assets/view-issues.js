/**
 * 进度按「轮」展示：后端的一轮里，检查不通过会回到执行再交付一次。界面上每次交付算一轮，
 * 执行、检查各一格；旧流程的单还有需求理解、计划、评审，返工的那一轮里「理解」「计划」沿用上一轮。
 * 重启 / 网络造成的中断不单列，记在所属那一轮上。
 */
function lifecycleRounds(d) {
  const out = [];
  for (const cy of [...new Set(d.phases.map((r) => r.cycle))].sort((a, b) => a - b)) {
    const recs = d.phases.filter((r) => r.cycle === cy);
    const head = (ph) => recs.filter((r) => r.phase === ph).at(-1);
    const parts = [];
    let cur = null;
    for (const r of recs) {
      if (r.phase !== "do" && r.phase !== "test") continue;
      if (r.phase === "do" && r.result === "cancelled") { if (cur) cur.interrupts++; continue; }
      if (r.phase === "do" && (!cur || cur.test)) { cur = { dos: [], test: null, interrupts: 0 }; parts.push(cur); }
      if (!cur) continue;
      if (r.phase === "do") cur.dos.push(r); else cur.test = r;
    }
    if (!parts.length) parts.push({ dos: [], test: null, interrupts: 0 });
    parts.forEach((pt, k) => {
      const last = k === parts.length - 1;
      const doRec = pt.dos.findLast((x) => x.result !== "cancelled") ?? pt.dos.at(-1);
      // 阶段记录还是「进行中」，但其实没有在跑（预算熔断、等待续跑等）：格子显示真实原因，不显示「进行中」
      const paused = !d.activeRuns && !d.queued;
      const cell = (ph, rec, inherit) => ({ phase: PHASES.find((p) => p.id === ph), rec,
        state: inherit ? "inherit" : rec ? (rec.result === "active" && paused ? "paused" : rec.result) : "pending",
        why: rec?.result === "active" && paused ? (d.live?.text ?? "未在运行") : null });
      const run = pt.test?.qaRun ? qa.run(pt.test.qaRun) : null;
      out.push({
        n: out.length + 1,
        why: k > 0 ? "检查未通过后返工" : out.length > 0 ? "上一轮没通过，重来" : "",
        interrupts: pt.interrupts,
        run,
        fails: run ? run.cases.filter((c) => c.status === "failed") : [],
        // 旧流程的单才有需求理解 / 计划 / 评审记录，有就照旧显示；新流程只有执行和检查
        cells: [
          ...(head("understand") ? [cell("understand", k === 0 ? head("understand") : null, k > 0)] : []),
          ...(head("plan") ? [cell("plan", k === 0 ? head("plan") : null, k > 0)] : []),
          cell("do", doRec),
          cell("test", pt.test),
          ...(head("review") ? [cell("review", last ? head("review") : null)] : []),
        ],
      });
    });
  }
  return out;
}
/** 某一轮各阶段的状态：pass / fail / active / cancelled / pending */
function cycleCells(i, cycle) {
  return PHASES.map((p) => {
    const rec = i.phases.filter((r) => r.cycle === cycle && r.phase === p.id).at(-1);
    return { phase: p, rec, state: rec ? rec.result : "pending" };
  });
}
/** 卡片上的进度条：执行 / 检查 / 交付（独立评审、合并、页面验收、最终验收都算交付）。下面的文字写到具体哪一步 */
function miniSteps(i) {
  if (!i.phases.length || !["in_progress", "in_review"].includes(i.status)) return null;
  const cells = Object.fromEntries(cycleCells(i, i.cycle).map((c) => [c.phase.id, c.state]));
  const acc = i.status === "in_review" ? (workStage(i) ? "active" : "pass") : "pending";
  const segs = [["执行", cells.do], ["检查", cells.test], ["交付", acc]];
  const stage = workStage(i);
  return h("div", {},
    h("div", { class: "steps", title: segs.map(([l, st]) => `${l}：${{ pass: "通过", fail: "未通过", active: "进行中", cancelled: "已停止", blocked: "待确认", pending: "未开始" }[st] ?? "未开始"}`).join("\n") },
      segs.map(([, st]) => h("i", { class: st ?? "pending" }))),
    h("div", { class: "steps-label" }, stage ? h("b", {}, stageText(i)) : h("span", {}, i.status === "in_review" ? reviewText(i) : ""), i.cycle > 1 ? h("span", {}, `第 ${i.cycle} 轮`) : null));
}
/** 返工记录的类型（后端 ReworkKind） */
const REWORK_KIND = { ci: "CI 没过，交回修复", conflict: "和主干冲突，交回解决", senior: "独立评审要求修改", "no-pr": "没提交成 PR，退回重交" };
const CELL_TEXT = { pass: "通过", fail: "未通过", active: "进行中", cancelled: "已停止", blocked: "待确认", pending: "—", inherit: "沿用上一轮" };
const phaseCell = (c) => h("div", { class: "cell " + c.state, title: c.rec?.note || "" },
  h("span", { class: "st" }, c.state === "paused" ? c.why : CELL_TEXT[c.state]),
  c.state === "active" ? h("span", { class: "note" }, `已进行 ${elapsed(c.rec.startedAt)}`) : c.state === "paused" ? h("span", { class: "note" }, `${ago(c.rec.startedAt)}开始，目前没有在运行`) : c.rec?.note ? h("span", { class: "note" }, c.rec.note) : null);


// ---------- 运行中心 ----------
const viewActive = (v) => $("#view-" + v)?.classList.contains("active");
let diagnosticsOpen = false;
/** 运行诊断里的「Hub 自身的缺陷」一块：智能体遇到平台问题记在这里，不建成工作项 */
function hubDefectsBlock(list) {
  const open = (list ?? []).filter((d) => d.status === "open");
  if (!open.length) return null;
  const set = async (d, status) => {
    try { await rpc("work.hubDefectSet", d.id, status); toast(`${short(d.title, 20)} ${status === "fixed" ? "已标记修复" : "已忽略"}`, "ok"); renderCenter(); }
    catch (e) { fail(e); }
  };
  const row = (d) => h("details", { class: "hub-defect" },
    h("summary", {},
      h("span", { class: "hd-t" }, d.title),
      d.where ? h("span", { class: "chip" }, d.where) : null,
      h("span", { class: "muted hd-meta" }, `${d.agent}${d.issue ? ` · ${d.issue}` : ""} · ${ago(d.at)}`)),
    h("div", { class: "hd-detail" }, d.detail),
    h("div", { class: "hd-act" },
      h("button", { onclick: () => set(d, "fixed") }, "标记已修复"),
      h("button", { onclick: () => set(d, "dismissed") }, "忽略")));
  return h("div", { class: "center-block hub-defects" },
    h("div", { class: "bh" }, `Hub 自身的缺陷 · ${open.length} 条`, h("span", { class: "muted" }, "智能体遇到平台问题记在这里，不建成工作项、不进 Linear；由 Hub 维护者直接处理")),
    h("div", { class: "panel-box" }, open.slice(0, 12).map(row)),
    open.length > 12 ? h("div", { class: "muted", style: "font-size:12px" }, `还有 ${open.length - 12} 条未展开`) : null);
}

async function renderCenter() {
  if (!viewActive("center") || diagnosticPane !== "flow") return;
  const [all, feed, liveTasks, hubDefects] = await Promise.all([
    issuesApi.list(), issuesApi.activity(25),
    api("/tasks?status=running&limit=200").catch(() => []),
    rpc("work.hubDefects").catch(() => []),
  ]);
  const byPrio = (a, b) => prioOrder(a.priority) - prioOrder(b.priority) || b.updatedAt.localeCompare(a.updatedAt);
  const inProgress = all.filter((i) => i.status === "in_progress").sort(byPrio);
  const review = all.filter((i) => i.status === "in_review").sort(byPrio);
  const activeRuns = all.reduce((n, i) => n + i.activeRuns, 0);
  const retrying = inProgress.filter((i) => i.cycle > 1);
  const failed = all.filter((i) => i.status === "todo" && i.lastRun?.status === "failed");
  const waitMe = review.filter(myReview);
  const inFlight = all.filter((i) => centerStage(i));
  const waitSlot = all.filter((i) => (i.hold?.kind === "slot" || i.hold?.kind === "memory") && i.status === "todo");
  const stuck = inFlight.filter((i) => typeof auto !== "undefined" && auto.stuck(i.key));
  const today = new Date().toDateString();
  const doneToday = all.filter((i) => i.status === "done" && new Date(i.updatedAt).toDateString() === today).length;
  const C = settings.get()?.concurrency ?? {};
  const busyIssues = all.filter((i) => i.activeRuns > 0).length;
  const tile = (cls, k, v, d, onclick) => h("div", { class: "tile " + cls, style: onclick ? "cursor:pointer" : "", onclick }, h("div", { class: "k" }, k), h("div", { class: "v" }, v), d ? h("div", { class: "d" }, d) : null);
  const goIssue = (k) => { location.hash = "#issue=" + k; };

  // 每个智能体在做什么：忙的在前，空闲的收成一行
  const names = agentNames();
  const doingOf = (name) => all.filter((i) => i.assignee === name && workStage(i) && (i.status === "in_progress" || i.activeRuns));
  const runsOf = (name) => liveTasks.filter((t) => t.agent === name && !t.issueId);
  const busy = names.filter((n) => doingOf(n).length || runsOf(n).length);
  const idle = names.filter((n) => !busy.includes(n));
  const agents = busy.map((name) => {
    const doing = doingOf(name);
    const runs = runsOf(name);
    const a = studio.agent?.(name);
    return h("div", { class: "agent-row" },
      h("span", { class: "busy-dot" + (doing.length || runs.length ? " on" : "") }), avatar(name),
      h("div", { class: "meta" },
        h("div", { class: "t" }, name, a ? h("span", { class: "model-chip" }, (a.runtime ?? "builtin") === "builtin" ? modelShort(a.model) : rtDef(a.runtime).short) : null),
        h("div", { class: "s" }, doing.length || runs.length
          ? [doing.map((i, n) => [n ? "；" : "", h("a", { onclick: () => goIssue(i.key) }, i.key), ` ${stageText(i)}${i.cycle > 1 ? `（第 ${i.cycle} 轮）` : ""}`]),
             runs.length ? `${doing.length ? "；" : ""}${runs.length} 个临时运行` : null]
          : "空闲")),
      null);
  });
  if (idle.length) agents.push(h("div", { class: "agent-row idle" }, h("span", { class: "busy-dot" }),
    h("div", { class: "meta" }, h("div", { class: "s" }, h("span", { class: "muted" }, `空闲 ${idle.length} 个：`), idle.join("、")))));

  fill($("#center"),
    h("div", { class: "center-head" }, h("h2", {}, "运行诊断"),
      h("span", { class: "muted" }, "运行诊断 · 查看卡住的工作项、排队原因和资源占用"), demoFlag("")),
    // 任务中心只看「流水线和资源」：要你处理的事在首页收件箱和看板「待你验收」列，验收结论在验收板块
    h("div", { class: "tiles" },
      tile("running", "流水线上", inFlight.filter((i) => !qaQueued(i)).length, `工作项槽位 ${busyIssues}/${C.issues ?? 10}${inFlight.some(qaQueued) ? ` · 排队验收 ${inFlight.filter(qaQueued).length}` : ""}${waitSlot.length ? ` · ${waitSlot.length} 个等名额` : ""}`),
      tile("running", "在跑的运行", activeRuns + liveTasks.filter((t) => !t.issueId).length, `工作项 ${activeRuns} · 临时派发 ${liveTasks.filter((t) => !t.issueId).length} · 模型并发上限 ${C.model ?? 8}`),
      tile(stuck.length || failed.length ? "bad" : "", "卡住 / 失败", `${stuck.length} / ${failed.length}`, `卡住：哨兵在处理；失败：运行失败退回待办${retrying.length ? ` · 返工中 ${retrying.length}` : ""}`),
      tile("", "今日完成", doneToday, waitMe.length ? h("a", { class: "link", onclick: () => showView("issues") }, `另有 ${waitMe.length} 个需你处理 →`) : "")),
    // Hub 自身的缺陷：不是项目的工作项，由 Hub 维护者直接处理
    hubDefectsBlock(hubDefects),
    h("div", { class: "center-block" },
      h("div", { class: "bh" }, "流水线", h("span", { class: "muted" }, "一张单由一个智能体在一个会话里做完；检查没通过交回同一个会话修，独立评审要求修改也交回去。交付走完、轮到你确认时离开流水线。列头是这一段占用的资源")),
      phaseBoard(all, { busyIssues, cap: C.issues ?? 10, waitSlot: waitSlot.length })),
    h("details", { class: "center-block", ...(diagnosticsOpen ? { open: "" } : {}), ontoggle: (e) => { if (e.target.isConnected) diagnosticsOpen = e.target.open; } },
      h("summary", { class: "bh" }, `运行资源与最近动态 · ${busy.length} 个智能体在忙`), h("div", { class: "center-grid" },
      h("div", { class: "center-block" }, h("div", { class: "bh" }, "智能体状态", h("span", { class: "muted" }, `${busy.length} 个在忙 · 共 ${names.length} 个`)), h("div", { class: "panel-box" }, agents)),
      h("div", { class: "center-block" }, h("div", { class: "bh" }, "最近动态"),
        h("div", { class: "panel-box" }, feed.length ? feed.map((c) => h("div", { class: "feed-row" + (/未通过|失败/.test(c.body) ? " fail" : ""), onclick: () => goIssue(c.key), title: c.body },
          h("span", { class: "ikey" }, c.key), h("span", { class: "b" }, c.kind === "agent" ? `${c.author} 交付：${c.body.split("\n")[0]}` : c.kind === "user" ? `${c.author}：${c.body}` : c.body),
          h("span", { class: "time" }, ago(c.createdAt)))) : h("div", { class: "empty" }, "暂无动态"))))));
}
function renderIssuesView() { renderBoard(); renderCenter(); }
setInterval(() => { if (viewActive("center")) renderCenter(); }, 15000);

// ---------- 看板 ----------
const backlogGrouping = import('./backlog-groups.js');
let boardPaint = 0, boardCountCache = null, boardCountRequest = null;
async function boardRunningIds(issues) {
  if (issues.every((i) => Number.isInteger(i.runningRuns))) return new Set(issues.filter((i) => i.runningRuns > 0).map((i) => i.id));
  // 老服务不返回每张单的 runningRuns。最新一条可能已结束，但较早的运行仍然在跑。
  if (boardCountCache && Date.now() - boardCountCache.at < 2000) return boardCountCache.ids;
  if (!boardCountRequest) boardCountRequest = api("/tasks?status=running&limit=1000").then((tasks) => {
    if (!Array.isArray(tasks) || tasks.length >= 1000) throw Error("运行列表不完整");
    const ids = new Set(tasks.filter((t) => t.status === "running" && t.issueId != null).map((t) => t.issueId));
    boardCountCache = { at: Date.now(), ids }; return ids;
  }).finally(() => { boardCountRequest = null; });
  return boardCountRequest;
}
async function renderBoard() {
  const paint = ++boardPaint;
  renderProjBar();
  const cur = curProject();
  if (!cur) fill($("#boardCapacity"));
  if (!cur) return fill($("#board"), h("div", { class: "empty-board" },
    h("div", { style: "font-size:15px;font-weight:600;margin-bottom:6px" }, "还没有项目"),
    h("div", { class: "muted", style: "font-size:13px;margin-bottom:14px" }, "项目是工作空间：工作项、看板、负责人和仓库绑定都在项目下面。先创建一个，再往里放任务。"),
    h("button", { class: "primary", onclick: () => openNewProject() }, "创建第一个项目")));
  const [all,{backlogGroup,backlogLabels,displayBoardStatus}] = await Promise.all([issuesApi.list(cur.id),backlogGrouping]);
  const scan = issuesApi.backlogScan(cur.id);
  // 分母是跨项目的并行工作项上限，分子也按全局工作项去重，不受看板筛选影响。
  const cap = settings.get().concurrency.issues;
  const runningIds = await boardRunningIds(S.issues).catch(() => null);
  const running = runningIds?.size ?? null;
  if (paint !== boardPaint) return;
  const q = ui.q.trim().toLowerCase();
  fill($("#boardCapacity"), h('a',{class:'slot-chip',href:'#view=settings&tab=capacity',title:'全平台正在运行主任务的工作项 / 并行工作项上限。同一张单只算一次；不是模型槽位数。'}, running === null ? '全平台工作项数未读到' : `全平台工作项 ${running}/${cap > 0 ? cap : '不限'} 张`));
  const visible = all.filter((i) =>
    (!q || `${i.key} ${i.multica?.identifier??''} ${i.linear?.identifier??''} ${i.title} ${i.description} ${i.labels.join(" ")}`.toLowerCase().includes(q)) &&
    (!ui.assignee || (ui.assignee === "__none" ? !i.assignee : i.assignee === ui.assignee)));
  const order = (p) => (p === 0 ? 5 : p);
  // 阶段决定卡片位置；待派、排队、运行是阶段内的状态。投影不写回工单。
  const cols = IS.statuses.filter((s) => ui.showCanceled || s.id !== "canceled");
  const isBlocked = (i) => !!i.humanBlock && !["done", "canceled"].includes(i.status);
  cols.push({ id: "clarify", label: "待澄清" }, { id: "human-block", label: "待处置" });
  const lanes = new Map(visible.map(i=>[i.id,boardWorkLane(i,runningIds)]));
  const displayCol = i => displayBoardStatus(i,lanes.get(i.id));
  const virtual = s => s.id === 'human-block' || s.id === 'clarify';
  const inCol = (i, s) => displayCol(i) === s.id;
  const laneRuns = indexBoardRuns(S.boardRuns, cur.id, visible, displayCol, S.qa?.runs ?? [], !!(q || ui.assignee));
  fill($("#board"), ...cols.map((s) => {
    const items = visible.filter((i) => inCol(i, s)).sort((a, b) => Number(qaQueued(a)) - Number(qaQueued(b)) || Number(myReview(b)) - Number(myReview(a)) || order(a.priority) - order(b.priority) || b.updatedAt.localeCompare(a.updatedAt));
    const mine = s.id === "in_review" ? items.filter(myReview).length : 0;
    const backlog=s.id==='backlog' ? new Map(items.map(i=>[i.id,backlogGroup(i,cur,S.boardProgress?.marks?.[i.id])])) : null;
    const todo=s.id==='todo' && !!S.boardProgress?.marks;
    const grouped=s.id==='in_progress' && (cur.delivery?.staged || items.length>0);
    const col = h("div", { class: backlog ? 'bcol staged-parent backlog-parent' : todo ? 'bcol staged-parent todo-parent' : grouped ? 'bcol staged-parent' : 'bcol', "data-status": s.id },
      h("div", { class: "bcol-head", title: s.id === "in_progress" ? "按当前环节计卡，包含待派、重试和排队；张数不等于正在运行或占槽数。" : s.id === "in_review" ? "等待交付裁定、合并或最终验收；谁接手、还缺什么见卡片。" : "" },
        virtual(s) ? h("span", { class: "muted" }, "!") : sicon(s.id), h("span", {}, s.label), h("span", { class: "count" }, `${items.length} 张`),
        s.id === "in_review" && items.some(qaQueued) ? h("span", { class: "muted", style: "font-size:11.5px;font-weight:400", title: "已合并、排队等合并后页面验收（共用 8100，一个一个来），不算在进行中" }, `排队验收 ${items.filter(qaQueued).length}`) : null,
        s.id === "in_review" && items.length ? h("span", { class: "muted", style: "font-size:11.5px;font-weight:400", title: "只统计当前确实需要你处理的卡；交付收尾和验收队列不计入。" }, `需你处理 ${mine}`) : null,
        s.id === "backlog" ? scanHead(scan, items.length) : null,
        virtual(s) ? null : h("button", { class: "icon-btn", title: `在「${s.label}」新建`, onclick: () => openCreate({ status: s.id }) }, "+")),
      s.id==='todo' && !todo ? h('small',{class:'stage-who'},'未收到扫描分类，显示全部待办') : null,
      columnSlotStrip(cur.id, s.id, s.label, laneRuns.get(s.id) ?? [], Array.isArray(S.boardRuns)),
      columnProgressStrip(S, cur, s.id, s.label, items, laneRuns.get(s.id) ?? [], backlog ? i=>backlogLabels[backlog.get(i.id)] : null),
      backlog ? backlogLanes(cur,items,backlog,backlogLabels,S.boardProgress,!!(q||ui.assignee)) : todo ? todoLanes(cur,items,S.boardProgress,!!(q||ui.assignee)) : grouped ? stagedLanes(items,laneRuns.get(s.id)??[],lanes) : h("div", { class: "bcol-body" }, items.length ? items.map(i => issueCard(i)) : h("div", { class: "bcol-empty" }, q || ui.assignee ? "没有匹配的工作项" : s.id === "human-block" ? "没有需要人工介入的工作项" : s.id === "clarify" ? "没有等待需求或业务口径确认的工作项" : s.id === "in_review" ? "交付完、等你验收或等提测的会出现在这里" : "拖拽卡片到这里")));
    col.addEventListener("dragover", (e) => { e.preventDefault(); col.classList.add("over"); });
    col.addEventListener("dragleave", (e) => { if (!col.contains(e.relatedTarget)) col.classList.remove("over"); });
    col.addEventListener("drop", (e) => {
      e.preventDefault();
      col.classList.remove("over");
      const k = e.dataTransfer.getData("text/plain");
      const it = all.find((x) => x.key === k);
      // 已经在这一列（如 Hub 还在合并的待审核项在「进行中」）就不改状态
      if (it && !isBlocked(it) && !virtual(s) && it.status !== s.id && !inCol(it, s)) issuesApi.update(k, { status: s.id }).catch(fail);
    });
    return col;
  }));
}
// A group is a view of the already-filtered backlog, never an assignment, remote transition or cancellation.
function backlogLanes(project,items,groups,labels,data,filtered) {
  const marks=data?.marks;
  const lanes=Object.entries(labels).flatMap(([key,label])=>{
    const cards=items.filter(i=>groups.get(i.id)===key);
    if (key==='other' && !cards.length) return [];
    return [h('section',{class:'stage-lane','aria-label':label,'data-backlog-group':key},
      h('div',{class:'bcol-head'},label,h('small',{class:'count'},`${cards.length} 张`),key==='cancel'?suggestedCancelButton(project,data,'backlog',cards,true):null),
      h('div',{class:'bcol-body'},key==='cancel' && cards.length && !data?.supportsCancelBacklog?h('small',{class:'stage-who'},'需加载新版后端才能取消'):null,cards.length ? cards.map(i=>{
        const mark=marks?.[i.id];
        const note=key==='evidence' && mark?.kind==='recheck' ? '引用的前置已满足；外部证据仍待复核' :
          key==='deps' ? (i.deps??[]).filter(d=>d.met===false).map(d=>d.key).join('、') :
          key==='other' && !marks ? '未收到扫描分类' : '';
        return h('div',{},note?h('small',{class:'stage-who'},note):null,issueCard(i));
      }) : h('div',{class:'bcol-empty'},filtered?'没有匹配的工作项':'暂无工作项')) )];
  });
  return h('div',{class:'staged-lanes backlog-lanes'},lanes);
}
const cancelingSuggestions=new Set();
function suggestedCancelButton(project,data,stage,cards,bulk) {
    const backlog=stage==='backlog',label=backlog?'待规划':'待办';
    const supported=backlog?data?.supportsCancelBacklog:data?.supportsCancelSuggested;
    const selection=cards.map(i=>({id:i.id,token:data?.marks?.[i.id]?.cancelToken}));
    const disabled=!supported || !cards.length || cards.length>500 || selection.some(x=>!x.token) || cancelingSuggestions.has(project.id);
    const title=!supported?'加载新版后端后可取消':cards.length>500?'请先缩小筛选范围':bulk?`仅取消当前筛选下建议取消的 Hub ${label}`:'只取消这张 Hub 待办';
    return h('button',{type:'button',class:'todo-cancel-action',title,disabled,'aria-label':bulk?'一键取消本栏':`取消 ${cards[0].key}`,onclick:async e=>{
      e.stopPropagation();if(disabled || cancelingSuggestions.has(project.id)) return;
      const refs=cards.map(i=>i.multica?.identifier||i.key);
      if(!confirm(`确认仅在 Hub 取消${bulk?'当前筛选下的':'这'} ${cards.length} 张${label}卡片？\n${refs.slice(0,12).join('、')}${refs.length>12?' 等':''}\n卡片与历史保留，不修改远端原单。建议已变或已被接手的卡片将跳过。`)) return;
      cancelingSuggestions.add(project.id);e.currentTarget.disabled=true;
      try {
        const r=await act(backlog?'work.cancelSuggestedBacklog':'work.cancelSuggestedTodos',project.id,selection);
        const reasons=[...new Set(r.skipped.map(x=>x.reason))].join('；');
        toast(`已取消 ${r.canceled.length} 张${r.skipped.length?`，跳过 ${r.skipped.length} 张：${reasons}`:''}`,r.skipped.length?'review':'ok');
      } catch(err){fail(err);} finally{cancelingSuggestions.delete(project.id);void renderBoard();}
    }},bulk?'一键取消本栏':'取消');
}
function todoLanes(project,items,data,filtered) {
  const regular=[], cancel=[];
  for(const i of items) (data.marks[i.id]?.kind==='cancel'?cancel:regular).push(i);
  const cancelButton=(cards,bulk)=>suggestedCancelButton(project,data,'todo',cards,bulk);
  const lane=(label,cards,suggested)=>h('section',{class:'stage-lane','aria-label':label},
    h('div',{class:'bcol-head'},label,h('small',{class:'count'},`${cards.length} 张`),suggested?cancelButton(cards,true):null),
    h('div',{class:'bcol-body'},suggested && !data.supportsCancelSuggested && cards.length?h('small',{class:'stage-who'},'需加载新版后端才能取消'):null,
      cards.length?cards.map(i=>issueCard(i,suggested?cancelButton([i],false):null)):h('div',{class:'bcol-empty'},filtered?'没有匹配的工作项':'暂无工作项')));
  return h('div',{class:'staged-lanes todo-lanes'},lane('常规待办',regular,false),lane('建议取消',cancel,true));
}
// Card, lane count and linked task rows all use the same placement. Never infer a model here.
function boardWorkLane(i,runningIds) {
  if (i.humanBlock || ['done','canceled'].includes(i.status)) return null;
  const stage=i.staged?.lane, code=i.wait?.code;
  if (i.status==='in_review') {
    if (i.pr?.state==='merged') return null; // Post-merge QA/acceptance is not independent code review.
    const review=i.collaborations?.some(r=>r.activity==='独立评审' && ['running','pending'].includes(r.status));
    if (i.pr?.state==='open' && (code==='stage-review' || review || (stage==='review' && !i.pr.guard && !i.seniorSkipped))) return 'review';
  }
  const running=Number.isInteger(i.runningRuns) ? i.runningRuns>0 : runningIds?.has(i.id);
  const retry=i.assignee && i.runs>0 && (code==='retry' || code==='quota');
  if (i.status!=='in_progress' && !running && !(i.activeRuns>0) && !(i.status==='todo' && retry) && !(i.status==='in_review' && code==='orphan-start')) return null;
  if (stage==='plan' || ['plan','understand'].includes(i.phase ?? i.resumeFrom)) return 'plan';
  return i.phase==='review' ? 'review' : 'execute';
}
function stagedLanes(items, runs, lanes) {
  return h('div',{class:'staged-lanes'}, [['plan','需求理解与规划'],['execute','执行'],['review','独立 Review']].map(([id,label])=>{
    const cards=items.filter(i=>lanes.get(i.id)===id);
    return h('section',{class:'stage-lane','aria-label':label},h('div',{class:'bcol-head'},label,h('small',{class:'count'},`${cards.length} 张`)),
      h('div',{class:'bcol-body'},cards.length?cards.map(i=>{
        const row=runs.find(r=>r.issue?.id===i.id && !r.parentId && (id==='review'?r.activity==='独立评审':r.rootSource==='issue'));
        return h('div',{},h('small',{class:'stage-who'},row ? `${row.slot==='busy'?'运行中':row.slot==='queued'?'排队 · 拟用':'未占槽'} · ${row.model||'模型未上报'}` : i.wait?.code==='stage-review' ? (i.localReview?.retryAt || i.staged?.retryAt ? '待重试 · 尚未派发' : '待派评审') : i.wait?.reason || i.staged?.reason || '等待阶段交接', !i.staged?' · 原流程':null),issueCard(i));
      }):h('div',{class:'bcol-empty'},'暂无工作项')));
  }));
}
const WAIT_TO = { agent: "智能体", qa: "验收", hub: "Hub", deps: "依赖", timer: "定时", human: "你", none: "" };
/** 交接记录：在等谁 · 等了多久 · 到期时间（等人时提示多久后交给负责人） */
function waitLine(w, opts = {}) {
  if (!w || w.to === "none" && !w.code.startsWith("orphan")) return null;
  const orphan = w.code.startsWith("orphan");
  // 定时类按原因说：排队、等内存、预算、重启、暂停（「在等定时」读不懂）
  const TIMER = { paused: "已暂停", slot: "排队", memory: "等内存", budget: "预算熔断", restart: "等重启", quota: "等额度", retry: "等重试" };
  const who = orphan ? "没人负责" : w.to === "timer" && TIMER[w.code] ? TIMER[w.code] : w.to === "agent" || w.to === "hub" ? `在等 ${w.owner === "你" ? "你" : w.to === "hub" ? "Hub" : w.owner}` : `在等${WAIT_TO[w.to]}`;
  const left = w.due ? Math.round((Date.parse(w.due) - Date.now()) / 60000) : null;
  const dueText = w.to === "human" && left != null ? (left > 0 ? ` · ${left} 分钟后交给负责人` : " · 已交给负责人") : "";
  return h("div", { class: "iwait" + (w.to === "human" ? " human" : orphan ? " orphan" : ""), title: `${who}：${w.reason}${dueText}`, style: opts.style ?? "" },
    h("b", {}, who), h("span", { class: "act" }, w.reason), h("span", { class: "el", "data-since": w.since }, elapsed(w.since)), dueText ? h("span", { class: "muted" }, dueText) : null);
}
function collaborationLines(i) {
  return (i.collaborations ?? []).map(r => h("a", { class: "iwait link", href: `#task=${r.id}`, title: "查看协作运行记录（不占工作项槽位）", onclick: e => { e.stopPropagation(); if (ui.openKey) closeDrawer(); } }, h("b", {}, r.agent), h("span", {}, `${r.activity} · ${r.status === "running" ? "运行中" : "排队中"}`)));
}
/** Multica 来源标记：和 Linear 的 OPS 编号区分开（两个平台编号可能重名） */
const mcTag = (m) => m ? h("span", { class: "gh mc", title: `Multica ${m.identifier}${m.status ? ` · ${m.status}` : ""}` }, "◈", m.identifier) : null;
function issueCard(i, action = null) {
  return h("div", {
      class: `icard${i.live?.tone === "run" ? " running" : ""}${i.status === "done" ? " done" : ""}${ui.openKey === i.key ? " sel" : ""}`,
      draggable: "true",
      ondragstart: (e) => { e.dataTransfer.setData("text/plain", i.key); e.currentTarget.classList.add("dragging"); },
      ondragend: (e) => e.currentTarget.classList.remove("dragging"),
      onclick: () => openIssue(i.key),
    },
    h("div", { class: "icard-top" }, prio(i.priority), h("span", { class: "ikey" }, i.key),
      h("span", { style: "margin-left:auto" }, avatar(i.assignee)), action),
    h("div", { class: "ititle" }, i.title),
    deliveryLine(i), collaborationLines(i),
    scanMark(i),
    i.wait?.due && !['done','canceled'].includes(i.status) ? h('div',{class:'iwait follow'},h('b',{},i.wait.owner || '交接'),h('span',{},`检查期限 ${new Date(i.wait.due).toLocaleTimeString()}`)) : null,
    i.now && i.wait?.to === "agent" ? h("div", { class: "inow", title: `${i.now.who}${i.now.step ? ` · ${i.now.step}` : ""}\n${i.now.action}` },
      h("span", { class: "spin" }), h("b", {}, i.now.who), h("span", { class: "act" }, i.now.action),
      h("span", { class: "el", "data-since": i.now.since }, elapsed(i.now.since))) : null,
    h("div", { class: "imeta" },
      i.labels.map((l) => h("span", { class: "label" + (l === "hotfix" ? " hot" : "") }, l === "hotfix" ? "⚡ HOTFIX" : l)),
      i.children.total ? h("span", { class: "tag", title: "子工作项完成度" }, `◫ ${i.children.done}/${i.children.total}`) : null,
      i.comments ? h("span", { class: "tag", title: "评论" }, `✎ ${i.comments}`) : null,
      ghTag(i.github), linearTag(i.linear), mcTag(i.multica),
      i.pr ? h("span", { class: "gh" + (i.pr.state === "merged" ? " closed" : ""), title: `${prName(i.pr)}（${i.pr.state === "merged" ? "已合并" : "待合并"}）` }, "⑂", prName(i.pr)) : null),
    miniSteps(i));
}

// ---------- 详情抽屉 ----------
/**
 * 合并前检查：本地交付合并前的代码层检查，是「测试阶段」的一步，不是「验收」。
 * 「验收」只指合并进 dev 之后的页面验收（走 PR 交付的项目只有一次验收，照常算验收）。
 * 旧记录没有 stage 字段：不开浏览器、又不是合并后的，就是合并前检查
 */
const isCheck = (r) => r.stage === "check" || (r.web === false && r.trigger !== "post-merge");
/** 验收记录对应工作项的显示编号（记录里存的是 Hub 内部编号） */
function qaShownKey(r) { return (S.issues ?? []).find((i) => (i.hubKey ?? i.key) === r.issueKey)?.key ?? r.displayKey ?? r.issueKey; }
async function openIssue(k) {
  // 旧链接 / 旧留言里的 Hub 编号：换成现在显示的编号（以来源系统为准）
  if (!(S.issues ?? []).some((i) => i.key === k)) k = (S.issues ?? []).find((i) => i.hubKey === k)?.key ?? k;
  if (ui.openKey !== k) { ui.feedbackOpen = false; ui.draft = ""; ui.feedbackDraft = ""; }
  if (ui.openKey !== k) drawerSig = "";
  ui.openKey = k;
  ui.focusReturn = document.activeElement;
  history.replaceState(null, "", "#issue=" + k);
  $("#drawer").classList.add("open");
  $("#drawer").setAttribute("aria-hidden", "false");
  $("#scrim").classList.add("open");
  await renderDrawer(true);
  renderBoard();
  $("#drawer").focus({ preventScroll: true });
}
function closeDrawer() {
  ui.openKey = null;
  $("#drawer").classList.remove("open");
  $("#drawer").setAttribute("aria-hidden", "true");
  if (!$("#qaDrawer").classList.contains("open")) $("#scrim").classList.remove("open");
  history.replaceState(null, "", "#view=issues");
  renderBoard();
  restoreFocus();
}
/** 正在就地编辑标题/描述/标签时不重绘，等失焦后再刷新，避免吞掉输入 */
function refreshDrawer() {
  if (!ui.openKey) return;
  const a = document.activeElement;
  if (a && $("#drawer").contains(a) && a.dataset.keep) { ui.pendingDrawer = true; return; }
  renderDrawer();
}
let drawerSig = "";
let drawerBusy = false;
let drawerDirty = false;
async function renderDrawer(force = false) {
  if (!ui.openKey) return;
  // 进行中的工作项每秒都有状态事件；整体重绘会让抽屉闪烁。串行化，并且只在结构真的变了时重绘
  if (drawerBusy) { drawerDirty = true; return; }
  drawerBusy = true;
  try {
  let d;
  try { d = await issuesApi.detail(ui.openKey); } catch { return closeDrawer(); }
  if (d.key !== ui.openKey) return; // 请求返回前已经切到别的单
  // 指纹只取「会改变界面结构」的字段：相对时间每秒都在变，不能拿来判断
  const sig = JSON.stringify([
    d.id, d.collaborations, d.humanBlock, d.status, d.phase, d.cycle, d.assignee, d.priority, d.labels, d.activeRuns,
    d.lastRun?.status, d.lastRun?.id, d.pr?.state, d.pr?.checks, d.comments, d.now?.who, d.now?.action, d.now?.step, d.live?.text,
    (d.activity ?? []).length, (d.deps ?? []).map((x) => x.met), d.github?.state, d.linear?.syncedAt,
  ]);
  if (!force && sig === drawerSig) return;
  drawerSig = sig;
  ui.pendingDrawer = false;
  if (d.projectId !== curProject()?.id) setProject(d.projectId, { keepDrawer: true });
  // 评论框/反馈框：重绘后恢复焦点与光标
  const refocus = $("#drawer").contains(document.activeElement) ? document.activeElement.dataset.focusId : null;
  const set = (patch) => issuesApi.update(d.key, patch).catch(fail);
  const all = await issuesApi.list(d.projectId);
  const isDesc = (x) => { for (let p = x; p; p = all.find((y) => y.id === p.parentId)) if (p.id === d.id) return true; return false; };

  // 情境操作条：根据状态给出下一步最可能的动作
  let bar;
  if (d.humanBlock && !["done", "canceled"].includes(d.status)) {
    const blockKind = d.humanBlock.kind;
    const blockLabel = { clarify: "待澄清 · 需要确认需求或业务口径", authorize: "待授权 · 需要权限或人工批准", platform: "平台故障 · 查看运行诊断", action: "待处置 · 选择下一步", ops: "待人工运维" }[blockKind] ?? "阻塞 · 需人工介入";
    bar = h("div", { class: "actionbar review" }, h("b", {}, blockLabel), h("span", { class: "hint" }, d.humanBlock.reason),
      h("button", { class: "primary", disabled: !!d.activeRuns, onclick: async () => { const note = prompt("记录已完成的处理、澄清或授权，解除后交回智能体："); if (!note?.trim()) return; try { await act("work.unblock", d.key, note.trim()); toast("已解除阻塞", "ok"); } catch (e) { fail(e); } } }, d.activeRuns ? "等待当前运行退出" : blockKind === "clarify" ? "已澄清，继续" : "已处理，解除阻塞"));
  } else if (d.activeRuns) {
    bar = h("div", { class: "actionbar live-bar" }, h("span", { class: "live" }, "运行中"),
      d.now ? h("span", { class: "hint now-line" }, h("span", { class: "spin" }), h("b", {}, d.now.who), d.now.step ? h("span", { class: "muted" }, ` · ${d.now.step}`) : null,
          h("span", {}, ` · ${d.now.action}`), h("span", { class: "muted", "data-since": d.now.since }, ` · ${elapsed(d.now.since)}`))
        : h("span", { class: "hint" }, `运行记录见下方动态`),
      h("button", { class: "danger", onclick: () => issuesApi.stop(d.key).catch(fail) }, "■ 停止"));
  } else if (d.status === "in_review") {
    const fb = h("textarea", { class: "feedback", "data-focus-id": "feedback", placeholder: "写下修改意见，智能体会按意见重做…（⌘↵ 提交）", oninput: (e) => (ui.feedbackDraft = e.target.value) }, ui.feedbackDraft);
    const sendBack = async () => {
      const body = fb.value.trim();
      if (!body) return fb.focus();
      ui.feedbackOpen = false;
      ui.feedbackDraft = "";
      fb.blur();
      try { await issuesApi.comment(d.key, body); await issuesApi.update(d.key, { status: "todo" }); } catch (e) { fail(e); }
    };
    fb.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) sendBack(); });
    bar = h("div", { class: "actionbar review" },
      // 说法以交接记录为准：负责人已验收、负责人在处理、排队中的，不说「等你」（按钮照留，人随时可以直接验收）
      h("span", { class: "hint" }, deliveryState(d).human ? "处理这张工作项" : "可选的人工操作"),
      d.pr?.state === "open"
        ? h("button", { class: "primary", disabled: d.pr.checks === "passing" ? null : "", onclick: () => issuesApi.mergePR(d.key).then(() => toast(`已合并 ${prName(d.pr)}，${d.key} 完成`, "ok")).catch(fail) }, d.pr.local === "local" ? "✓ 验收并合并到本地" : `✓ 验收并合并 ${prName(d.pr)}`)
        : h("button", { class: "primary", onclick: () => set({ status: "done" }) }, "✓ 最终验收通过"),
      d.pr?.state === "open" && d.pr.guard && !/测试未通过|CI /.test(d.pr.guard) && S.settings?.guard?.reviewer?.agent
        ? h("button", { title: "让资深评审再看一次整个 PR：通过就自动合并，需要修改就交回开发", onclick: () => act("work.reReview", d.key).then(() => toast(`已请 ${S.settings.guard.reviewer.agent} 重新评审`, "ok")).catch(fail) }, "🔍 重新资深评审") : null,
      d.pr?.state === "open" && d.pr.ci?.state === "failing" && !d.pr.local
        ? h("button", { title: d.pr.ci.infra ? "CI 没能启动（GitHub 账户原因）：处理好之后在 GitHub 上重跑失败的 job，通过后照常评审、合并" : "在 GitHub 上重跑失败的 job（比如偶发失败），通过后照常评审、合并", onclick: () => act("work.rerunCi", d.key).then(() => toast("已在 GitHub 上重跑 CI", "ok")).catch(fail) }, "↻ 重跑 CI") : null,
      h("button", { onclick: () => { ui.feedbackOpen = !ui.feedbackOpen; renderDrawer(); } }, "↩ 退回修改"),
      ui.feedbackOpen ? [fb, h("div", { class: "row", style: "width:100%;justify-content:flex-end" },
        h("button", { class: "primary", onclick: sendBack }, d.assignee ? "退回并重新执行" : "退回"))] : null);
    if (ui.feedbackOpen && !refocus) setTimeout(() => fb.focus());
  } else if (d.status === "done" || d.status === "canceled") {
    bar = h("div", { class: "actionbar" }, h("span", { class: "hint" }, `已${statusOf(d.status).label}`),
      h("button", { onclick: () => set({ status: "todo" }) }, "重新打开"));
  } else if (!d.assignee) {
    bar = h("div", { class: "actionbar" }, h("span", { class: "hint" }, "指派给一个智能体，放入「待办」后会自动开始执行"),
      select(assigneeOptions(), "", (v) => v && set({ assignee: v, status: "todo" }), { style: "width:auto" }));
  } else {
    bar = h("div", { class: "actionbar" },
      h("span", { class: "hint" }, d.status === "backlog" ? `在「待规划」中，不会自动执行` : d.lastRun?.status === "failed" ? "上次运行失败，可调整描述后重试" : `由 ${d.assignee} 负责`),
      h("button", { class: "primary", onclick: () => issuesApi.run(d.key).catch(fail) }, d.lastRun ? "▶ 重新运行" : "▶ 运行"));
  }

  const titleIn = h("input", { class: "title-input", "data-keep": "1", value: d.title, onchange: (e) => e.target.value.trim() && set({ title: e.target.value.trim() }) });
  const desc = h("textarea", { class: "desc", "data-keep": "1", placeholder: "描述背景、要求和验收标准（智能体只能看到这里和讨论记录）", onchange: (e) => set({ description: e.target.value }) }, d.description);
  const composer = h("textarea", { "data-focus-id": "composer", placeholder: "评论…（⌘↵ 发送）", oninput: (e) => (ui.draft = e.target.value) }, ui.draft);
  const send = async () => {
    const body = composer.value.trim();
    if (!body) return;
    ui.draft = "";
    composer.value = "";
    await issuesApi.comment(d.key, body).catch(fail);
  };
  composer.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send(); });

  const time = (iso) => h("span", { class: "time", title: new Date(iso).toLocaleString() }, ago(iso));
  const runBadge = (s) => h("span", { class: "badge s-" + (s === "cancelled" ? "cancelled" : s) }, STATUS[s] ?? s);

  const keepScroll = $("#drawer").scrollTop;
  const fold = (k, title, body, openByDefault = false) => { const el = h("details", { class: "dr-fold", ontoggle: (e) => { ui.fold = { ...(ui.fold ?? {}), [k]: e.target.open }; } }, h("summary", { class: "section-title" }, title), body); el.open = ui.fold?.[k] ?? openByDefault; return el; };
  const goal = d.goalId ? (S.goals ?? []).find((g) => g.id === d.goalId) : null;
  fill($("#drawer"), 
    h("div", { class: "dr-head" },
      h("a", { onclick: () => { closeDrawer(); showView("project"); }, title: "项目设置" }, d.projectName), h("span", {}, "/"),
      sicon(d.status), h("span", {}, d.key),
      d.parent ? [h("span", {}, "‹"), h("a", { onclick: () => openIssue(d.parent.key) }, `${d.parent.key} ${short(d.parent.title, 24)}`)] : null,
      h("span", { style: "margin-left:auto" }),
      h("button", { class: "danger", title: "删除", onclick: async () => { if (confirm(`删除 ${d.key}？`)) { await issuesApi.remove(d.key).catch(fail); closeDrawer(); } } }, "删除"),
      h("button", { title: "关闭（Esc）", onclick: closeDrawer }, "✕")),
    titleIn,
    deliveryLine(d), collaborationLines(d),
    d.multica ? h("div", { class: "dr-goal" }, `Multica ${d.multica.identifier} · 最近同步状态 ${d.multica.status}`) : null,
    (() => {
      const r = d.runList?.find((r) => r.status === "pending" || r.status === "running") ?? d.runList?.[0];
      if (!r) return null;
      return h("div", { class: "dr-goal" }, h("strong", {}, `最近运行 · ${r.agent}`), routeBlock(r), r.resourceWait ? [h("b", {}, ` · 等待：${r.resourceWait}`), h("button", { onclick: () => { closeDrawer(); Object.assign(quotaPick, { target: `@${r.runtime}`, provider: r.model?.includes("/") ? r.model.split("/")[0] : "", model: r.model || "" }); if (r.resourceWait.includes("内存")) showView("host"); else { sg.tab = "capacity"; showView("settings"); } } }, r.resourceWait.includes("内存") ? "服务器状态" : "查看限额")] : null);
    })(),
    bar,
    // 第一屏回答三个问题：在等谁、每条验收标准过了没有、改了哪些文件（docs/frontend-redesign.md 第 6 节）
    d.goalId ? h("div", { class: "dr-goal" }, "属于目标：", h("a", { class: "link", onclick: () => { closeDrawer(); openGoal(d.goalId); } }, goal?.title ?? "打开目标"),
      goal ? h("span", { class: "muted" }, ` · ${goal.done}/${goal.total} 张已合并`) : null) : null,
    d.wait && !["done", "canceled"].includes(d.status) ? [waitLine(d.wait, { style: "margin:0" })] : null,
    checksPanel(d),
    scopePanel(d),
    prSection(d),
    fold("desc", "需求原文", h("div", {}, (() => { const q = assessRequirement(d); return h("div", { class: "section-title" }, "描述 · ", h("span", { class: "score " + (q.score >= 80 ? "hi" : q.score >= 60 ? "mid" : "lo"), title: q.dims.map((x) => `${x.ok ? "✓" : "✕"} ${x.name}`).join("\n") }, `需求评分 ${q.score}`),
      q.dims.some((x) => !x.ok) ? h("span", { class: "muted", style: "font-weight:400" }, ` 缺少：${q.dims.filter((x) => !x.ok).map((x) => x.name).join("、")}`) : null); })(), desc), !d.checks?.length),
    fold("process", `过程 · 第 ${d.cycle || 1} 轮 · ${usd(d.cost ?? 0)}`, h("div", {},
    d.phases.length ? (() => {
      const rounds = lifecycleRounds(d);
      return [
        h("div", { class: "section-title", style: "display:flex;align-items:center;gap:8px" },
          `进度 · ${d.phase ? `${phaseLabel(d.phase)}中，` : ""}共 ${rounds.length} 轮`),
        h("div", { class: "lc-cycles" }, rounds.slice().reverse().map((rd) => {
          const failed = rd.cells.find((c) => c.state === "fail");
          const live = rd.cells.some((c) => c.state === "active");
          const pausedCell = rd.cells.find((c) => c.state === "paused");
          return h("div", { class: "lc-cycle" },
            h("div", { class: "hd" }, h("b", { style: "color:var(--text)" }, `第 ${rd.n} 轮`),
              rd.why ? h("span", { class: "muted", style: "font-size:12px" }, rd.why) : null,
              live ? h("span", { class: "live" }, "进行中") : pausedCell ? h("span", { class: "warn" }, pausedCell.why) : failed ? h("span", { class: "warn" }, `${failed.phase.label}未通过`) : rd.cells.every((c) => ["pass", "inherit"].includes(c.state)) ? h("span", { class: "s-completed", style: "font-size:12px" }, "全部通过") : null,
              rd.interrupts ? h("span", { class: "muted", style: "font-size:11.5px" }, `中途中断 ${rd.interrupts} 次（重启 / 网络），已接着跑`) : null,
              rd.run ? h("a", { class: "link", style: "margin-left:auto;font-size:12px", onclick: () => openRun(rd.run.id) }, `验收记录与截图（${caseCount(rd.run)}）→`) : null),
            h("div", { class: "grid5", style: `grid-template-columns:repeat(${rd.cells.length}, minmax(0, 1fr))` }, rd.cells.map((c) => h("div", {}, h("div", { class: "muted", style: "font-size:11.5px;margin-bottom:2px" }, c.phase.label), phaseCell(c)))),
            rd.fails.length ? h("ul", { class: "a-fails" }, rd.fails.map((c) => h("li", {}, h("b", {}, `${c.id} `), short(plainMd(c.title), 90), c.note ? h("div", { class: "muted" }, short(plainMd(c.note), 260)) : null))) : null);
        }))];
    })() : null,
    (() => {
      // 验收：一直显示（没验过也显示，可以手动发起），最上面一行是最近一次的结论
      // 合并前检查和合并后页面验收都是验收段的检查，放在一起按时间排
      const runs = qa.runsFor(d.key);
      const last = runs[0];
      const ST = { passed: "✅ 通过", failed: "❌ 未通过", running: "◌ 验收中", queued: "⏳ 排队中", cancelled: "⊘ 已取消" };
      const busy = runs.some((r) => r.status === "queued" || r.status === "running");
      return [
        h("div", { class: "section-title", style: "display:flex;align-items:center;gap:8px" }, `验收 ${runs.length || ""}`.trim(),
          ["done", "canceled", "backlog"].includes(d.status) || busy ? null
            : h("button", { class: "ghost", style: "margin-left:auto;font-size:12px", onclick: (e) => { e.stopPropagation(); qa.enqueue(d).then(() => toast("已排队验收", "ok")).catch(fail); } }, "发起验收")),
        last ? h("div", { class: "muted", style: "font-size:13px;margin:0 0 6px" }, `最近一次：${ST[last.status] ?? last.status} · 用例 ${caseCount(last)}`,
            last.cases.some((c) => c.steps?.some((st) => st.shot)) ? ` · 截图 ${new Set(last.cases.flatMap((c) => c.steps.filter((st) => st.shot).map((st) => st.shot))).size} 张（点开查看）` : "")
          : h("div", { class: "muted", style: "font-size:13px" }, "还没有验收记录。执行完成后 Hub 会自动开始验收；也可以点「发起验收」。"),
      runs.map((r) => h("div", { class: "run-row", onclick: () => openRun(r.id) }, runBadge2(r.status), h("span", {}, `用例 ${caseCount(r)}`),
        h("span", { class: "tag" }, r.trigger === "post-merge" ? "合并后页面验收" : r.trigger === "manual" ? "手动重跑" : isCheck(r) ? "合并前检查" : "交付验收"),
        h("span", { class: "muted", style: "font-size:12px" }, r.browser === "local" ? "远程 Chrome" : r.browser ? `浏览器 ${r.browser}` : r.env === "CI" ? "CI" : "排队中"),
        r.wait && r.status === "queued" ? h("span", { class: "muted", style: "font-size:12px" }, r.wait) : null, h("span", { class: "time" }, ago(r.endedAt ?? r.queuedAt))))]; })(),
    d.reworkLog?.some((x) => !x.reset) ? h("details", { class: "handoffs" }, h("summary", { class: "section-title", style: "cursor:pointer" }, `返工记录 ${d.reworkLog.filter((x) => !x.reset).length}`),
      h("div", { class: "timeline" }, d.reworkLog.slice().reverse().map((x) => h("div", { class: "ev-sys" },
        h("span", {}, x.reset ? h("span", { class: "muted" }, `${x.by ?? "人"}重新放行，之前的次数不再算进自动处理上限`) : [h("b", {}, REWORK_KIND[x.kind] ?? x.kind), x.by ? h("span", { class: "muted" }, ` · ${x.by}`) : null]),
        x.at ? time(x.at) : h("span", { class: "muted", style: "font-size:12px" }, "旧记录"))))) : null,
    d.handoffs?.length ? h("details", { class: "handoffs" }, h("summary", { class: "section-title", style: "cursor:pointer" }, `交接记录 ${d.handoffs.length}`),
      h("div", { class: "timeline" }, d.handoffs.slice().reverse().map((x) => h("div", { class: "ev-sys" },
        h("span", {}, h("b", {}, x.to === "none" ? (x.code.startsWith("orphan") ? "没人负责" : "—") : `${WAIT_TO[x.to]}${x.to === "agent" || x.to === "hub" ? ` ${x.owner}` : ""}`), " · ", x.reason,
          h("span", { class: "muted" }, ` · ${x.endedAt ? runDur(x.at, x.endedAt) : "进行中"}${x.outcome === "rescued" ? " · 已自动恢复" : x.outcome === "resumed" ? " · 重启后接着推" : ""}`)),
        time(x.at))))) : null,
    h("div", {}, d.runList.length ? [h("div", { class: "section-title" }, `运行记录 ${d.runList.length}`),
      d.runList.map((r) => h("div", { class: "run-row", title: "查看这次运行的调用树和对话记录", onclick: () => { closeDrawer(); location.hash = "#task=" + r.id; } },
        runBadge(r.status), h("span", { class: "who" }, avatar(r.agent), r.agent), r.runtime ? h("span", { class: "muted" }, `${r.runtime} · ${r.model || "默认模型"}`) : null, h("code", { class: "muted" }, r.id),
        r.error ? h("span", { class: "s-failed", style: "font-size:12px" }, short(r.error, 40)) : null, time(r.startedAt)))] : null),
    )),
    fold("props", "属性", h("div", { class: "props" },
      h("label", {}, "状态"), select(statusOptions(), d.status, (v) => set({ status: v })),
      h("label", {}, "负责人"), select(assigneeOptions(), d.assignee ?? "", (v) => set({ assignee: v || null })),
      h("label", {}, "优先级"), select(prioOptions(), d.priority, (v) => set({ priority: Number(v) })),
      h("label", {}, "标签"), h("input", { "data-keep": "1", value: d.labels.join(", "), placeholder: "用逗号分隔", onchange: (e) => set({ labels: e.target.value.split(/[,，]/).map((x) => x.trim()).filter(Boolean) }) }),
      h("label", {}, "父工作项"), select([["", "无"], ...all.filter((x) => !isDesc(x)).map((x) => [x.key, `${x.key} ${short(x.title, 30)}`])], d.parent?.key ?? "", (v) => set({ parent: v || null })),
      h("label", {}, "依赖"), h("div", {},
        d.deps?.length ? h("div", { class: "row", style: "gap:8px;flex-wrap:wrap;margin-bottom:4px" }, d.deps.map((x) =>
          h("a", { class: "link", style: "font-size:12.5px", title: x.title, onclick: () => openIssue(x.key) }, `${x.met ? "✅" : "⏳"} ${x.key} ${short(x.title, 16)}`))) : null,
        h("input", { "data-keep": "1", value: (d.deps ?? []).map((x) => x.key).join(", "), placeholder: "依赖的工作项编号，用逗号分隔，如 S2T-1, S2T-2",
          onchange: (e) => set({ dependsOn: e.target.value.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean) }) }),
        h("div", { class: "help" }, "依赖全部完成（或 PR 合并）后才会开始执行")),
      h("label", {}, "GitHub"), d.github
        ? h("div", { class: "row" }, ghTag(d.github), h("span", { class: "muted", style: "font-size:12.5px" }, `${d.github.state === "closed" ? "已关闭" : "open"} · ${ago(d.github.syncedAt)}同步`),
            h("a", { class: "link", style: "font-size:12.5px", href: d.github.url, target: "_blank", rel: "noopener" }, "在 GitHub 打开"))
        : curProject()?.repo
          ? h("div", { class: "row" }, h("span", { class: "muted", style: "font-size:12.5px" }, "未关联"),
              ["two_way", "push"].includes(curProject().sync.mode) ? h("button", { onclick: () => issuesApi.pushToGithub(d.key).then(() => toast("已在 GitHub 创建 issue", "ok")).catch(fail) }, "创建 GitHub issue") : null)
          : h("span", { class: "muted", style: "font-size:12.5px" }, "项目未绑定仓库"),
      h("label", {}, "Linear"), d.linear
        ? h("div", { class: "row" }, linearTag(d.linear), h("span", { class: "muted", style: "font-size:12.5px" }, `${d.linear.state === "closed" ? "已关闭" : "open"} · ${ago(d.linear.syncedAt)}同步`),
            h("a", { class: "link", style: "font-size:12.5px", href: d.linear.url, target: "_blank", rel: "noopener" }, "在 Linear 打开"),
            (d.linear.creator || d.linear.assignee) ? h("span", { class: "muted", style: "font-size:12.5px" },
              [d.linear.creator ? `创建人 ${d.linear.creator.name}` : null, d.linear.assignee ? `指派人 ${d.linear.assignee.name}` : "未指派"].filter(Boolean).join(" · ")) : null)
        : curProject()?.linear
          ? h("div", { class: "row" }, h("span", { class: "muted", style: "font-size:12.5px" }, "未关联"),
              linearPushable(curProject()) ? h("button", { onclick: () => issuesApi.pushToLinear(d.key).then(() => toast("已在 Linear 创建 issue", "ok")).catch(fail) }, "创建 Linear issue") : null)
          : h("span", { class: "muted", style: "font-size:12.5px" }, "项目未绑定 Linear"))),
    h("div", { class: "section-title" }, `子工作项 ${d.childList.length ? `${d.children.done}/${d.children.total}` : ""}`),
    h("div", {}, d.childList.map((c) => h("div", { class: "sub-row", onclick: () => openIssue(c.key) },
      sicon(c.status), h("span", { class: "ikey" }, c.key), h("span", { class: "t" }, c.title),
      c.activeRuns ? h("span", { class: "live" }, "执行中") : null, avatar(c.assignee)))),
    h("div", { class: "row", style: "margin-top:4px" }, h("a", { class: "link", onclick: () => openCreate({ parent: d.key, assignee: "" }) }, "+ 添加子工作项")),
    h("div", { class: "section-title" }, "动态"),
    h("div", { class: "timeline" }, d.activity.map((c) => c.kind === "system"
      ? h("div", { class: "ev-sys" }, h("span", {}, c.body), time(c.createdAt))
      : h("div", { class: "ev-card " + c.kind },
          h("div", { class: "head" }, avatar(c.author), h("b", {}, c.author), c.kind === "agent" ? h("span", { class: "tag" }, "交付") : c.kind === "lead" ? h("span", { class: "tag" }, "项目负责人") : null, time(c.createdAt)),
          h("div", { class: "text" }, c.body)))),
    h("div", { class: "composer" }, composer, h("div", { class: "row" }, h("button", { onclick: send }, "发送"))),
  );
  if (refocus) {
    const el = $(`#drawer [data-focus-id="${refocus}"]`);
    if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
  }
  if (keepScroll) $("#drawer").scrollTop = keepScroll;
  } finally {
    drawerBusy = false;
    if (drawerDirty) { drawerDirty = false; void renderDrawer(); }
  }
}

// ---------- 新建弹窗 ----------
function openCreate(preset = {}) {
  const f = {};
  f.title = h("input", { class: "title-input", placeholder: "工作项标题" });
  f.desc = h("textarea", { class: "desc", placeholder: "描述背景、要求和验收标准…\n智能体只能看到这里写的内容，越具体越好。" });
  const hint = h("span", { class: "hint" });
  const val = { status: preset.status ?? "", priority: 0, assignee: preset.assignee ?? "", parent: preset.parent ?? "" };
  const upd = () => {
    const st = val.status || (val.assignee ? "todo" : "backlog");
    const go = val.assignee && st === "todo";
    hint.className = "hint" + (go ? " go" : "");
    hint.textContent = go ? `⚡ 创建后 ${val.assignee} 会立即开始执行` : val.assignee ? `进入「${statusOf(st).label}」，不会自动执行` : `进入「${statusOf(st).label}」，指派智能体后才会执行`;
  };
  const submit = async () => {
    const title = f.title.value.trim();
    if (!title) return f.title.focus();
    try {
      const i = await issuesApi.create({ projectId: curProject()?.id, title, description: f.desc.value, status: val.status || undefined, priority: Number(val.priority), assignee: val.assignee || null, parent: val.parent || null, github: val.github, linear: val.linear });
      closeModal();
      toast(`已创建 ${i.key}`, "ok");
    } catch (e) { fail(e); }
  };
  [f.title, f.desc].forEach((el) => el.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit(); }));
  f.title.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) { e.preventDefault(); f.desc.focus(); } });
  const proj = curProject();
  if (!proj) return openNewProject();
  const pushable = proj.repo && ["two_way", "push"].includes(proj.sync.mode);
  val.github = pushable && proj.sync.pushNew;
  val.linear = linearPushable(proj) && proj.linear.pushNew;
  issuesApi.list(proj.id).then((all) => {
    fill($("#modal"), h("div", { class: "modal", onclick: (e) => e.stopPropagation() },
      h("div", { class: "dr-head" }, pbadge(proj), h("span", {}, `${proj.name} · 新建工作项`), preset.parent ? h("span", {}, `· 子项 of ${preset.parent}`) : null),
      f.title, f.desc,
      h("div", { class: "modal-props" },
        select([["", "状态：自动"], ...statusOptions()], val.status, (v) => ((val.status = v), upd())),
        select(assigneeOptions().map(([v, l]) => [v, v ? `负责人：${l}` : "负责人：未指派"]), val.assignee, (v) => ((val.assignee = v), upd())),
        select(prioOptions().map(([v, l]) => [v, `优先级：${l}`]), val.priority, (v) => (val.priority = v)),
        select([["", "父工作项：无"], ...all.map((x) => [x.key, `父：${x.key} ${short(x.title, 18)}`])], val.parent, (v) => (val.parent = v))),
      pushable ? checkboxP(val.github, (on) => (val.github = on), `同时在 GitHub（${proj.repo.fullName}）创建 issue`) : null,
      linearPushable(proj) ? checkboxP(val.linear, (on) => (val.linear = on), `同时在 Linear（${proj.linear.teamName}）创建 issue`) : null,
      h("div", { class: "modal-foot" }, hint, h("button", { onclick: closeModal }, "取消"), h("button", { class: "primary", onclick: submit }, "创建 ⌘↵"))));
    upd();
    $("#modal").classList.add("open"); $("#modal").setAttribute("aria-hidden", "false");
    setTimeout(() => f.title.focus());
  });
}
function closeModal(force) {
  if (force !== true && bd.open && bd.msgs.some((m) => m.role === "me") && !confirm("关闭后这次对话和草稿会丢失，确定关闭？")) return;
  const wasOpen = $("#modal").classList.contains("open");
  bd.open = false;
  $("#modal").classList.remove("open", "builder-wrap");
  $("#modal").setAttribute("aria-hidden", "true");
  fill($("#modal"), );
  if (wasOpen) restoreFocus();
}
$("#modal").addEventListener("click", closeModal);

// ---------- 事件与快捷键 ----------
issuesApi.onChange(() => {
  renderProjectSwitch();
  renderIssuesView();
  if (viewActive("home")) debounce("home", renderHome, 150);
  if (viewActive("project")) debounce("project", renderProjectPage, 200);
  refreshDrawer();
});
$("#drawer").addEventListener("focusout", () => setTimeout(() => {
  if (ui.pendingDrawer && !$("#drawer").contains(document.activeElement)) renderDrawer();
}));
$("#scrim").addEventListener("click", () => { if (qaOpen) closeRun(); if (ui.openKey) closeDrawer(); });
$("#issueSearch").addEventListener("input", (e) => { ui.q = e.target.value; renderIssuesView(); });
$("#showCanceled").addEventListener("change", (e) => { ui.showCanceled = e.target.checked; saveUiPrefs(); renderBoard(); });
$("#newIssueBtn").onclick = () => openCreate();
$("#hotfixBtn").onclick = () => openHotfix();

/** Hotfix：紧急修复，创建后直接进入「进行中」并开始执行 */
function openHotfix(preset = {}) {
  const proj = curProject();
  if (!proj) return openNewProject();
  const title = h("input", { class: "title-input", placeholder: "要紧急修复的问题，如「支付回调超时导致订单卡住」" });
  title.value = preset.title ?? "";
  const desc = h("textarea", { class: "desc", placeholder: "现象、影响范围、复现步骤、期望结果…" }, preset.description ?? "");
  const val = { assignee: "", github: !!proj.repo && ["two_way", "push"].includes(proj.sync.mode), linear: linearPushable(proj) };
  const submit = async () => {
    if (!title.value.trim()) return title.focus();
    try {
      const i = await issuesApi.create({ projectId: proj.id, title: title.value.trim(), description: desc.value, assignee: val.assignee || null, github: val.github, hotfix: true, linear: val.linear });
      closeModal(true);
      toast(`⚡ ${i.key} 已创建，${i.assignee ?? "智能体"} 开始处理`, "err");
    } catch (e) { fail(e); }
  };
  [title, desc].forEach((el) => el.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit(); }));
  fill($("#modal"), h("div", { class: "modal", onclick: (e) => e.stopPropagation() },
    h("div", { class: "dr-head" }, pbadge(proj), h("span", {}, `${proj.name} · `), h("span", { class: "label hot" }, "⚡ HOTFIX")),
    title, desc,
    h("div", { class: "modal-props" },
      select([["", "负责人：按内容自动选择"], ...agentNames().map((n) => [n, `负责人：${n}`])], val.assignee, (v) => (val.assignee = v)),
      val.github ? checkboxP(val.github, (on) => (val.github = on), `同时在 GitHub（${proj.repo.fullName}）创建 issue`) : null,
      linearPushable(proj) ? checkboxP(val.linear, (on) => (val.linear = on), `同时在 Linear（${proj.linear.teamName}）创建 issue`) : null),
    h("div", { class: "modal-foot" }, h("span", { class: "hint go", style: "color:var(--failed)" }, "直接进入「进行中」，紧急优先级，照常走完测试与评审"),
      h("button", { onclick: () => closeModal() }, "取消"), h("button", { class: "primary", style: "background:var(--failed);border-color:var(--failed)", onclick: submit }, "创建并立即开始 ⌘↵"))));
  $("#modal").classList.add("open"); $("#modal").setAttribute("aria-hidden", "false");
  setTimeout(() => title.focus());
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if ($("#modal").classList.contains("open")) closeModal();
    else if (qaOpen) closeRun();
    else if (ui.openKey) closeDrawer();
    return;
  }
  if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (!$("#view-issues").classList.contains("active") || $("#modal").classList.contains("open")) return;
  if (e.key === "c" || e.key === "C") { e.preventDefault(); openCreate(); }
  if (e.key === "/") { e.preventDefault(); $("#issueSearch").focus(); }
});
function renderAssigneeFilter() {
  const el = select([["", "全部负责人"], ["__none", "未指派"], ...agentNames().map((n) => [n, n])], ui.assignee, (v) => { ui.assignee = v; saveUiPrefs(); renderIssuesView(); }, { id: "issueAssignee" });
  $("#issueAssignee").replaceWith(el);
}
function initIssues() {
  renderProjectSwitch();
  renderHome();
  loadRuntimes();
  renderBell();
  renderAssigneeFilter();
  renderBoard();
  const m = /issue=([\w-]+)/.exec(location.hash);
  if (m) openIssue(m[1]);
}

// ---------- 待规划扫描：立即反馈；后台自动应用可开工结论 ----------
const SCAN_VERDICT = { start: ["可以开工", "var(--completed)"], wait: ["等依赖", "var(--running)"], clarify: ["要澄清", "var(--review)"], cancel: ["建议取消", "var(--failed)"] };
/** 上次扫描还算新鲜（结论仍有参考价值）的时长 */
const SCAN_FRESH_MS = 2 * 3600_000;
const scanFresh = (scan) => !!scan && !scan.running && !!scan.doneAt && Date.now() - Date.parse(scan.doneAt) < SCAN_FRESH_MS;
/**
 * 待规划列头的扫描进度：不开弹窗也能看到「扫到第几张」。
 * 正在扫 = 实时进度（点开看明细）；扫完 = 上次结论摘要 + 「扫描」按钮。
 */
function scanHead(scan, n) {
  const open = (e) => { e.preventDefault(); e.stopPropagation(); openBacklogScan({ view: true }); };
  if (scan?.running) {
    const pg = scan.progress;
    return h("a", { class: "slot-chip scan-chip running", onclick: open,
      title: `${scan.agent} 正在逐张判断能不能开工${pg ? `（第 ${Math.min(pg.done + 1, pg.batches)} / ${pg.batches} 批）` : "（排队中）"}；可开工的自动进入待办。点击看明细` },
      h("span", { class: "live" }, ""), h("b", {}, `扫描 ${scan.judged}/${scan.total}`));
  }
  // 刚扫过：显示上次结论的入口（重新扫描在弹窗里），没扫过才显示「扫描」按钮
  if (scanFresh(scan)) return h("a", { class: "slot-chip scan-chip", onclick: open,
    title: `${ago(scan.doneAt)}扫了 ${scan.total} 张：可开工 ${scan.counts.start}（已移到待办 ${scan.moved}）、等依赖 ${scan.counts.wait}、要澄清 ${scan.counts.clarify}、建议取消 ${scan.counts.cancel}${scan.error ? `\n部分没判断出来：${scan.error}` : ""}。点击看明细、重新扫描` },
    h("b", {}, "扫过"), h("span", { class: "muted" }, ago(scan.doneAt)));
  return n ? h("button", { class: "icon-btn", style: "width:auto;padding:0 6px;font-size:11.5px", title: "交给待规划扫描智能体；可开工的自动进入待办", onclick: () => openBacklogScan() }, "扫描") : null;
}
/** 待规划卡片上的扫描标记：这张正在判断，或上次扫描给它的结论（结论原因写在工作项评论里） */
function scanMark(i) {
  if (i.status !== "backlog") return null;
  const scan = issuesApi.backlogScan(i.projectId);
  if (!scan) return null;
  if (scan.running) return scan.progress?.judging?.includes(i.key)
    ? h("div", { class: "iscan now", title: `${scan.agent} 正在判断这张能不能开工` }, h("span", { class: "spin" }), h("b", {}, "正在判断能不能开工"))
    : null;
  const v = scan.verdicts?.[i.key];
  // 扫完之后人又动过这张单：结论可能已经不成立，不再标
  if (!v || v === "start" || !scanFresh(scan) || Date.parse(i.updatedAt) > Date.parse(scan.doneAt)) return null;
  return h("div", { class: "iscan", title: `${ago(scan.doneAt)}的待规划扫描结论：${SCAN_VERDICT[v][0]}，原因见工作项评论` },
    h("span", {}, "扫描结论"), h("b", { style: `color:${SCAN_VERDICT[v][1]}` }, SCAN_VERDICT[v][0]));
}
/** opts.view = true：只看进度 / 上次结论，不发起新扫描（列头的进度徽标用） */
async function openBacklogScan(opts = {}) {
  const proj = curProject();
  if (!proj) return;
  const box = h("div", { class: "modal", style: "max-width:760px", onclick: (e) => e.stopPropagation() });
  const modal = $("#modal"); fill(modal, box); modal.classList.add("open"); modal.setAttribute("aria-hidden", "false");
  const close = () => h("button", { onclick: () => closeModal() }, "关闭");
  fill(box, h("b", { role: "status" }, opts.view ? "正在读取扫描进度…" : "正在提交待规划扫描…"), close());
  const error = (e) => { if (box.isConnected) fill(box, h("p", { class: "err-text", role: "alert" }, `无法读取扫描：${e.message}`), h("button", { onclick: () => openBacklogScan(opts) }, "重试"), close()); };
  let scan;
  // 只看进度时读现成结果；结果已经没了（服务重启过）就当作重新扫描
  try { scan = opts.view ? await rpc("work.backlogScan", proj.id) ?? await rpc("work.scanBacklog", proj.id) : await rpc("work.scanBacklog", proj.id); } catch (e) { error(e); return; }
  const render = () => {
    if (!box.isConnected) return;
    const groups = ["start", "wait", "clarify", "cancel"].map((v) => [v, scan.items.filter((x) => x.verdict === v)]);
    const row = (it) => h("div", { style: "display:flex;gap:8px;align-items:flex-start;padding:6px 0;border-top:1px solid var(--border)" },
      h("div", { style: "flex:1;min-width:0" },
        h("div", {}, h("a", { href: `#issue=${it.key}`, onclick: () => closeModal() }, it.key), " ", it.title),
        h("div", { class: "muted", style: "font-size:12px" }, it.reason, it.waitFor?.length ? `（等 ${it.waitFor.join("、")}）` : "")),
      it.moved ? h("small", {}, "已移到待办") : null);
    // 进度：已判断几张 / 共几张、第几批、此刻在看哪些单；结果随每批回来逐步出现
    const judged = scan.items.length, pg = scan.progress;
    const pct = scan.total ? Math.round((100 * judged) / scan.total) : 100;
    const counts = groups.filter(([, l]) => l.length).map(([v, l]) => h("span", { style: `color:${SCAN_VERDICT[v][1]};margin-right:10px` }, `${SCAN_VERDICT[v][0]} ${l.length}`));
    fill(box,
      h("div", { class: "dr-head" }, pbadge(proj), h("span", {}, `${proj.name} · 扫描待规划`)),
      h("div", { class: "scan-progress" },
        h("div", { class: "scan-progress-top" },
          h("b", {}, scan.running ? `正在判断 ${judged} / ${scan.total}` : `已完成 · ${scan.total} 张`),
          h("span", { class: "muted" }, scan.running ? (pg ? `第 ${Math.min(pg.done + 1, pg.batches)} / ${pg.batches} 批 · 关闭窗口不影响扫描` : "排队中") : `${ago(scan.doneAt ?? scan.at)} · 已移到待办 ${scan.items.filter((i) => i.moved).length} 张`)),
        h("div", { class: `scan-bar${scan.running ? " live" : ""}` }, h("i", { style: `width:${pct}%` })),
        counts.length ? h("div", { class: "scan-counts" }, counts) : null,
        scan.running && pg?.judging?.length ? h("div", { class: "muted scan-judging" }, `${scan.agent} 正在看：`, ...pg.judging.map((k) => h("a", { href: `#issue=${k}`, onclick: () => closeModal() }, k))) : null),
      scan.error ? h("p", { style: "color:var(--failed);font-size:12.5px" }, `部分没判断出来：${scan.error}`) : null,
      judged ? h("div", { style: "max-height:56vh;overflow:auto" },
        ...groups.filter(([, l]) => l.length).map(([v, l]) => h("div", { style: "margin-top:10px" },
          h("div", { style: "font-weight:600" }, h("span", { style: `color:${SCAN_VERDICT[v][1]}` }, SCAN_VERDICT[v][0]), ` ${l.length} 张`), ...l.map(row))),
        !scan.running ? h("p", { class: "muted", style: "font-size:12px;margin-top:10px" }, "可以开工的已自动移到待办；其余不改状态，原因写在各工作项的评论里。") : null) : null,
      h("div", { class: "modal-foot" },
        h("button", { disabled: scan.running, onclick: () => openBacklogScan() }, "重新扫描"), close()));
    if (scan.running) setTimeout(async () => { if (!box.isConnected) return; try { scan = await rpc("work.backlogScan", proj.id); if (!scan) throw Error("扫描已中断，请重新扫描"); render(); } catch (e) { error(e); } }, 2000);
    else refreshState().catch(fail);
  };
  render();
}
