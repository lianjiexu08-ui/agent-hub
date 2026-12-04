// ======================= 目标：一次拆分计划建出来的一组工作项（docs/frontend-redesign.md） =======================
/** 目标页的子选择：null = 列表，否则是正在看的目标 id */
const gv = { id: null, detail: null, loading: false };
const projectAnalysisTools = import('./analysis-tree.js');

const fmtMins = (m) => (m >= 2880 ? `${(m / 1440).toFixed(1)} 天` : m >= 90 ? `${(m / 60).toFixed(1)} 小时` : `${Math.max(0, Math.round(m))} 分钟`);
const GOAL_STATUS = { active: ["进行中", "run"], done: ["已完成", "ok"], paused: ["已暂停", "warn"], canceled: ["已取消", "muted"] };

/** 一条进度条：做完几张 / 共几张 */
const goalBar = (g) => h("span", { class: "goal-bar", title: `${g.done}/${g.total} 张已合并` }, h("i", { style: `width:${g.total ? Math.round((g.done / g.total) * 100) : 0}%` }));

/** 目标卡片：首页「进行中的目标」和目标列表共用 */
function goalCard(g) {
  const proj = issuesApi.project(g.projectId);
  const [label, tone] = GOAL_STATUS[g.status] ?? [g.status, ""];
  return h("div", { class: "goal-card", onclick: () => openGoal(g.id) },
    h("div", { class: "goal-t" }, g.source === "parent" ? h("span", { class: "ikey", title: "按父单归出来的：父单和它的子单" }, g.parentKey) : proj ? h("span", { class: "ikey" }, proj.key) : null, h("b", {}, g.title)),
    h("div", { class: "goal-p" }, goalBar(g),
      h("span", {}, g.status === "done" ? `${g.total} 张全部完成` : `${g.batches > 1 ? `第 ${g.batch} 批 · ` : ""}${g.done}/${g.total} 张已合并${g.running ? ` · ${g.running} 张在做` : ""}`)),
    h("div", { class: "goal-m" },
      h("span", { class: "tone-" + tone }, label),
      h("span", {}, usd(g.cost)),
      g.minutes ? h("span", {}, `已用 ${fmtMins(g.minutes)}`) : h("span", { class: "muted" }, g.running || g.done ? "刚开始" : "还没开始"),
      g.checks?.total ? h("span", { title: "验收标准逐条检查通过的条数" }, `标准 ${g.checks.pass}/${g.checks.total}`) : null),
    g.needYou?.length ? h("div", { class: "goal-need" }, g.needYou.map((x) => h("div", {}, `⚠ ${x.key} 在等你：${x.reason}`))) : null);
}

/** 要你处理：服务端的收件箱（卡住、失败、最终验收）和交接记录里在等人的，按工作项去重 */
function inboxItems() {
  const out = new Map();
  const issues = new Map(S.issues.map((i) => [i.key, i]));
  for (const w of S.waiting ?? []) {
    const i = issues.get(w.key);
    if (!i || (i.wait && !deliveryState(i).human) || ["done", "canceled"].includes(i.status)) continue;
    out.set(w.key, { key: w.key, title: w.title, text: i.humanBlock?.summary ?? (i.wait ? deliveryState(i).text : w.reason), since: w.since, kind: i.wait?.code ?? w.code, category: i.humanBlock?.kind });
  }
  for (const a of S.attention ?? []) if (!out.has(a.issue.key) && deliveryState(a.issue).human) out.set(a.issue.key, { key: a.issue.key, title: a.issue.title, text: a.text ?? deliveryState(a.issue).text, since: null, kind: a.kind, category: a.category ?? a.issue.humanBlock?.kind });
  return [...out.values()].sort((a, b) => String(a.since ?? "9").localeCompare(String(b.since ?? "9")));
}
const inboxAction = (x) => x.category === "clarify" ? "去澄清" : x.category === "authorize" ? "去授权" : x.category === "platform" ? "看诊断" : x.kind === "human-block" ? "介入处理" : x.kind === "merge" ? "去合并" : ["review", "accept"].includes(x.kind) ? "去验收" : "去处理";

function openGoal(id) {
  gv.id = id;
  gv.detail = null;
  history.replaceState(null, "", "#goal=" + id);
  showView("goals");
}

/** 全项目只读分析：蓝图与正式 Goal 分离，确认前不改工作项。 */
function projectBlueprint(tools) {
  const projects = issuesApi.projects();
  const project = projects.find(p => p.key === goalDraft.project) ?? (curProject()?.repo ? curProject() : projects.find(p => p.repo) ?? projects[0]);
  if (!project) return null;
  const analysis = (S.projectAnalyses ?? []).find(a => a.projectId === project.id);
  const all = S.issues.filter(i => i.projectId === project.id && !["done", "canceled"].includes(i.status));
  const byId = new Map(all.map(i => [i.id, i]));
  const run = async () => {
    try { await rpc("work.analyzeProject", project.id); await refreshState(); }
    catch (e) { fail(e); }
  };
  const apply = async () => {
    if (!analysis || analysis.status !== "done" || analysis.appliedAt) return;
    if (!confirm(`应用这份蓝图？将创建 ${analysis.goals.length} 个正式目标并关联现有 Issue。不复制工作项、不改变状态、不自动开工；未归组和疑似重复项不会被取消。`)) return;
    try {
      const out = await rpc("work.applyProjectAnalysis", project.id, analysis.id);
      toast(`已应用为 ${out.goalIds.length} 个目标，可在下方查看`, "ok"); await refreshState();
    } catch (e) { fail(e); }
  };
  const head = h("div", { class: "blueprint-head" },
    h("div", {}, h("span", { class: "eyebrow" }, "PROJECT BLUEPRINT"), h("h3", {}, "项目蓝图"),
      h("p", {}, `${project.name} · ${all.length} 张未完成工作项。分析目标、依赖与顺序，不会修改任何 Issue。`)),
    h("div", { class: "blueprint-actions" },
      analysis?.status === "done" ? h("button", { class: "primary", disabled: !!analysis.appliedAt, onclick: apply }, analysis.appliedAt ? `已应用 ${analysis.goals.length} 个目标` : `应用为 ${analysis.goals.length} 个目标`) : null,
      h("button", { class: analysis?.status === "running" ? "secondary" : "", disabled: analysis?.status === "running", onclick: run }, analysis?.status === "running" ? "正在分析…" : analysis ? "重新分析" : "分析整个项目")));
  if (!analysis) return h("section", { class: "center-block blueprint-shell" }, head);
  if (analysis.status === "running") return h("section", { class: "center-block blueprint-shell" }, head,
    h("div", { class: "blueprint-state", role: "status" }, h("span", { class: "spin" }), `正在让规划智能体阅读项目并梳理 ${all.length} 张工作项…`, h("small", {}, `开始于 ${ago(analysis.startedAt)}`)));
  if (analysis.status === "failed") return h("section", { class: "center-block blueprint-shell" }, head,
    h("div", { class: "blueprint-state error", role: "alert" }, h("b", {}, "本次分析未完成"), h("p", {}, analysis.error), "修正模型或项目配置后，可点右上角重新分析。"));
  const stats = tools.analysisStats(analysis, all);
  const goalById = new Map(analysis.goals.map(g => [g.id, g]));
  return h("section", { class: "center-block blueprint-shell" }, head,
    h("div", { class: "blueprint-stats" },
      h("span", {}, h("b", {}, stats.goals), " 个目标"), h("span", {}, h("b", {}, stats.issues), " 张工作项"),
      h("span", {}, h("b", {}, stats.done), " 已完成"), h("small", {}, `${analysis.agent ?? "planner"} · ${ago(analysis.doneAt)}`)),
    analysis.summary ? h("p", { class: "blueprint-summary" }, analysis.summary) : null,
    h("div", { class: "blueprint-goals" }, analysis.goals.map(g => h("article", { class: "blueprint-goal", "data-goal-id": g.id },
      h("div", { class: "blueprint-order" }, String(g.order).padStart(2, "0")),
      h("div", { class: "blueprint-goal-body" },
        h("div", { class: "blueprint-goal-title" }, h("h4", {}, g.title), h("span", { class: "tag" }, `${g.issueIds.length} 项`)),
        g.reason ? h("p", { class: "blueprint-reason" }, g.reason) : null,
        g.dependsOn.length ? h("div", { class: "blueprint-deps" }, "前置：", g.dependsOn.map(id => h("span", { class: "tag" }, goalById.get(id)?.title ?? id))) : null,
        h("div", { class: "blueprint-tree" }, tools.analysisTree(g, all).map(node => {
          const i = node.issue;
          const done = i.status === "done" || i.pr?.state === "merged" || i.leadAccepted;
          return h("button", { class: `blueprint-issue${done ? " done" : ""}`, style: `--tree-depth:${node.depth}`, onclick: () => { location.hash = "#issue=" + i.key; } },
            h("span", { class: "tree-state", "aria-label": statusOf(i.status).label }, done ? "✓" : i.status === "in_progress" ? "◐" : "○"),
            h("span", { class: "ikey" }, i.key), h("span", { class: "tree-title" }, i.title), h("span", { class: "tree-status" }, statusOf(i.status).label));
        })))))),
    analysis.unassigned.length ? h("details", { class: "blueprint-notes" }, h("summary", {}, `未归组 ${analysis.unassigned.length} 张`),
      analysis.unassigned.map(x => h("div", { class: "blueprint-note" }, h("a", { class: "link", onclick: () => { location.hash = "#issue=" + byId.get(x.issueId)?.key; } }, byId.get(x.issueId)?.key ?? x.issueId), " ", x.reason))) : null,
    analysis.duplicates.length ? h("details", { class: "blueprint-notes warning" }, h("summary", {}, `疑似重复 ${analysis.duplicates.length} 组`),
      analysis.duplicates.map(d => h("div", { class: "blueprint-note" }, d.issueIds.map(id => byId.get(id)?.key ?? id).join(" ↔ "), "：", d.reason))) : null);
}

async function renderGoals() {
  if (!viewActive("goals")) return;
  const page = $("#goalsPage");
  if (gv.id) return renderGoalDetail(page);
  const goals = await rpc("work.goals", "", { all: true }).catch(() => S.goals ?? []);
  if (gv.id || !viewActive("goals") || holdWhileEditing(page, renderGoals)) return;
  const analysisTools = await projectAnalysisTools;
  const pending = S.pendingPlans ?? [];
  const failures = (S.butler ?? []).filter((m) => m.breakdownError).slice(-3).reverse();
  const group = (label, list, hint) => list.length ? h("div", { class: "center-block" }, h("div", { class: "bh" }, label, h("span", { class: "muted" }, hint ?? `${list.length} 个`)),
    h("div", { class: "goal-grid" }, list.map(goalCard))) : null;
  const plans = goals.filter((g) => g.source !== "parent"), parents = goals.filter((g) => g.source === "parent");
  // 有人在等的、还在做的排前面
  const byNeed = (a, b) => (b.needYou?.length ?? 0) - (a.needYou?.length ?? 0) || (b.running ?? 0) - (a.running ?? 0) || (a.done / (a.total || 1)) - (b.done / (b.total || 1));
  fill(page,
    h("div", { class: "center-head" }, h("h2", {}, "目标"), h("span", { class: "muted" }, "一个目标拆成能并行的几张单，在这里看整体进度"), demoFlag()),
    newGoalBox(),
    projectBlueprint(analysisTools),
    (S.breakdownProgress ?? []).map((p) => h("div", { class: "panel-box goal-notice", role: "status" }, h("b", {}, "正在生成计划"), ` ${issuesApi.project(p.projectId)?.key ?? ""} · ${p.goal}`)),
    pending.length ? h("section", { class: "center-block" }, h("div", { class: "bh" }, `待确认计划 · ${pending.length}`), pending.map((m) => h("div", { class: "goal-plan" }, h("strong", {}, m.card.breakdown?.goal || issuesApi.project(m.card.projectId)?.name || "工作项计划"), planCard(m)))) : null,
    failures.length ? h("details", { class: "goal-notice" }, h("summary", {}, "最近未成功的拆单"), failures.map((m) => h("p", {}, `${m.breakdownError.goal}：${m.text}`))) : null,
    plans.length ? [
      group("进行中", plans.filter((g) => g.status === "active").sort(byNeed)),
      group("已暂停", plans.filter((g) => g.status === "paused")),
      group("已完成", plans.filter((g) => g.status === "done")),
      group("已取消", plans.filter((g) => g.status === "canceled")),
    ] : null,
    parents.length ? [
      group("按父单归的 · 进行中", parents.filter((g) => g.status !== "done").sort(byNeed), "父单和它的子单；Linear 上建的大需求会在这里"),
      group("按父单归的 · 已完成", parents.filter((g) => g.status === "done")),
    ] : null,
    !goals.length ? h("div", { class: "empty", style: "padding:24px" }, "还没有目标。在上面写一个目标交给拆单智能体，或者在 Linear 上建父单和子单，都会出现在这里。") : null);
}

/** 自动刷新目标列表时保留输入和项目选择。 */
const goalDraft = { text: "", project: "", sending: false };
function newGoalBox() {
  const repos = issuesApi.projects().filter((p) => p.repo);
  if (!repos.length) return h("div", { class: "panel-box goal-notice" }, "绑定项目仓库后，即可在这里生成拆分计划。");
  const sel = select(repos.map((p) => [p.key, `${p.key} · ${p.name}`]), (repos.find((p) => p.key === goalDraft.project) ?? (curProject()?.repo ? curProject() : repos[0])).key, (v) => { goalDraft.project = v; }, { style: "max-width:220px" });
  const ta = h("textarea", { rows: 3, placeholder: "要达成什么、范围和约束、怎么算做完。拆单智能体看不到别的对话，写完整一些", style: "width:100%" });
  ta.value = goalDraft.text;
  ta.oninput = () => { goalDraft.text = ta.value; };
  const btn = h("button", { class: "primary", onclick: async () => {
    if (goalDraft.sending) return;
    const goal = ta.value.trim();
    if (goal.length < 10) return toast("目标写得太短了，至少说清楚要做什么、怎么算做完", "err");
    goalDraft.sending = btn.disabled = true;
    try { await rpc("assistant.breakdown", sel.value, goal); ta.value = goalDraft.text = ""; toast("已开始拆单，计划将在本页出现", "ok"); await refreshState(); }
    catch (e) { fail(e); } finally { goalDraft.sending = btn.disabled = false; }
  } }, "生成拆分计划");
  return h("div", { class: "center-block new-goal" },
    h("div", { class: "bh" }, "新目标", h("span", { class: "muted" }, "写下预期结果，在本页确认拆分计划，再跟踪每一批的交付。")),
    h("div", { class: "panel-box", style: "padding:10px 12px;display:flex;flex-direction:column;gap:8px" }, ta, h("div", { class: "row", style: "gap:8px;flex-wrap:wrap" }, sel, btn)));
}

async function renderGoalDetail(page) {
  const id = gv.id;
  let d;
  try { d = await rpc("work.goal", id); } catch (e) { fill(page, h("div", { class: "empty", style: "padding:40px" }, `打不开这个目标：${e.message}`), h("button", { onclick: () => { gv.id = null; setHash("goals"); renderGoals(); } }, "返回目标列表")); return; }
  if (gv.id !== id || !viewActive("goals")) return;
  gv.detail = d;
  const proj = issuesApi.project(d.projectId);
  const [label, tone] = GOAL_STATUS[d.status] ?? [d.status, ""];
  const setState = (st, msg) => rpc("work.setGoalState", d.id, st).then(() => { toast(msg, "ok"); renderGoals(); }).catch(fail);
  const row = (i) => {
    const merged = i.pr?.state === "merged" || i.status === "done" || i.leadAccepted;
    const icon = i.status === "canceled" ? "–" : merged && (!i.wait || i.wait.to === "none" && !i.wait.code?.startsWith("orphan")) ? "✓" : i.wait?.to === "human" ? "⚠" : i.status === "in_progress" ? "◐" : "○";
    const state = deliveryState(S.issues.find((x) => x.id === i.id) ?? i);
    const now = (state.human ? "需要你处理：" : "") + state.text;
    return h("div", { class: "goal-row" + (i.wait?.to === "human" ? " need" : ""), onclick: () => { location.hash = "#issue=" + i.key; } },
      h("span", { class: "gi" }, state.human ? "⚠" : icon), h("span", { class: "ikey" }, i.key), h("span", { class: "gt" }, i.title),
      h("span", { class: "gs", title: now }, now),
      i.checks?.total ? h("span", { class: "tag", title: "验收标准逐条检查通过的条数" }, `${i.checks.pass}/${i.checks.total}`) : null,
      h("span", { class: "muted gc" }, usd(i.cost ?? 0)));
  };
  const head = d.status === "done"
    ? `全部完成 · ${d.total} 张 · ${usd(d.cost)} · ${fmtMins(d.minutes)}${d.firstPass != null ? ` · 一次通过 ${Math.round(d.firstPass * 100)}%` : ""}${d.conflicts ? ` · 冲突 ${d.conflicts} 次` : ""}`
    : `${label}${d.batches > 1 ? ` · 第 ${d.batch} 批 / 共 ${d.batches} 批` : ""} · ${d.done}/${d.total} 张已合并 · ${usd(d.cost)}${d.minutes ? ` · 已用 ${fmtMins(d.minutes)}` : ""}${d.checks?.total ? ` · 标准 ${d.checks.pass}/${d.checks.total}` : ""}`;
  const files = (d.files ?? []).filter((f) => f.changed.length || f.planned.length);
  fill(page,
    h("div", { class: "goal-head" },
      h("a", { class: "link", onclick: () => { gv.id = null; setHash("goals"); renderGoals(); } }, "← 目标"),
      h("h2", {}, proj ? h("span", { class: "ikey", style: "margin-right:8px" }, proj.key) : null, d.title),
      h("div", { class: "goal-sum tone-" + tone }, head),
      d.source === "parent" ? h("div", { class: "muted", style: "font-size:13px" }, "按父单归出来的：", h("a", { class: "link", onclick: () => { location.hash = "#issue=" + d.parentKey; } }, `打开父单 ${d.parentKey}`), "。不能整体暂停或取消，需要时对父单或子单单独操作") : null,
      d.source === "analysis" ? h("div", { class: "muted", style: "font-size:13px" }, `由项目蓝图应用${d.position ? ` · 顺序 ${d.position}` : ""}${d.dependsOn?.length ? ` · 前置：${d.dependsOn.map(id => S.goals.find(g => g.id === id)?.title ?? id).join("、")}` : ""}`) : null,
      d.source === "parent" ? null : h("div", { class: "row", style: "gap:8px;flex-wrap:wrap" },
        d.state === "active" && d.status !== "done" ? h("button", { onclick: () => setState("paused", "已暂停：进行中的单会做完，不再开始新单") }, "暂停") : null,
        d.state === "paused" ? h("button", { class: "primary", onclick: () => setState("active", "已继续") }, "继续") : null,
        d.status !== "done" && d.state !== "canceled" ? h("button", { onclick: () => { if (confirm("取消这个目标？还没开始的单都会取消，进行中的不受影响。")) setState("canceled", "已取消"); } }, "取消目标") : null),
      d.text ? h("details", { class: "goal-text" }, h("summary", {}, "目标原文"), mdEl(d.text)) : null),
    d.batchesDetail.map((l, n) => h("div", { class: "center-block" },
      h("div", { class: "bh" }, d.batchesDetail.length > 1 ? `第 ${n + 1} 批` : "工作项",
        h("span", { class: "muted" }, l.every((i) => i.pr?.state === "merged" || i.status === "done" || i.status === "canceled") ? "本批已合并或结束" : n === 0 ? "同时开始" : `等第 ${n} 批里依赖的单合并后开始`)),
      h("div", { class: "panel-box" }, l.map(row)))),
    files.length ? h("div", { class: "center-block" }, h("div", { class: "bh" }, "文件", h("span", { class: "muted" }, "计划改的和实际改的；范围外的改动、同一批两张单撞同一个文件会标出来")),
      h("div", { class: "panel-box" }, files.slice(0, 80).map((f) => h("div", { class: "goal-file" + (f.clash ? " clash" : f.outOfScope.length ? " out" : "") },
        h("code", {}, f.file),
        h("span", { class: "muted" }, [f.planned.length ? `计划：${f.planned.join("、")}` : "", f.changed.length ? `实际：${f.changed.join("、")}` : ""].filter(Boolean).join(" · ")),
        f.clash ? h("span", { class: "tag warn" }, "同时改了") : f.outOfScope.length ? h("span", { class: "tag warn", title: "不在拆单时定的范围里" }, `范围外：${f.outOfScope.join("、")}`) : null)))) : null);
}
issuesApi.onChange(() => { if (viewActive("goals")) debounce("goals", renderGoals, 400); });
