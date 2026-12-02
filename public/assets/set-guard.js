// ======================= 通知 / 预算 / 安全护栏 / 项目知识 =======================
const usd = (n) => "$" + (Number(n) || 0).toFixed(2);
const NOTIFY_EVENTS = { review: "等你最终验收 / 卡住要你处理", guard: "安全护栏拦截，需要你确认", hotfix: "Hotfix 已由 AI 验收上线", budget: "预算熔断" };
const notify = {
  get db() { return { channels: S.settings.notify.channels, events: S.settings.notify.events, items: S.notifications }; },
  save: () => settings.patch(),
  on: (fn) => dataListeners.add(fn),
  unread: () => S.notifications.filter((x) => !x.read).length,
  readAll: () => act("notify.readAll"),
};
const budget = {
  get db() { return S.settings.budget; },
  save: () => settings.patch(),
  spent(pid) { const day = new Date().toDateString(); return S.costs.filter((c) => new Date(c.startedAt).toDateString() === day && (!pid || c.projectId === pid)).reduce((s, c) => s + c.cost, 0); },
};
const guard = { get db() { return S.settings.guard; }, save: () => settings.patch() };
const knowledge = {
  list: (pid) => S.knowledge.filter((k) => k.projectId === pid).slice().reverse(),
  add: (pid, kind, text) => act("knowledge.add", pid, kind, text).catch(fail),
  toggle: (pid, id, on) => act("knowledge.toggle", id, on).catch(fail),
  remove: (pid, id) => act("knowledge.remove", id).catch(fail),
};

// ---------- 通知面板 ----------
function renderBell() {
  const n = notify.unread();
  $("#bellCount").textContent = n ? String(n) : "";
  if (!$("#notifPanel").classList.contains("open")) return;
  fill($("#notifPanel"),
    h("div", { class: "np-head" }, h("b", {}, "通知"), h("span", { class: "muted", style: "font-size:12px" }, "只有需要你参与或知情的事才会通知"),
      h("a", { class: "link", style: "margin-left:auto;font-size:12.5px", onclick: () => { closeNotif(); showView("settings"); sg.tab = "integrations"; renderSettings(); } }, "设置")),
    notify.db.items.length ? notify.db.items.slice(0, 30).map((x) => h("div", { class: "np-item" + (x.read ? "" : " unread"), onclick: () => { closeNotif(); if (x.key) location.hash = "#issue=" + x.key; } },
      h("span", { class: "np-dot k-" + x.kind }),
      h("div", { style: "flex:1;min-width:0" }, h("div", { class: "np-title" }, x.title), h("div", { class: "np-body" }, x.body),
        h("div", { class: "np-meta" }, ago(x.at), x.sent.length ? ` · 已推送：${x.sent.join("、")}` : " · 未配置推送渠道"))))
      : h("div", { class: "empty" }, "暂无通知"));
}
function closeNotif() { $("#notifPanel").classList.remove("open"); }
$("#bellBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  const open = $("#notifPanel").classList.toggle("open");
  renderBell();
  if (open) setTimeout(() => notify.readAll(), 1200);
});
document.addEventListener("click", (e) => { if (!$("#notifPanel").contains(e.target)) closeNotif(); });
notify.on(renderBell);

// ======================= 设置页扩展：标签页 + 通知 / 预算 / 安全护栏 =======================
const SETTINGS_TABS = [["run", "运行与模型", ["模型接入", "模型"]], ["integrations", "集成与通知", ["GitHub", "Linear", "Multica", "通知"]], ["safety", "预算与安全", ["预算", "安全护栏"]], ["capacity", "并发与配额", []], ["automation", "自动化", []]];
sg.tab = "run";
function numIn(v, on, attrs = {}) { const el = h("input", { type: "number", min: 0, style: "max-width:120px", ...attrs, onchange: (e) => on(Number(e.target.value) || 0) }); el.value = v; return el; }
function listEditor(arr, onSave, placeholder) {
  const el = h("textarea", { class: "prompt-area", style: "min-height:84px", placeholder, onchange: (e) => { arr.splice(0, arr.length, ...e.target.value.split("\n").map((x) => x.trim()).filter(Boolean)); onSave(); } }, arr.join("\n"));
  return el;
}
function notifySection() {
  const N = notify.db;
  return section("通知", "需求疑问由负责人当场答复，你只处理负责人管不了的事（受保护路径、测试或 CI 没过）和最终验收，这些会主动推送给你，不用一直盯着面板。",
    field("推送渠道", h("div", { class: "fields", style: "gap:8px" }, N.channels.map((c) => {
      const on = h("input", { type: "checkbox", disabled: c.builtin ? "" : null, onchange: (e) => { c.on = e.target.checked; notify.save(); renderSettings(); } });
      on.checked = c.on;
      const url = c.builtin ? null : h("input", { placeholder: c.type === "email" ? "接收邮箱，如 you@example.com" : "Webhook 地址", onchange: (e) => { c.url = e.target.value.trim(); notify.save(); } });
      if (url) url.value = c.url;
      return h("div", { class: "row", style: "flex-wrap:nowrap" }, h("label", { class: "check", style: "min-width:150px;align-items:center" }, on, h("span", {}, c.name)),
        url ?? h("span", { class: "muted", style: "font-size:12.5px" }, "面板内的通知中心，始终开启"),
        url ? h("button", { onclick: () => settings.patch().then(() => rpc("settings.testChannel", c.id)).then(() => toast(`已向「${c.name}」发送测试消息`, "ok")).catch(fail) }, "测试") : null);
    })), "飞书和企业微信可直接在消息里点击进入对应工作项"),
    field("通知哪些事", h("div", { class: "checks" }, Object.entries(NOTIFY_EVENTS).map(([k, label]) => checkboxP(N.events[k], (on) => { N.events[k] = on; notify.save(); }, label)))));
}
function budgetSection() {
  const B = budget.db;
  const meter = (spent, cap) => h("span", { class: "row", style: "gap:8px" }, h("span", { class: "covbar", style: "width:160px" }, h("i", { style: `width:${cap ? Math.min(100, (spent / cap) * 100) : 0}%;background:${cap && spent / cap > 0.85 ? "var(--failed)" : "var(--accent)"}` })),
    h("span", { class: "muted", style: "font-size:12.5px" }, `今日已用 ${usd(spent)}${cap ? ` / ${usd(cap)}` : ""}`));
  return section("预算", "全自动运行时的花费上限。超过后暂停发起新的运行并通知你，已在执行的会跑完当前阶段。",
    field("每日总预算（美元）", h("div", { class: "row" }, numIn(B.daily, (v) => { B.daily = v; budget.save(); renderSettings(); }), meter(budget.spent(), B.daily)), "填 0 表示不限制"),
    field("单个工作项上限", numIn(B.perIssue, (v) => { B.perIssue = v; budget.save(); }), "防止某个工作项反复返工消耗过多"),
    field("各项目每日预算", h("div", { class: "fields", style: "gap:8px" }, issuesApi.projects().map((p) => h("div", { class: "row" }, h("span", { style: "min-width:120px" }, p.name),
      numIn(B.perProject[p.id] ?? 0, (v) => { B.perProject[p.id] = v; budget.save(); renderSettings(); }), meter(budget.spent(p.id), B.perProject[p.id] ?? 0))))));
}
function guardSection() {
  const G = guard.db;
  const name = h("input", { placeholder: "名称，如 STRIPE_TEST_KEY", style: "max-width:240px" });
  const val = h("input", { type: "password", autocomplete: "off", placeholder: "值（只保存在服务端）", style: "max-width:240px" });
  return section("安全护栏", "智能体在服务器上自主执行命令、修改代码并合并 PR，这些规则限定它能做到哪一步。",
    field("执行隔离", h("div", { class: "radio-row" },
      [["worktree", "独立工作目录", "每个工作项在仓库的独立 worktree 中执行，互不干扰；但智能体能写本机上任何你有权限的文件"], ["sandbox", "独立工作目录 + 写入限制", "智能体只能修改所属工作项的目录（以及 git 数据、临时目录、工具缓存），其他项目和 Hub 自己的数据不可写。目前只支持 macOS"]].map(([v, t, d]) => {
        const sel = (G.isolation === "container" ? "sandbox" : G.isolation) === v;
        return h("div", { class: "radio-card" + (sel ? " sel" : ""), onclick: () => { G.isolation = v; guard.save(); renderSettings(); } }, h("b", {}, t), h("span", {}, d));
      })), "只限制写入，不限制读取；越界写入被拦下时会在工作项里留记录"),
    (G.isolation === "sandbox" || G.isolation === "container") ? field("额外允许写入的目录", listEditor(G.writeAllow ?? (G.writeAllow = []), guard.save, "每行一个绝对路径"), "默认已放开：工作项目录、git 数据、临时目录、~/.claude ~/.pi ~/.npm ~/.cache ~/Library/Caches 等工具状态和缓存") : null,
    field("网络访问", select([["open", "不限制"], ["allowlist", "仅允许访问白名单域名（尚未实现，选了也不生效）"]], G.network === "allowlist" ? "allowlist" : "open", (v) => { G.network = v; guard.save(); }, { style: "max-width:420px" }), "网络白名单还没有实现，目前智能体的网络访问不受限制"),
    field("密钥", h("div", { class: "fields", style: "gap:6px" },
      G.secrets.map((s) => h("div", { class: "row" }, h("code", {}, s.name), h("span", { class: "muted", style: "font-size:12.5px" }, `${s.scope} · ••••••••`),
        h("a", { class: "link", style: "font-size:12.5px;color:var(--failed);margin-left:auto", onclick: () => act("settings.removeSecret", s.name).then(renderSettings).catch(fail) }, "移除"))),
      h("div", { class: "row" }, name, val, h("button", { onclick: () => { if (!/^[A-Z][A-Z0-9_]*$/.test(name.value)) return toast("名称用大写字母、数字和下划线", "err"); if (!val.value) return toast("请填写值", "err"); act("settings.addSecret", name.value, val.value).then(() => { renderSettings(); toast("已保存，值只存在服务端", "ok"); }).catch(fail); } }, "添加"))),
      "智能体只能按名称引用，由 Hub 在执行时注入；密钥值不会出现在提示词、日志和对话记录里"),
    field("受保护分支", listEditor(G.protectedBranches, guard.save, "每行一个，支持通配符"), "智能体不能直接推送到这些分支，只能通过 PR 合并"),
    field("受保护路径", listEditor(G.protectedPaths, guard.save, "每行一个，支持通配符"), "PR 改动涉及这些路径时不会自动合并，必须由你确认"),
    field("自动合并上限", h("div", { class: "row" }, numIn(G.maxDiff, (v) => { G.maxDiff = v; guard.save(); }), h("span", { class: "muted", style: "font-size:12.5px" }, "行（增加 + 删除），超过则需要你确认")), null),
    field("资深评审代替人放行", (() => {
      const R = G.reviewer ?? null;
      const set = (patch) => { G.reviewer = patch ? { agent: "code-reviewer", size: true, paths: [], ...(G.reviewer ?? {}), ...patch } : null; guard.save(); renderSettings(); };
      return h("div", { class: "fields", style: "gap:6px" },
        h("div", { class: "row" }, select([["", "不使用（被拦下的都等你确认）"], ...(state.agents ?? S.agents ?? []).map((a) => [a.name, a.name])], R?.agent ?? "", (v) => set(v ? { agent: v } : null), { style: "max-width:320px" })),
        R ? h("div", { class: "checks" }, checkboxP(R.size, (on) => set({ size: on }), "改动超过行数上限时", "由它看整个 PR，通过即合并")) : null,
        R ? field("它还可以放行的受保护路径", listEditor(R.paths, () => set({}), "从上面的受保护路径里挑，每行一个"), "例如 **/migrations/**；没列出的受保护路径仍然要你确认") : null);
    })(), "被安全护栏拦下、且测试与 CI 都通过时，先交给这个智能体（建议用最强的模型）对整个 PR 做一次资深评审：结论通过就自动合并，需要修改就带着意见交回开发。每个工作项最多 2 次，之后交给你"),
    h("div", { class: "checks" }, checkboxP(G.requireTests, (on) => { G.requireTests = on; guard.save(); }, "测试未通过时禁止合并", "包括 Hotfix")),
    field("回滚", h("span", { style: "font-size:13px" }, "已合并的 PR 可以在工作项详情里一键回滚：自动创建并合并 revert PR，工作项回到「待规划」。")),
    field("面板访问", select([["token", "访问令牌（HUB_TOKEN）"], ["password", "账号密码登录"], ["sso", "单点登录（规划中）"]], G.access, (v) => { G.access = v; guard.save(); }, { style: "max-width:320px" }), "部署到服务器后务必开启，并通过 HTTPS 访问"));
}
const _renderSettings = renderSettings;
renderSettings = function () {
  if (holdWhileEditing("#settingsPage", renderSettings)) return;
  const tabs = () => h("div", { class: "seg", style: "margin-bottom:6px" }, SETTINGS_TABS.map(([v, l]) => h("button", { class: sg.tab === v ? "on" : "", onclick: () => { sg.tab = v; setHash("settings", { tab: v }); renderSettings(); } }, l)));
  if (sg.tab === "capacity") {
    fill($("#settingsPage"), h("div", { class: "studio-inner" }, h("div", { class: "ed-head" }, h("h2", {}, "平台设置")), tabs(), capacityPanel()));
    return;
  }
  if (sg.tab === "automation") {
    fill($("#settingsPage"), h("div", { class: "studio-inner" }, h("div", { class: "ed-head" }, h("h2", {}, "平台设置")), tabs(), h("div", { id: "automationPage" })));
    renderAutomation();
    return;
  }
  _renderSettings();
  const inner = $("#settingsPage .studio-inner");
  if (!inner) return;
  inner.append(...[notifySection(), budgetSection(), guardSection()].flat());
  const tabOf = (label) => SETTINGS_TABS.find((t) => t[2].includes(label))?.[0];
  inner.querySelectorAll(":scope > .ed-section").forEach((s) => { s.style.display = tabOf(s.querySelector(".lbl b")?.textContent) === sg.tab ? "" : "none"; });
  inner.querySelector(".ed-head")?.after(tabs());
};
