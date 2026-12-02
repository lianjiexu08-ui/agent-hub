const $ = (s) => document.querySelector(s);
/** 安全构建 DOM：字符串子节点一律作为文本 */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
/** 替换子节点：与 h() 一样深度展开数组、忽略 null/false，字符串作为文本 */
function fill(el, ...children) {
  el.replaceChildren(...children.flat(Infinity).filter((c) => c != null && c !== false).map((c) => (c instanceof Node ? c : String(c))));
  return el;
}
const STATUS = { pending: "等待", running: "运行中", completed: "完成", failed: "失败", cancelled: "已取消" };
/** 键值网格：每个单元格都包一层元素，避免文本节点合并 */
const kv = (pairs, attrs = {}) => h("div", { class: "kv", ...attrs }, pairs.map((x) => (x instanceof Node ? x : h("span", {}, x))));
const badge = (s) => h("span", { class: `badge s-${s}` }, STATUS[s] ?? s);
const ago = (iso) => {
  const s = (Date.now() - new Date(iso)) / 1000;
  return s < 60 ? `${Math.floor(s)} 秒前` : s < 3600 ? `${Math.floor(s / 60)} 分钟前` : s < 86400 ? `${Math.floor(s / 3600)} 小时前` : new Date(iso).toLocaleString();
};
const dur = (t) => {
  const s = Math.round((new Date(t.updatedAt) - new Date(t.createdAt)) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
};
const short = (s, n = 80) => (s.length > n ? s.slice(0, n) + "…" : s);
const fmtTok = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));

// ---------- 登录状态 ----------
// 访问控制由服务端用 HttpOnly Cookie 维护；前端只判断是否已登录并渲染登录页。
let session = { checked: false, authenticated: true, loginEnabled: false, user: null };
async function checkSession() {
  try {
    const res = await fetch("/api/session", { cache: "no-store" });
    if (res.ok) session = { checked: true, ...(await res.json()) };
  } catch {
    session = { checked: true, authenticated: false, loginEnabled: true, user: null };
  }
  return session;
}
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { "content-type": "application/json", ...(opts.headers || {}) } });
  if (res.status === 401) {
    showLogin("登录已过期，请重新登录");
    throw new Error("unauthorized");
  }
  if (res.status === 204) return null;
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
function updateAuthButton() {
  const b = $("#tokenBtn");
  if (!b) return;
  b.textContent = session.loginEnabled ? (session.authenticated ? "退出" : "登录") : "";
  b.style.display = session.loginEnabled ? "" : "none";
}
/** 登录页：左右分栏。左侧讲清楚产品做什么（五段研发流程），右侧是克制的登录表单 */
const AUTH_MARK = '<svg viewBox="0 0 24 24" class="auth-logo" aria-hidden="true" focusable="false">'
  + '<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">'
  + '<path d="M12 8.8V4.2"/><path d="M9.4 13.3 5.3 16.6"/><path d="M14.6 13.3l4.1 3.3"/></g>'
  + '<circle cx="12" cy="12" r="3.2" fill="currentColor"/>'
  + '<g fill="currentColor"><circle cx="12" cy="3.4" r="1.5"/><circle cx="4.4" cy="17.6" r="1.5"/><circle cx="19.6" cy="17.6" r="1.5"/></g>'
  + '</svg>';

/** 智能体在一个会话里走的五个步骤（单会话交付流程），Hub 并行管理多张单 */
const AUTH_STAGES = [
  ["01", "需求理解", "澄清边界与验收标准"],
  ["02", "方案设计", "拆任务、定接口、排优先级"],
  ["03", "并行开发", "每个任务独立工作区"],
  ["04", "自动检查", "跑验证命令，不通过交回同一个会话修"],
  ["05", "评审合并", "独立评审通过后合并，负责人验收"],
];

const authField = (label, el, forId) => h("div", { class: "auth-field" },
  h("label", { class: "auth-label", for: forId }, label), el);

function showLogin(message = "") {
  if ($("#loginScreen")) {
    const el = $("#loginError");
    if (el) el.textContent = message;
    return;
  }
  const user = h("input", { id: "loginUser", class: "auth-input-el", "aria-label": "账号", autocomplete: "username", spellcheck: "false" });
  user.value = session.user || "admin";
  const pass = h("input", { id: "loginPass", class: "auth-input-el", type: "password", "aria-label": "密码", autocomplete: "current-password" });
  const reveal = h("button", { type: "button", class: "auth-reveal", title: "显示密码", "aria-label": "显示密码", onclick: () => {
    const show = pass.type === "password";
    pass.type = show ? "text" : "password";
    reveal.textContent = show ? "隐藏" : "显示";
    reveal.title = show ? "隐藏密码" : "显示密码";
    pass.focus();
  } }, "显示");
  const errEl = h("div", { id: "loginError", class: "auth-error", role: "alert" }, message);
  const btn = h("button", { class: "auth-submit login-submit", type: "submit" }, h("span", {}, "登录"), h("span", { class: "auth-spin", "aria-hidden": "true" }));

  const form = h("form", { class: "auth-form", onsubmit: async (e) => {
    e.preventDefault();
    btn.disabled = true; btn.classList.add("busy");
    errEl.textContent = "";
    try {
      const res = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: user.value.trim(), password: pass.value }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "登录失败");
      session = { checked: true, authenticated: true, loginEnabled: true, user: data.user, needsSetup: !!data.needsSetup };
      $("#loginScreen")?.remove();
      updateAuthButton();
      try { await refreshState(); } catch { /* 下面会重试 */ }
      connect();
      initIssues();
      await loadAll();
      renderAssigneeFilter();
      renderBoard();
      await route();
      landing();
    } catch (err) {
      errEl.textContent = err.message;
      btn.disabled = false; btn.classList.remove("busy");
      pass.focus(); pass.select();
    }
  } },
    authField("账号", h("div", { class: "auth-control" }, user), "loginUser"),
    authField("密码", h("div", { class: "auth-control" }, pass, reveal), "loginPass"),
    errEl,
    btn);

  const brand = h("div", { class: "auth-brand" });
  brand.innerHTML = AUTH_MARK + '<span class="auth-wordmark">Agent Hub</span>';
  const pitch = h("div", { class: "auth-pitch" },
    h("h2", { class: "auth-headline" },
      h("span", {}, "把研发流程交给"),
      h("span", {}, "一支智能体团队")),
    h("p", { class: "auth-lede" }, "需求拆解、并行开发、自动验收到评审合并，全部在同一个工作台上流转；每一步的产物与记录都可追溯。"),
    h("ul", { class: "auth-stages" }, ...AUTH_STAGES.map(([n, name, note]) => h("li", {},
      h("span", { class: "auth-stage-idx" }, n),
      h("span", { class: "auth-stage-name" }, name),
      h("span", { class: "auth-stage-note" }, note)))));
  const aside = h("aside", { class: "auth-aside" }, brand, pitch,
    h("p", { class: "auth-aside-foot" }, h("span", { class: "auth-dot", "aria-hidden": "true" }), "本地部署 · 数据与密钥不出内网"));

  const main = h("main", { class: "auth-main" },
    h("div", { class: "auth-panel" },
      h("h1", { class: "auth-title" }, "登录"),
      h("p", { class: "auth-sub" }, "使用管理员账号继续"),
      form,
      h("p", { class: "auth-note" }, "连续输错 5 次将锁定 60 秒")),
    h("footer", { class: "auth-foot" }, h("span", {}, "Agent Hub"), h("span", {}, "v1.0.0")));

  document.body.append(h("div", { id: "loginScreen", class: "auth" }, aside, main));
  setTimeout(() => (user.value ? pass : user).focus());
}

/** 首次登录后弹窗：把部署时的初始密码换成自己的账号密码 */
function setupField(label, el, forId) {
  return h("div", { class: "setup-field" }, h("label", { class: "setup-label", for: forId }, label), el);
}

function showSetupModal() {
  if ($("#setupModal")) return;
  const user = h("input", { id: "setupUser", class: "setup-input", "aria-label": "账号", autocomplete: "username", spellcheck: "false", maxlength: "32" });
  user.value = session.user || "admin";
  const pass = h("input", { id: "setupPass", class: "setup-input", type: "password", "aria-label": "新密码", autocomplete: "new-password" });
  const pass2 = h("input", { id: "setupPass2", class: "setup-input", type: "password", "aria-label": "确认密码", autocomplete: "new-password" });
  const err = h("div", { class: "setup-error", role: "alert" });
  const save = h("button", { class: "setup-save", type: "submit" }, "保存并继续");

  const skip = () => {
    try { sessionStorage.setItem("hub_setup_skipped", "1"); } catch { /* 隐私模式 */ }
    $("#setupModal")?.remove();
    if (!modelsReady()) gotoModelSettings();
  };

  const form = h("form", { class: "setup-form", onsubmit: async (e) => {
    e.preventDefault();
    err.textContent = "";
    const name = user.value.trim();
    if (!name) { err.textContent = "账号不能为空"; user.focus(); return; }
    if (pass.value.length < 6) { err.textContent = "密码至少 6 位"; pass.focus(); pass.select(); return; }
    if (pass.value !== pass2.value) { err.textContent = "两次输入的密码不一致"; pass2.focus(); pass2.select(); return; }
    save.disabled = true;
    try {
      const res = await fetch("/api/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: name, password: pass.value }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "保存失败");
      session.needsSetup = false;
      session.user = data.user;
      $("#setupModal")?.remove();
      toast("账号与密码已更新，下次请用新密码登录", "review");
      if (!modelsReady()) gotoModelSettings();
    } catch (e2) {
      err.textContent = e2.message;
      save.disabled = false;
    }
  } },
    setupField("账号", user, "setupUser"),
    setupField("新密码", pass, "setupPass"),
    setupField("确认密码", pass2, "setupPass2"),
    err,
    h("div", { class: "setup-actions" },
      h("button", { type: "button", class: "setup-later", onclick: skip }, "稍后再说"),
      save));

  document.body.append(h("div", { id: "setupModal", class: "setup-overlay", role: "dialog", "aria-modal": "true", "aria-labelledby": "setupTitle",
    onkeydown: (e) => { if (e.key === "Escape") skip(); } },
    h("div", { class: "setup-card" },
      h("h2", { id: "setupTitle", class: "setup-title" }, "设置你的账号与密码"),
      h("p", { class: "setup-sub" }, "当前使用的是部署时的初始密码。首次登录请换成自己的账号和密码，保存后初始密码立即失效。"),
      form,
      h("p", { class: "setup-note" }, "密码至少 6 位。凭证以 scrypt 哈希保存在服务器的 data/auth.json，忘记时删除该文件即可退回初始密码。"))));
  setTimeout(() => pass.focus());
}

/** 给设置页的某个区块加锚点，便于直接滚过去 */
const withId = (el, id = "settings-models") => { el.id = id; return el; };

/** 是否已有可用的模型连接：配置过 API Key 或用本机登录并验证通过 */
function modelsReady() {
  const st = settings.get();
  const hasProvider = (st?.providers ?? []).some((p) => (p.method === "key" || p.method === "profile") && p.verifiedAt);
  const hasRuntime = (S.runtimes?.runtimes ?? []).some((r) => r.id !== "builtin" && r.installed);
  return hasProvider || hasRuntime;
}

/** 还没有可用的模型连接时，直接落到「设置 → 模型」，并滚到模型区块 */
function gotoModelSettings() {
  showView("settings");
  requestAnimationFrame(() => $("#settings-models")?.scrollIntoView({ block: "start", behavior: "smooth" }));
}

/** 进入界面后的落地页：先初始化账号，再看模型连接是否已配置 */
function landing() {
  // 地址栏里已经有明确的视图（用户刷新前就在别的页面）就不要抢回来
  if (/view=|issue=|task=/.test(location.hash)) return;
  if (session.needsSetup) {
    let skipped = false;
    try { skipped = sessionStorage.getItem("hub_setup_skipped") === "1"; } catch { /* 隐私模式 */ }
    if (!skipped) { showSetupModal(); return; }
  }
  if (!modelsReady()) gotoModelSettings();
}

async function logout() {
  try { await fetch("/api/logout", { method: "POST" }); } catch { /* 忽略 */ }
  try { sessionStorage.removeItem("hub_setup_skipped"); } catch { /* 隐私模式 */ }
  session = { checked: true, authenticated: false, loginEnabled: true, user: null };
  location.reload();
}

$("#tokenBtn").onclick = () => (session.authenticated ? logout() : showLogin());


// ---------- 状态 ----------
const state = { roots: [], selRoot: null, selNode: null, tree: null, topics: [], selTopic: null, agents: [] };

// ---------- 视图切换 ----------
document.querySelectorAll("nav button[data-view]").forEach((b) => (b.onclick = () => { if (b.dataset.view === "goals") gv.id = null; showView(b.dataset.view); }));
/** 侧边栏「更多」：展开状态记在本机；当前页面在「更多」里时自动展开，不然看不到自己在哪 */
function setNavMore(open) {
  $("#navMoreList").hidden = !open;
  $("#navMore").setAttribute("aria-expanded", String(open));
  $("#navMore").classList.toggle("open", open);
  try { localStorage.setItem("hubNavMore", open ? "1" : ""); } catch { /* 隐私模式 */ }
}
$("#navMore").onclick = () => setNavMore($("#navMoreList").hidden);
setNavMore((() => { try { return localStorage.getItem("hubNavMore") === "1"; } catch { return false; } })());

// ---------- 任务列表 ----------
async function loadRoots() {
  const st = $("#statusFilter").value;
  state.roots = await api(`/tasks?roots=1&limit=100${st ? "&status=" + st : ""}`);
  renderRoots();
}
/** 这个智能体实际用什么在跑：内置循环报模型名，CLI 底座报底座名与指定的模型 */
function agentRuntimeLabel(name) {
  const a = (S.agents ?? []).find((x) => x.name === name);
  if (!a) return "";
  const rt = a.runtime ?? "builtin";
  if (rt === "builtin") return `内置 · ${modelShort(a.model)}`;
  return `${rtDef(rt).short}${a.cliModel ? ` · ${modelShort(a.cliModel)}` : " · 默认模型"}`;
}
function renderRoots() {
  const list = $("#rootList");
  fill(list, 
    ...(state.roots.length ? state.roots.map((t) =>
      h("div", { class: "task-item" + (t.id === state.selRoot ? " sel" : ""), onclick: () => selectRoot(t.id) },
        h("div", { class: "row" }, badge(t.status), h("b", {}, t.agent),
          agentRuntimeLabel(t.agent) ? h("span", { class: "model-chip", title: "执行这次调用使用的模型与底座" }, agentRuntimeLabel(t.agent)) : null,
          t.source !== "api" ? h("span", { class: "tag" }, t.source) : null,
          h("span", { class: "muted", style: "margin-left:auto;font-size:12px" }, ago(t.createdAt))),
        h("div", { class: "input" }, t.input))) : [h("div", { class: "empty" }, "暂无任务")]),
  );
}
$("#statusFilter").onchange = loadRoots;

async function selectRoot(id, nodeId = id) {
  state.selRoot = id;
  state.selNode = nodeId;
  history.replaceState(null, "", "#task=" + id);
  renderRoots();
  await loadTree();
  await loadDetail();
}

// ---------- 调用树 ----------
async function loadTree() {
  if (!state.selRoot) return;
  state.tree = await api(`/tasks/${state.selRoot}/tree`);
  renderTree();
}
function flatten(n, out = []) { out.push(n); n.children.forEach((c) => flatten(c, out)); return out; }
function renderTree() {
  const t = state.tree;
  if (!t) return;
  const all = flatten(t);
  const count = (s) => all.filter((x) => x.status === s).length;
  const tokIn = all.reduce((a, x) => a + x.inputTokens, 0), tokOut = all.reduce((a, x) => a + x.outputTokens, 0);
  const stat = (k, v, cls = "") => h("div", { class: "stat" }, h("div", { class: "k" }, k), h("div", { class: "v " + cls }, v));
  fill($("#treeHeader"), 
    h("div", { class: "hud" },
      stat("状态", STATUS[t.status], "s-" + t.status),
      stat("任务数", all.length),
      stat("进行中", count("running") + count("pending")),
      stat("失败", count("failed"), count("failed") ? "s-failed" : ""),
      stat("深度", Math.max(...all.map((x) => x.depth))),
      stat("输入 tokens", fmtTok(tokIn)),
      stat("输出 tokens", fmtTok(tokOut))),
    ...(["pending", "running"].includes(t.status)
      ? [h("div", { class: "hud-actions", style: "margin:-4px 0 12px" }, h("button", { class: "danger", onclick: () => cancel(t.id) }, "终止整棵树"))]
      : []));
  const node = (n) => h("li", {},
    h("div", { class: "node " + n.status + (n.id === state.selNode ? " sel" : ""), onclick: () => { state.selNode = n.id; renderTree(); loadDetail(); } },
      badge(n.status), h("span", { class: "agent" }, n.agent),
      h("span", { class: "snippet" }, n.status === "completed" && n.result ? "→ " + short(n.result, 120) : n.error ? "✕ " + short(n.error, 120) : short(n.input, 120)),
      h("span", { class: "tag" }, `${n.turns} 轮 · ${dur(n)}`)),
    n.children.length ? h("ul", {}, n.children.map(node)) : null);
  fill($("#tree"), h("ul", {}, node(t)));
}

// ---------- 详情 ----------
async function loadDetail() {
  if (!state.selNode) return;
  const t = await api(`/tasks/${state.selNode}?messages=1`);
  const el = $("#detail");
  fill(el, 
    h("div", { class: "detail-head" }, badge(t.status), h("b", {}, t.agent),
      ["pending", "running"].includes(t.status) ? h("button", { class: "danger", style: "margin-left:auto", onclick: () => cancel(t.id) }, "取消") : null),
    kv(["ID", h("code", {}, t.id), "来源", `${t.source} · 深度 ${t.depth} · 总线跳数 ${t.hops}`,
      "用时", `${dur(t)} · ${t.turns} 轮`, "Tokens", `入 ${fmtTok(t.inputTokens)} / 出 ${fmtTok(t.outputTokens)}`,
      "创建", new Date(t.createdAt).toLocaleString()], { style: "margin-top:8px" }),
    receiptBlock(t.receipt),
    h("div", { class: "section-title" }, "输入"), h("pre", {}, t.input),
    h("div", {}, t.result ? [h("div", { class: "section-title" }, "结果"), h("pre", {}, t.result)] : null),
    h("div", {}, t.error ? [h("div", { class: "section-title s-failed" }, "错误"), h("pre", {}, t.error)] : null),
    h("div", { class: "section-title" }, "对话记录"),
    renderTranscript(t.messages || []),
  );
}
/** 上下文回执：这次运行把什么交给了智能体、以什么方式 */
function receiptBlock(r) {
  if (!r) return h("div", { class: "muted", style: "font-size:12px;margin-top:6px" }, "没有这次运行的上下文回执（旧记录或未接入的底座）");
  const kb = (n) => (n ? `${(n / 1024).toFixed(1)} KB` : "—");
  const DELIVERY = { "system-param": "系统提示词参数", "prompt-inline": "并入输入", "native-file": "原生技能文件", "catalog-tool": "工具按需加载", embedded: "内嵌在输入中", none: "未投递" };
  return h("details", { class: "case", style: "margin-top:12px" },
    h("summary", {}, h("b", {}, "上下文回执"), h("span", { class: "muted", style: "font-size:12px" }, `${r.runtime} · ${r.agent} · ${r.model}`)),
    h("div", { class: "steps-list", style: "padding-top:6px" },
      kv(["角色提示词", `${kb(r.systemBytes)} · ${DELIVERY[r.sources?.find((x) => x.kind === "角色提示词")?.delivery] ?? "—"}`,
          "任务输入", kb(r.promptBytes),
          r.workdir ? "工作目录" : null, r.workdir ? h("code", { class: "muted", style: "font-size:11.5px" }, r.workdir) : null,
          "工具", `${r.tools?.length ?? 0} 个：${(r.tools ?? []).slice(0, 8).join("、")}${(r.tools?.length ?? 0) > 8 ? "…" : ""}`],
        { style: "margin-bottom:8px" }),
      h("table", { class: "lc-table" },
        h("tr", {}, h("th", {}, "内容"), h("th", {}, "投递方式"), h("th", {}, "大小"), h("th", {}, "说明")),
        (r.sources ?? []).map((x) => h("tr", { style: "cursor:default" },
          h("td", {}, x.kind), h("td", {}, DELIVERY[x.delivery] ?? x.delivery), h("td", {}, kb(x.bytes)), h("td", { class: "muted", style: "font-size:12px" }, x.detail ?? "")))),
      h("div", { class: "muted", style: "font-size:11.5px;margin-top:6px" }, "只记录投递方式与大小，不保存提示词和技能正文。")));
}
function toolResultText(c) {
  if (typeof c === "string") return c;
  return (c || []).map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join("\n");
}
function renderTranscript(messages) {
  if (messages.length <= 1) return h("div", { class: "muted" }, "暂无");
  return h("div", {}, messages.slice(1).map((m) => {
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    const items = blocks.map((b) => {
      switch (b.type) {
        case "text": return b.text.trim() ? h("div", { class: "text" }, b.text) : null;
        case "thinking": return b.thinking ? h("details", {}, h("summary", { class: "muted" }, "思考"), h("div", { class: "text muted" }, b.thinking)) : null;
        case "tool_use": case "server_tool_use":
          return h("div", { class: "tool" }, h("b", {}, "⚙ " + b.name), h("pre", {}, JSON.stringify(b.input, null, 2)));
        case "tool_result":
          return h("details", { class: "tool" + (b.is_error ? " err" : "") }, h("summary", {}, h("b", {}, b.is_error ? "✕ 工具错误" : "↩ 工具结果"), " ", h("span", { class: "muted" }, short(toolResultText(b.content), 80))), h("pre", {}, toolResultText(b.content)));
        case "fallback": return h("div", { class: "muted" }, `↪ ${b.from?.model} 拒答，已由 ${b.to?.model} 接续`);
        default: return b.type.endsWith("_tool_result") ? h("div", { class: "tool muted" }, `↩ ${b.type}`) : null;
      }
    }).filter(Boolean);
    if (!items.length) return null;
    return h("div", { class: "msg " + m.role }, h("div", { class: "role" }, m.role === "assistant" ? "智能体" : "输入 / 工具结果"), items);
  }));
}
async function cancel(id) {
  if (!confirm("确定取消该任务及其所有子任务？")) return;
  await api(`/tasks/${id}/cancel`, { method: "POST" });
  loadTree(); loadDetail(); loadRoots();
}

// ---------- 新任务 ----------
async function loadAgents() {
  state.agents = await api("/agents");
  const sel = $("#newAgent");
  if (!sel) return;
  const prev = sel.value;
  fill(sel, ...state.agents.map((a) => h("option", { value: a.name }, `${a.name} — ${short(a.description, 30)}`)));
  if (prev) sel.value = prev;
}

// ---------- 总线 ----------
async function loadTopics() {
  state.topics = await api("/topics");
  if (!state.selTopic && state.topics.length) state.selTopic = state.topics[0].topic;
  fill($("#topicList"), ...(state.topics.length ? state.topics.map((t) =>
    h("div", { class: "task-item" + (t.topic === state.selTopic ? " sel" : ""), onclick: () => { state.selTopic = t.topic; loadTopics(); } },
      h("div", { class: "row" }, h("b", {}, t.topic), h("span", { class: "tag", style: "margin-left:auto" }, t.count)))) : [h("div", { class: "empty" }, "暂无主题")]));
  if (state.selTopic) {
    $("#pubTopic").value ||= state.selTopic;
    const msgs = await api(`/topics/${encodeURIComponent(state.selTopic)}/messages?limit=200`);
    fill($("#busMessages"), ...msgs.reverse().map((m) => h("div", { class: "bus-msg" },
      h("div", { class: "row" }, h("b", {}, m.sender), h("span", { class: "tag" }, "#" + m.id), m.hops ? h("span", { class: "tag" }, `跳数 ${m.hops}`) : null,
        h("span", { class: "muted", style: "margin-left:auto;font-size:12px" }, ago(m.createdAt))),
      h("div", { class: "text" }, m.content))));
  }
}
$("#pubBtn").onclick = async () => {
  const topic = $("#pubTopic").value.trim(), content = $("#pubContent").value.trim();
  if (!topic || !content) return;
  await api(`/topics/${encodeURIComponent(topic)}/messages`, { method: "POST", body: JSON.stringify({ content, sender: "panel" }) });
  $("#pubContent").value = "";
  state.selTopic = topic;
  loadTopics();
};

// ---------- 配置 ----------
// ---------- 实时更新 ----------
let es, timers = {};
const debounce = (k, fn, ms = 250) => { clearTimeout(timers[k]); timers[k] = setTimeout(fn, ms); };
function connect() {
  es?.close();
  es = new EventSource("/events");
  es.onopen = () => { $("#dot").classList.add("on"); $("#connText").textContent = "已连接"; };
  es.onerror = () => { $("#dot").classList.remove("on"); $("#connText").textContent = "重新连接中…"; };
  es.addEventListener("task", (ev) => {
    const { task } = JSON.parse(ev.data);
    if (!task.parentId) debounce("roots", loadRoots);
    if (task.rootId === state.selRoot) debounce("tree", loadTree);
    if (task.id === state.selNode) debounce("detail", loadDetail, 400);
    if (viewActive("center")) debounce("center", renderCenter, 500);
  });
  es.addEventListener("bus", () => { if ($("#view-bus").classList.contains("active")) debounce("bus", loadTopics); });
  // 工作项、测试、自动化等状态变化：重新拉取快照；关键事件给出提示
  es.addEventListener("work", (ev) => {
    const e = JSON.parse(ev.data);
    if (e.kind === "run_finished") {
      if (e.status === "completed") toast(`✓ ${e.key} 已交付`, "review");
      else if (e.status === "failed") toast(`✕ ${e.key} 运行失败`, "err");
      else if (e.status === "cancelled") toast(`■ ${e.key} 已停止`);
    }
    if (e.kind === "phase" && e.result === "fail") toast(`${e.key} ${e.phase === "test" ? "检查未通过，交回执行修复" : "没通过，开始新一轮"}`, "err");
    throttleState();
  });
  es.addEventListener("task", (ev) => { const { task } = JSON.parse(ev.data); if (task.issueId != null || task.source === "qa") throttleState(); });
}

async function loadAll() {
  try { await Promise.all([loadAgents(), loadRoots()]); } catch (e) { console.error(e); }
  // 地址栏的恢复统一交给 route()：这里再跑一次会把子选择（studio、tab）覆盖成默认值
}
