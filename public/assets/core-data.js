// ======================= 数据层：后端状态缓存 + RPC =======================
/** S 是 GET /api/state 的快照；修改通过 RPC，完成后重新拉取并通知各视图刷新 */
let S = { projects: [], syncLogs: {}, issues: [], agents: [], skills: [], settings: null, qa: { runs: [], settings: {}, browsers: [], browserReady: false, engine: null, deveyeInstalled: false }, auto: { rules: {}, jobs: [], log: [], state: {} }, notifications: [], knowledge: [], costs: [], backlogScans: [], attention: [], health: [], butler: [], tools: [], mcpServers: [], runtimes: null, simulate: false };
const simulateMode = () => S?.simulate === true;
const dataListeners = new Set();
async function rpc(method, ...args) {
  const r = await api("/api/rpc", { method: "POST", body: JSON.stringify({ method, args }) });
  return r?.result;
}
let refreshing = null, refreshAgain = false;
/**
 * 事件驱动的整体刷新：节流到最多每 2.5 秒一次（期间的事件合并到下一次）。
 * 多个智能体同时在跑时进度事件几乎不断，用防抖会变成一个刷新接一个刷新，把服务器压满。
 */
let stateTimer = null, stateLast = 0, stateStale = false;
function throttleState() {
  // 页面在后台（切到别的标签、最小化）：不拉状态。
  // 一次状态接口 6 MB，开着几个标签页各自每 2.5 秒拉一遍，服务端单线程就被这一个接口占满（首页卡十几秒的主因）。
  if (document.hidden) { stateStale = true; return; }
  if (stateTimer) return;
  const wait = Math.max(0, 4000 - (Date.now() - stateLast));
  stateTimer = setTimeout(() => { stateTimer = null; stateLast = Date.now(); refreshState(); }, wait);
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden || !stateStale) return;
  stateStale = false; stateLast = 0; throttleState();
});
function refreshState() {
  if (refreshing) { refreshAgain = true; return refreshing; }
  refreshing = (async () => {
    try { S = await api("/api/state"); }
    finally { refreshing = null; }
    dataListeners.forEach((fn) => { try { fn({ type: "refresh" }); } catch (e) { console.error(e); } });
    if (refreshAgain) { refreshAgain = false; refreshState(); }
  })();
  return refreshing;
}
async function act(method, ...args) {
  const r = await rpc(method, ...args);
  await refreshState();
  return r;
}
const demoFlag = (style = "margin-left:auto") => (S.simulate ? h("span", { class: "proto-flag", style, title: "HUB_SIMULATE=1：模型回复由脚本生成，其余均为真实的服务端逻辑" }, "演示模式") : null);

const issuesApi = {
  onChange: (fn) => dataListeners.add(fn),
  projects: () => S.projects,
  project: (id) => S.projects.find((p) => p.id === id) ?? null,
  syncLog: (id) => S.syncLogs[id] ?? [],
  /** 待规划扫描的进度摘要（没扫过返回 null）；明细走 rpc("work.backlogScan") */
  backlogScan: (id) => (S.backlogScans ?? []).find((x) => x.projectId === id) ?? null,
  leadActivity: (id) => (S.projects.find((p) => p.id === id)?.lead.activity ?? []).slice().reverse(),
  attention: (pid) => S.attention.filter((a) => !pid || a.issue.projectId === pid),
  health: () => S.health,
  costs: () => S.costs,
  async list(pid) { return S.issues.filter((i) => !pid || i.projectId === pid); },
  activity: (limit, pid) => rpc("work.activity", limit, pid),
  detail: (ref) => rpc("work.detail", ref),
  create: (input) => act("work.create", input),
  update: (ref, patch) => act("work.update", ref, patch),
  comment: (ref, body) => act("work.comment", ref, body),
  run: (ref) => act("work.run", ref),
  stop: (ref) => act("work.stop", ref),
  remove: (ref) => act("work.remove", ref),
  /** 合并 PR：CI 未通过时服务端会拒绝并说明，人确认是 CI 自身的问题后可以「仍然合并」 */
  mergePR: async (ref) => {
    try { return await act("work.mergePR", ref); }
    catch (e) {
      if (!/CI 未通过/.test(e.message) || !confirm(`${e.message}\n\n确定仍然合并吗？`)) throw e;
      return act("work.mergePR", ref, true);
    }
  },
  rollback: (ref) => act("work.rollback", ref),
  pushToGithub: (ref) => act("work.pushToGithub", ref),
  saveProject: (input, orig) => act("work.saveProject", input, orig),
  deleteProject: (id) => act("work.deleteProject", id),
  connectRepo: (id, full) => act("work.connectRepo", id, full),
  disconnectRepo: (id) => act("work.disconnectRepo", id),
  githubOwners: () => act("work.githubOwners"),
  createRepo: (id, input) => act("work.createRepo", id, input),
  sync: (id) => act("work.sync", id),
  setLead: (id, patch) => act("work.setLead", id, patch),
  connectLinear: (id, teamId) => act("work.connectLinear", id, teamId),
  disconnectLinear: (id) => act("work.disconnectLinear", id),
  syncLinear: (id) => act("work.syncLinear", id),
  linearMembers: (id) => act("work.linearMembers", id),
  linearMe: () => act("work.linearMe"),
  pushToLinear: (ref) => act("work.pushToLinear", ref),
};


// ---------- 小部件 ----------
const ui = { view: "board", q: "", assignee: "", showCanceled: false, openKey: null, feedbackOpen: false, pendingDrawer: false, draft: "", feedbackDraft: "" };

/** 看板筛选条件存在本机：刷新、换视图回来都保持原样（按浏览器分别保存，不进服务端） */
const UI_PREFS_KEY = "hub_ui_prefs";
function saveUiPrefs() {
  try { localStorage.setItem(UI_PREFS_KEY, JSON.stringify({ assignee: ui.assignee, showCanceled: ui.showCanceled })); } catch { /* 隐私模式 */ }
}
function loadUiPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(UI_PREFS_KEY) || "{}");
    if (typeof p.assignee === "string") ui.assignee = p.assignee;
    if (typeof p.showCanceled === "boolean") ui.showCanceled = p.showCanceled;
  } catch { /* 解析失败就用默认值 */ }
  const box = $("#showCanceled");
  if (box) box.checked = ui.showCanceled;
}
const hasAgent = (n) => (S.agents ?? []).some((a) => a.name === n);
const agentNames = () => (studio.agents().length ? studio.agents() : state.agents.length ? state.agents : [{ name: "orchestrator" }, { name: "researcher" }, { name: "reviewer" }, { name: "writer" }]).map((a) => a.name);
const hue = (s) => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
const avatar = (name) => name
  ? h("span", { class: "avatar", title: name, style: `--hue:${hue(name)}` }, name[0].toUpperCase())
  : h("span", { class: "avatar none", title: "未指派" }, "—");
const prio = (p) => p === 1 ? h("span", { class: "prio p1", title: "紧急" }, "!")
  : p === 0 ? h("span", { class: "prio p0", title: "无优先级" }, "···")
  : h("span", { class: "prio", title: IS.priorities[p] }, [1, 2, 3].map((n) => h("i", { class: n <= 5 - p ? "on" : "" })));
const sicon = (s) => h("span", { class: "sicon st-" + s, title: statusOf(s).label }, statusOf(s).icon);
function select(options, value, onchange, attrs = {}) {
  const el = h("select", { ...attrs, onchange: (e) => onchange(e.target.value) }, options.map(([v, l]) => h("option", { value: v }, l)));
  el.value = String(value ?? "");
  return el;
}
const statusOptions = () => IS.statuses.map((s) => [s.id, `${s.icon} ${s.label}`]);
const prioOptions = () => IS.priorities.map((l, i) => [i, l]);
const assigneeOptions = () => [["", "未指派"], ...agentNames().map((n) => [n, n])];
/**
 * 右下角提示。文字里提到了某张工作项（如 OPS-470），或显式传了 key，就可以点击直接打开它。
 * 鼠标停在上面时不自动消失。
 */
function toast(msg, kind = "", opts = {}) {
  const text = String(msg ?? "");
  const known = (k) => !!(S.issues ?? []).some((i) => i.key === k);
  const key = opts.key ?? (text.match(/\b[A-Z][A-Z0-9]{1,5}-H?\d+\b/g) ?? []).find(known) ?? null;
  const el = h("div", { class: "toast " + kind + (key ? " link" : ""), role: key ? "button" : null, tabindex: key ? "0" : null, title: key ? `点击打开 ${key}` : null,
    onclick: key ? () => { el.remove(); openIssue(key); } : null,
    onkeydown: key ? (e) => { if (e.key === "Enter") { el.remove(); openIssue(key); } } : null },
    text, key ? h("span", { class: "toast-go" }, "打开 →") : null);
  $("#toasts").append(el);
  while ($("#toasts").children.length > 3) $("#toasts").firstChild.remove();
  let left = key ? 7000 : 4200, t0 = Date.now();
  let timer = setTimeout(() => el.remove(), left);
  el.addEventListener("mouseenter", () => { clearTimeout(timer); left -= Date.now() - t0; });
  el.addEventListener("mouseleave", () => { t0 = Date.now(); timer = setTimeout(() => el.remove(), Math.max(1500, left)); });
}
const fail = (err) => toast(err.message || String(err), "err");

/** 去掉 Markdown 标记，用于一行摘要 */
const plainMd = (t) => String(t ?? "").replace(/\*\*|__|`/g, "").replace(/^#+\s*/gm, "");
