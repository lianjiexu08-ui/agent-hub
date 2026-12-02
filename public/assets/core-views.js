// ======================= 通用：视图切换 =======================
const VIEW_TITLES = { home: "首页", host: "服务器状态", goals: "目标", issues: "工作项", center: "运行诊断", testing: "验收", automation: "自动化", insights: "洞察", tasks: "调用记录", bus: "总线消息", config: "智能体与工具", project: "项目设置", settings: "设置" };
/** 把视图与子选择写进地址栏；刷新后 route() 据此恢复 */
function setHash(view, params = {}) {
  const q = new URLSearchParams({ view });
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") q.set(k, String(v));
  const next = "#" + q.toString();
  if (location.hash !== next) history.replaceState(null, "", next);
}

/** 当前视图的子选择，供 showView 写回地址栏 */
function hashParamsOf(v) {
  if (v === "settings") return { tab: sg.tab };
  if (v === "config") return { studio: st.sel.kind, sel: st.sel.id };
  return {};
}

const SECTION_NAV = {
  insights: { insights: "洞察", center: "运行诊断", testing: "验收", host: "服务器状态" },
  settings: { settings: "平台设置", project: "项目设置", config: "智能体与工具" },
};
let diagnosticPane = "flow";
function showView(v, pane = "flow") {
  // 接受旧入口，但只挂载一份视图，保留原来的数据、编辑器和事件处理。
  if (v === "tasks" || v === "bus") { pane = v; v = "center"; }
  if (v === "automation") { sg.tab = "automation"; v = "settings"; }
  const section = v;
  const navV = Object.keys(SECTION_NAV).find((k) => Object.hasOwn(SECTION_NAV[k], section)) ?? v;
  const local = $("#sectionNav");
  const pages = SECTION_NAV[navV];
  local.hidden = !pages;
  if (pages && local.dataset.group !== navV) {
    local.dataset.group = navV;
    fill(local, Object.entries(pages).map(([key, label]) => h("a", { href: `#view=${key}`, "data-section": key }, label)));
  }
  for (const a of local.children) {
    if (a.dataset.section === section) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
  document.querySelectorAll(".sidebar nav button").forEach((x) => {
    const on = x.dataset.view === navV;
    x.classList.toggle("active", on);
    if (on) x.setAttribute("aria-current", v === navV ? "page" : "location"); else x.removeAttribute("aria-current");
  });
  document.querySelectorAll(".view").forEach((x) => x.classList.toggle("active", x.id === "view-" + v));
  if (v === "center") {
    diagnosticPane = ["tasks", "bus"].includes(pane) ? pane : "flow";
    $("#center").hidden = diagnosticPane !== "flow";
    for (const key of ["tasks", "bus"]) $("#diag-" + key).hidden = diagnosticPane !== key;
    for (const a of document.querySelectorAll(".diag-nav a")) {
      if (a.dataset.pane === diagnosticPane) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    }
    setHash(v, { pane: diagnosticPane === "flow" ? null : diagnosticPane });
  }
  else if (v === "goals" && gv.id) history.replaceState(null, "", "#goal=" + gv.id);
  else if (v !== "issues" || !ui.openKey) setHash(v, hashParamsOf(v));
  if (v === "host") openHostHealth(); else stopHostHealth();
  if (v === "home") renderHome();
  if (v === "goals") renderGoals();
  if (v === "issues") renderBoard();
  if (v === "center") {
    if (diagnosticPane === "flow") renderCenter();
    else if (diagnosticPane === "bus") loadTopics();
    else loadRoots();
  }
  if (v === "config") loadConfig();
  if (v === "project") renderProjectPage();
  if (v === "settings") { renderSettings(); if (!rtState.data) loadRuntimes().then(() => viewActive("settings") && renderSettings()); }
  if (v === "insights") renderInsights();
  if (v === "testing") renderTesting();
  document.title = `${VIEW_TITLES[v] ?? ""}${VIEW_TITLES[v] ? " · " : ""}Agent Hub`;
}
const GH_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>';
const ghIcon = () => { const e = h("span", { class: "ghi" }); e.innerHTML = GH_ICON; return e; };
const ghTag = (g) => g ? h("span", { class: "gh" + (g.state === "closed" ? " closed" : ""), title: `GitHub ${g.repo ?? ""} #${g.number}（${g.state === "closed" ? "已关闭" : "open"}）` }, ghIcon(), `#${g.number}`) : null;
/** 轻量 Markdown：先整体转义再按行处理，避免把模型输出当 HTML 执行。只覆盖常用语法。 */
function mdHtml(src) {
  const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const inline = (t) => esc(t)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const lines = String(src ?? "").split("\n");
  const out = [];
  let list = null;
  let i = 0;
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  const blockStart = /^\s*(```|#{1,4}\s|>\s?|[-*+]\s|\d+[.)]\s)/;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*```/);
    if (fence) {
      closeList();
      const body = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { closeList(); i++; continue; }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) { closeList(); const n = heading[1].length; out.push(`<h${n}>${inline(heading[2])}</h${n}>`); i++; continue; }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { closeList(); out.push("<hr>"); i++; continue; }
    if (/^\s*>\s?/.test(line)) { closeList(); out.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ""))}</blockquote>`); i++; continue; }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    if (ul) { if (list !== "ul") { closeList(); out.push("<ul>"); list = "ul"; } out.push(`<li>${inline(ul[1])}</li>`); i++; continue; }
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ol) { if (list !== "ol") { closeList(); out.push("<ol>"); list = "ol"; } out.push(`<li>${inline(ol[1])}</li>`); i++; continue; }
    closeList();
    const para = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !blockStart.test(lines[i])) para.push(lines[i++]);
    out.push(`<p>${para.map(inline).join("<br>")}</p>`);
  }
  closeList();
  return out.join("");
}
/** 渲染成 Markdown 的气泡：内容由 mdHtml 产出，样式靠 .md 关掉 pre-wrap */
const mdEl = (text, cls = "bubble ai md") => { const el = h("div", { class: cls }); el.innerHTML = mdHtml(text); return el; };

/**
 * 后台事件（运行进度、同步）会频繁触发整页重绘，重绘会把正在展开的下拉框、正在输入的框直接拆掉。
 * 焦点在容器里的表单控件上时先不重绘，失焦后补一次。返回 true 表示这次被挂起了。
 */
const editHold = new Map();
/** 正处于展开状态的下拉框：选完（change）或失焦就算收起。选完后用户操作触发的重绘不能被拦 */
let openSelect = null;
document.addEventListener("mousedown", (e) => { if (e.target instanceof HTMLSelectElement) openSelect = e.target; }, true);
document.addEventListener("keydown", (e) => { if (e.target instanceof HTMLSelectElement && [" ", "Enter", "ArrowDown", "ArrowUp"].includes(e.key)) openSelect = e.target; }, true);
document.addEventListener("change", (e) => { if (e.target === openSelect) openSelect = null; }, true);
document.addEventListener("blur", (e) => { if (e.target === openSelect) openSelect = null; }, true);
function holdWhileEditing(container, rerender) {
  const a = document.activeElement;
  const box = typeof container === "string" ? $(container) : container;
  if (!a || !box || !box.contains(a)) return false;
  const editing = a.tagName === "SELECT" ? a === openSelect : ["INPUT", "TEXTAREA"].includes(a.tagName) && !["checkbox", "radio", "button"].includes(a.type);
  if (!editing) return false;
  if (!editHold.get(box)) {
    editHold.set(box, true);
    a.addEventListener("blur", () => { editHold.set(box, false); setTimeout(rerender, 0); }, { once: true });
  }
  return true;
}
/**
 * 服务器目录选择器：Hub 跑在服务器上，浏览器打不开服务器的文件夹，所以由服务端列目录。
 * onPick(path, info) 选中后回调；info 带是否 git 仓库与当前分支。
 */
function openDirPicker(start, onPick, opts = {}) {
  let cur = null;
  const body = h("div", { class: "dirpick" });
  const go = async (path) => {
    fill(body, h("div", { class: "muted", style: "padding:16px" }, "读取中…"));
    try { cur = await rpc("fs.listDirs", path || ""); }
    catch (e) { if (path) return go(""); fill(body, h("div", { class: "err-text", style: "padding:16px" }, e.message)); return; }
    const crumbs = [];
    let acc = cur.root;
    crumbs.push(h("a", { class: "link", onclick: () => go(cur.root) }, "~"));
    for (const seg of cur.path.slice(cur.root.length).split("/").filter(Boolean)) {
      acc = `${acc}/${seg}`;
      const p = acc;
      crumbs.push(h("span", { class: "muted" }, " / "), h("a", { class: "link", onclick: () => go(p) }, seg));
    }
    fill(body,
      h("div", { class: "dirpick-path" }, crumbs,
        cur.git ? h("span", { class: "tag", style: "margin-left:8px" }, `git · ${cur.branch ?? "?"}`) : null),
      h("div", { class: "dirpick-list" },
        cur.parent ? h("div", { class: "dirpick-row", onclick: () => go(cur.parent) }, h("span", {}, "↰"), h("span", {}, "上一级")) : null,
        cur.dirs.length ? cur.dirs.map((d) => h("div", { class: "dirpick-row", onclick: () => go(d.path), title: d.path },
          h("span", {}, d.git ? "⑂" : "▸"), h("span", { class: "n" }, d.name),
          d.git ? h("span", { class: "tag" }, d.branch ?? "git") : null))
          : h("div", { class: "muted", style: "padding:12px" }, "没有子目录")));
    pickBtn.disabled = opts.requireGit && !cur.git ? "" : null;
    hint.textContent = opts.requireGit && !cur.git ? "当前目录不是 git 仓库" : cur.git ? `仓库当前在 ${cur.branch} 分支` : "";
  };
  const hint = h("span", { class: "muted", style: "font-size:12.5px" });
  const pickBtn = h("button", { class: "primary", onclick: () => { if (!cur) return; closeModal(true); onPick(cur.path, cur); } }, "选择这个目录");
  fill($("#modal"), h("div", { class: "modal", style: "width:min(640px,calc(100vw - 32px))", onclick: (e) => e.stopPropagation() },
    h("div", { class: "dr-head" }, h("span", {}, opts.title ?? "选择服务器上的目录")),
    body,
    h("div", { class: "modal-foot" }, hint, h("span", { style: "margin-left:auto" }), h("button", { onclick: () => closeModal() }, "取消"), pickBtn)));
  $("#modal").classList.add("open"); $("#modal").setAttribute("aria-hidden", "false");
  go(start);
}
/**
 * 流转规则：Hub 自己建的单推不推；Hub 开始做 / 做完可提测时，Linear 改成什么状态、指派给谁。
 * 状态和成员都从 Linear 团队实时读，选「自动 / 不改」就保持原来的行为。
 */
const flowCache = { states: {}, loading: {} };
function flowRules(p) {
  const F = { agentPush: { linear: !!p.linear?.pushNew, github: false, ...(p.flow?.agentPush ?? {}) }, start: { stateId: null, assignee: null, ...(p.flow?.start ?? {}) }, deliver: { stateId: null, assignee: null, ...(p.flow?.deliver ?? {}) } };
  const save = (patch) => issuesApi.saveProject({ name: p.name, key: p.key, flow: patch }, p.id).then(() => { renderProjectPage(); toast("流转规则已保存", "ok"); }).catch(fail);
  if (!flowCache.states[p.id] && !flowCache.loading[p.id]) {
    flowCache.loading[p.id] = true;
    rpc("work.linearTeamStates", p.id).then((x) => { flowCache.states[p.id] = x ?? []; }).catch(() => { flowCache.states[p.id] = []; }).finally(() => { flowCache.loading[p.id] = false; renderProjectPage(); });
  }
  if (!lg.members[p.id] && !lg.loading[p.id]) {
    lg.loading[p.id] = true;
    issuesApi.linearMembers(p.id).then((m) => { lg.members[p.id] = m ?? []; }).catch(() => { lg.members[p.id] = []; }).finally(() => { lg.loading[p.id] = false; renderProjectPage(); });
  }
  const states = flowCache.states[p.id] ?? [];
  const members = lg.members[p.id] ?? [];
  const stateSel = (stage, auto) => select([["", `自动（${auto}）`], ...states.map((x) => [x.id, x.name])], F[stage].stateId ?? "",
    (v) => save({ [stage]: { stateId: v || null } }), { style: "max-width:220px" });
  const whoSel = (stage) => {
    const cur = F[stage].assignee;
    const opts = [["", "不改指派人"], ...members.map((m) => [m.id, m.name])];
    if (cur && !members.some((m) => m.id === cur.id)) opts.push([cur.id, cur.name]);
    return select(opts, cur?.id ?? "", (v) => save({ [stage]: { assignee: v ? (members.find((m) => m.id === v) ?? cur) : null } }), { style: "max-width:260px" });
  };
  return field("流转规则", h("div", { class: "fields", style: "gap:12px" },
    h("div", { class: "checks" },
      checkboxP(F.agentPush.linear, (on) => save({ agentPush: { linear: on } }), "智能体自己建的单推到 Linear", "比如拆出来的子单，会挂在父单下面、指派人跟父单一致"),
      p.repo ? checkboxP(F.agentPush.github, (on) => save({ agentPush: { github: on } }), "智能体自己建的单也推到 GitHub issue") : null),
    h("table", { class: "map-table" },
      h("tr", {}, h("th", {}, "时机"), h("th", {}, "Linear 状态"), h("th", {}, "指派给")),
      h("tr", {}, h("td", {}, "Hub 开始做"), h("td", {}, stateSel("start", "In Progress 类")), h("td", {}, whoSel("start"))),
      h("tr", {}, h("td", {}, "Hub 做完，可以提测"), h("td", {}, stateSel("deliver", "名称含 Review 的状态")), h("td", {}, whoSel("deliver")))),
    h("div", { class: "help" }, (p.delivery?.mode ?? "pr") === "local"
      ? "「做完」= 已合并到本地开发分支且页面验收通过。指派给测试同学时，对方会在 Linear 收到通知。提测通过在 Linear 改 Done 即完成；打回请改回进行中并写评论，Hub 会带着评论退回给智能体。"
      : "「做完」= 交付并通过审核。指派给测试同学时，对方会在 Linear 收到通知。"),
    !states.length && !flowCache.loading[p.id] ? h("div", { class: "muted", style: "font-size:12.5px" }, "没有读到 Linear 团队的状态，先检查 Linear 连接") : null),
    "同一阶段同一轮只改一次，不会反复改指派人。");
}
/** 「只导入指派给指定成员的」的成员勾选：成员列表来自 Linear 团队 */
function importAssigneePicker(p, cfg, save) {
  const list = lg.members[p.id];
  if (!list && !lg.loading[p.id]) {
    lg.loading[p.id] = true;
    issuesApi.linearMembers(p.id).then((m) => { lg.members[p.id] = m ?? []; }).catch(() => { lg.members[p.id] = []; }).finally(() => { lg.loading[p.id] = false; renderProjectPage(); });
  }
  const cur = cfg.importAssignees ?? [];
  const chosen = new Set(cur.map((x) => x.id));
  const pool = [...cur, ...(list ?? []).filter((m) => !chosen.has(m.id))];
  if (!pool.length) return h("div", { class: "muted", style: "font-size:12.5px" }, list ? "没有读到团队成员" : "正在读取团队成员…");
  return h("div", { class: "checks" }, ...pool.map((m) => checkboxP(chosen.has(m.id),
    (on) => save({ importAssignees: on ? [...cur.filter((x) => x.id !== m.id), m] : cur.filter((x) => x.id !== m.id) }), m.name)));
}
/** 已用时间：12 秒 / 3 分钟 / 1 小时 5 分 */
function elapsed(iso) {
  const sec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}
setInterval(() => document.querySelectorAll("[data-since]").forEach((el) => {
  const t = elapsed(el.dataset.since);
  el.textContent = el.classList.contains("el") ? t : ` · ${t}`;
}), 1000);
/** PR 的显示名：本地交付 / 只推分支时没有 PR 编号，显示分支 */
const prName = (pr) => !pr ? "" : pr.local === "local" ? `本地分支 ${pr.branch}` : pr.local === "branch" ? `分支 ${pr.branch}` : `PR #${pr.number}`;
const linearTag = (l) => l ? h("span", { class: "gh lin" + (l.state === "closed" ? " closed" : ""), title: `Linear ${l.identifier}` }, h("span", { class: "lin-mark", "aria-hidden": "true" }), l.identifier) : null;
const linearPushable = (p) => !!p?.linear && ["two_way", "push"].includes(p.linear.mode);
const pbadge = (p) => h("span", { class: "pbadge", style: `--hue:${hue(p?.key ?? "?")}` }, (p?.key ?? "?").slice(0, 3));
const SYNC_MODES = [["two_way", "双向同步"], ["import", "仅从 GitHub 导入"], ["push", "仅推送到 GitHub"], ["off", "关闭同步"]];
