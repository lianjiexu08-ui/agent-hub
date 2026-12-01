// ======================= 目标：一次拆分计划建出来的一组工作项（docs/frontend-redesign.md） =======================
/** 目标页的子选择：null = 列表，否则是正在看的目标 id */
const gv = { id: null, detail: null, loading: false };

const fmtMins = (m) => (m >= 90 ? `${(m / 60).toFixed(1)} 小时` : `${Math.max(0, Math.round(m))} 分钟`);
const GOAL_STATUS = { active: ["进行中", "run"], done: ["已完成", "ok"], paused: ["已暂停", "warn"], canceled: ["已取消", "muted"] };

/** 一条进度条：做完几张 / 共几张 */
const goalBar = (g) => h("span", { class: "goal-bar", title: `${g.done}/${g.total} 张已合并` }, h("i", { style: `width:${g.total ? Math.round((g.done / g.total) * 100) : 0}%` }));

/** 目标卡片：首页「进行中的目标」和目标列表共用 */
function goalCard(g) {
  const proj = issuesApi.project(g.projectId);
  const [label, tone] = GOAL_STATUS[g.status] ?? [g.status, ""];
  return h("div", { class: "goal-card", onclick: () => openGoal(g.id) },
    h("div", { class: "goal-t" }, proj ? h("span", { class: "ikey" }, proj.key) : null, h("b", {}, g.title)),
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
  for (const w of S.waiting ?? []) out.set(w.key, { key: w.key, title: w.title, text: w.reason, since: w.since, kind: w.code });
  for (const a of S.attention ?? []) if (!out.has(a.issue.key)) out.set(a.issue.key, { key: a.issue.key, title: a.issue.title, text: a.text, since: null, kind: a.kind });
  return [...out.values()].sort((a, b) => String(a.since ?? "9").localeCompare(String(b.since ?? "9")));
}
const inboxAction = (x) => (x.kind === "review" || x.kind === "accept" || x.kind === "merge" ? "去验收" : "去处理");

function openGoal(id) {
  gv.id = id;
  gv.detail = null;
  history.replaceState(null, "", "#goal=" + id);
  showView("goals");
}

async function renderGoals() {
  if (!viewActive("goals")) return;
  const page = $("#goalsPage");
  if (gv.id) return renderGoalDetail(page);
  const goals = await rpc("work.goals", "", { all: true }).catch(() => S.goals ?? []);
  const group = (label, list, hint) => list.length ? h("div", { class: "center-block" }, h("div", { class: "bh" }, label, h("span", { class: "muted" }, hint ?? `${list.length} 个`)),
    h("div", { class: "goal-grid" }, list.map(goalCard))) : null;
  fill(page,
    h("div", { class: "center-head" }, h("h2", {}, "目标"), h("span", { class: "muted" }, "在首页和管家说一个目标，它会读代码拆成能并行的单；确认后在这里看整体进度"), demoFlag()),
    goals.length ? [
      group("进行中", goals.filter((g) => g.status === "active")),
      group("已暂停", goals.filter((g) => g.status === "paused")),
      group("已完成", goals.filter((g) => g.status === "done")),
      group("已取消", goals.filter((g) => g.status === "canceled")),
    ] : h("div", { class: "empty", style: "padding:40px" }, "还没有目标。在首页和管家说说你想做什么，确认拆分计划后会出现在这里。"));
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
    const icon = i.status === "canceled" ? "–" : merged ? "✓" : i.wait?.to === "human" ? "⚠" : i.status === "in_progress" ? "◐" : "○";
    const now = i.status === "canceled" ? "已取消" : merged ? (i.status === "done" ? "已完成" : "已合并") : i.wait?.to === "human" ? `在等你：${i.wait.reason}` : i.live?.text ?? i.wait?.reason ?? statusOf(i.status).label;
    return h("div", { class: "goal-row" + (i.wait?.to === "human" ? " need" : ""), onclick: () => { location.hash = "#issue=" + i.key; } },
      h("span", { class: "gi" }, icon), h("span", { class: "ikey" }, i.key), h("span", { class: "gt" }, i.title),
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
      h("div", { class: "row", style: "gap:8px;flex-wrap:wrap" },
        d.state === "active" && d.status !== "done" ? h("button", { onclick: () => setState("paused", "已暂停：进行中的单会做完，不再开始新单") }, "暂停") : null,
        d.state === "paused" ? h("button", { class: "primary", onclick: () => setState("active", "已继续") }, "继续") : null,
        d.status !== "done" && d.state !== "canceled" ? h("button", { onclick: () => { if (confirm("取消这个目标？还没开始的单都会取消，进行中的不受影响。")) setState("canceled", "已取消"); } }, "取消目标") : null),
      d.text ? h("details", { class: "goal-text" }, h("summary", {}, "目标原文"), mdEl(d.text)) : null),
    d.batchesDetail.map((l, n) => h("div", { class: "center-block" },
      h("div", { class: "bh" }, d.batchesDetail.length > 1 ? `第 ${n + 1} 批` : "工作项",
        h("span", { class: "muted" }, l.every((i) => i.pr?.state === "merged" || i.status === "done" || i.status === "canceled") ? "全部完成 ✓" : n === 0 ? "同时开始" : `等第 ${n} 批里依赖的单合并后开始`)),
      h("div", { class: "panel-box" }, l.map(row)))),
    files.length ? h("div", { class: "center-block" }, h("div", { class: "bh" }, "文件", h("span", { class: "muted" }, "计划改的和实际改的；范围外的改动、同一批两张单撞同一个文件会标出来")),
      h("div", { class: "panel-box" }, files.slice(0, 80).map((f) => h("div", { class: "goal-file" + (f.clash ? " clash" : f.outOfScope.length ? " out" : "") },
        h("code", {}, f.file),
        h("span", { class: "muted" }, [f.planned.length ? `计划：${f.planned.join("、")}` : "", f.changed.length ? `实际：${f.changed.join("、")}` : ""].filter(Boolean).join(" · ")),
        f.clash ? h("span", { class: "tag warn" }, "同时改了") : f.outOfScope.length ? h("span", { class: "tag warn", title: "不在拆单时定的范围里" }, `范围外：${f.outOfScope.join("、")}`) : null)))) : null);
}
issuesApi.onChange(() => { if (viewActive("goals")) debounce("goals", renderGoals, 400); });
