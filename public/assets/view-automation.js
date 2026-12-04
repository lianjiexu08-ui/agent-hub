// ======================= 自动化：哨兵 + 定时任务 =======================
const auto = (() => {
  // ---------- cron：支持 分 时 日 月 周 的常见写法（* / 数字 / */N / 逗号列表） ----------
  const match = (f, v) => f === "*" || f.split(",").some((p) => (p.startsWith("*/") ? v % Number(p.slice(2)) === 0 : Number(p) === v));
  function nextRun(cron, from = new Date()) {
    const [mi, ho, dm, mo, dw] = cron.trim().split(/\s+/);
    const d = new Date(from);
    d.setSeconds(0, 0);
    d.setMinutes(d.getMinutes() + 1);
    for (let n = 0; n < 60 * 24 * 370; n++) {
      if (match(mi, d.getMinutes()) && match(ho, d.getHours()) && match(dm, d.getDate()) && match(mo, d.getMonth() + 1) && match(dw, d.getDay())) return d;
      d.setMinutes(d.getMinutes() + 1);
    }
    return null;
  }
  function describe(cron) {
    const [mi, ho, , , dw] = cron.split(/\s+/);
    const W = "日一二三四五六";
    if (cron === "* * * * *") return "每分钟";
    if (/^\*\/\d+$/.test(mi) && ho === "*") return `每 ${mi.slice(2)} 分钟`;
    if (ho === "*" && /^\d+$/.test(mi)) return `每小时第 ${mi} 分`;
    if (/^\d+$/.test(ho) && /^\d+$/.test(mi)) return `${dw === "*" ? "每天" : `每周${dw.split(",").map((x) => W[x]).join("、")}`} ${ho.padStart(2, "0")}:${mi.padStart(2, "0")}`;
    return cron;
  }

  return {
    get: () => S.auto,
    onChange: (fn) => dataListeners.add(fn),
    describe, nextRun,
    stuck: (key) => (S.auto.state?.[key]?.level ? S.auto.state[key] : null),
    run: (id) => act("auto.run", id),
    saveJob: (j) => act("auto.saveJob", j),
    toggle: (id, on) => act("auto.toggle", id, on),
    remove: (id) => act("auto.remove", id),
    setRule: (k, p) => act("auto.setRule", k, p),
  };
})();

// ======================= 自动化页面 =======================
const au = { tab: "sentinel", edit: null };
const ACTIONS = [["create", "创建工作项"], ["regression", "回归验收（验收板块）"], ["sync", "同步 GitHub / Linear"], ["report", "管家汇总进展"], ["sentinel", "哨兵巡检"], ["lead", "项目负责人巡检"], ["retro", "每周复盘（返工归类、起草技能修改）"]];
const CRON_PRESETS = [["*/5 * * * *", "每 5 分钟"], ["0 * * * *", "每小时"], ["0 9 * * *", "每天 09:00"], ["0 18 * * 1-5".replace("1-5", "1,2,3,4,5"), "工作日 18:00"], ["0 10 * * 1", "每周一 10:00"]];
function renderAutomation() {
  if (holdWhileEditing("#automationPage", renderAutomation)) return;
  if (!viewActive("settings") || sg.tab !== "automation" || !$("#automationPage")) return;
  const A = auto.get();
  const health = issuesApi.health();
  const stuck = health.filter((x) => auto.stuck(x.key));
  const tabs = [["sentinel", "哨兵"], ["jobs", "定时任务"], ["log", "巡检记录"]];
  const tile = (cls, k, v, d) => h("div", { class: "tile " + cls }, h("div", { class: "k" }, k), h("div", { class: "v" }, v), d ? h("div", { class: "d" }, d) : null);
  const sentinelJob = A.jobs.find((j) => j.action === "sentinel");
  fill($("#automationPage"),
    h("div", { class: "center-head" }, h("h2", {}, "自动化"),
      h("div", { class: "seg" }, tabs.map(([v, l]) => h("button", { class: au.tab === v ? "on" : "", onclick: () => { au.tab = v; renderAutomation(); } }, l))),
      h("span", { class: "muted" }, "无人值守：哨兵定期巡检，发现卡住的任务自动处理，处理不了再逐级上报"),
      demoFlag()),
    h("div", { class: "tiles" },
      tile("running", "执行中的工作项", health.length, `心跳正常 ${health.filter((x) => x.idleMin < A.rules.heartbeat.minutes).length}`),
      tile(stuck.length ? "bad" : "", "哨兵处理中", stuck.length, stuck.map((x) => x.key).join("、") || "没有卡住的任务"),
      tile("", "上次巡检", sentinelJob?.lastAt ? ago(sentinelJob.lastAt) : "—", sentinelJob?.history[0]?.result ?? ""),
      tile("", "定时任务", A.jobs.filter((j) => j.on).length, `下一个：${(() => { const n = A.jobs.filter((j) => j.on && j.nextAt && j.action !== "sentinel").sort((a, b) => a.nextAt.localeCompare(b.nextAt))[0]; return n ? `${n.name} · ${new Date(n.nextAt).toLocaleString()}` : "—"; })()}`)),
    au.tab === "sentinel" ? sentinelView(A, health) : au.tab === "jobs" ? jobsView(A) : logView(A));
}
function sentinelView(A, health) {
  const R = A.rules;
  const num = (v, on, w = 70) => { const el = h("input", { type: "number", min: 1, style: `width:${w}px`, onchange: (e) => on(Math.max(1, Number(e.target.value) || 1)) }); el.value = v; return el; };
  const rule = (k, title, desc, body) => h("div", { class: "rule" },
    h("label", { class: "check", style: "flex:1" }, (() => { const c = h("input", { type: "checkbox", onchange: (e) => { auto.setRule(k, { on: e.target.checked }); renderAutomation(); } }); c.checked = R[k].on; return c; })(),
      h("span", {}, h("b", {}, title), h("small", {}, desc))), body ? h("div", { class: "rule-body" }, body) : null);
  return h("div", { class: "center-grid" },
    h("div", { class: "center-block" }, h("div", { class: "bh" }, "巡检规则"),
      h("div", { class: "panel-box" },
        rule("phaseTimeout", "阶段超时", "某个阶段持续太久，按处理链逐级升级：提醒智能体 → 重启当前阶段 → 改派 → 上报项目负责人",
          h("div", { class: "sla" }, PHASES.filter((p) => p.id === "do" || p.id === "test").map((p) => h("label", {}, p.label, num(R.phaseTimeout.sla[p.id], (v) => auto.setRule("phaseTimeout", { sla: { ...R.phaseTimeout.sla, [p.id]: v } }), 60), "分钟")))),
        rule("heartbeat", "无心跳", "运行期间长时间没有任何输出或工具调用，视为卡住，直接重启当前阶段", h("label", {}, num(R.heartbeat.minutes, (v) => auto.setRule("heartbeat", { minutes: v })), " 分钟无心跳")),
        rule("queueWait", "测试排队过久", "验收在测试队列等待太久，自动提升优先级", h("label", {}, "排队超过 ", num(R.queueWait.minutes, (v) => auto.setRule("queueWait", { minutes: v })), " 分钟")),
        rule("retryFailed", "失败自动重试", "运行失败且不是需求问题（如模型过载、网络错误），自动重试", h("label", {}, "最多重试 ", num(R.retryFailed.times, (v) => auto.setRule("retryFailed", { times: v })), " 次")),
        rule("watch", "交接检查", "每张未结束的工作项都要说得清在等谁：没人负责（孤儿）的按所在阶段接着推，到期没结果的按记录处理，一小时内最多自动恢复两次；等人超过项目设置的时间交给负责人代为决定（受保护路径、测试 / CI 没过除外）。关掉后只记录、不处理"))),
    h("div", { class: "center-block" }, h("div", { class: "bh" }, "执行中的工作项", h("span", { class: "muted" }, "心跳与阶段耗时")),
      h("div", { class: "panel-box" }, health.length ? health.map((x) => {
        const st = auto.stuck(x.key);
        const sla = R.phaseTimeout.sla[x.phase] ?? 30;
        const bad = !x.testing && (x.phaseMin >= sla || x.idleMin >= R.heartbeat.minutes);
        return h("div", { class: "feed-row" + (bad ? " fail" : ""), onclick: () => { location.hash = "#issue=" + x.key; } },
          h("span", { class: "busy-dot" + (x.idleMin < R.heartbeat.minutes ? " on" : "") }),
          h("span", { class: "ikey" }, x.key), h("span", { class: "b" }, `${x.title} · ${phaseLabel(x.phase)}`),
          h("span", { class: "muted", style: "font-size:12px;white-space:nowrap" }, `阶段 ${Math.round(x.phaseMin)}/${sla} 分 · 心跳 ${Math.round(x.idleMin)} 分前`),
          st ? h("span", { class: "tag", style: "color:var(--cancelled)" }, `已处理 ${st.level} 次`) : null);
      }) : h("div", { class: "empty" }, "没有执行中的工作项"))));
}
function jobsView(A) {
  const e = au.edit;
  const form = e ? (() => {
    const name = h("input", { placeholder: "名称", oninput: (ev) => (e.name = ev.target.value) }); name.value = e.name ?? "";
    const cron = h("input", { placeholder: "cron：分 时 日 月 周", style: "max-width:200px;font-family:var(--mono)", oninput: (ev) => { e.cron = ev.target.value; hint.textContent = auto.nextRun(e.cron) ? `${auto.describe(e.cron)} · 下次 ${auto.nextRun(e.cron).toLocaleString()}` : "表达式无效"; } }); cron.value = e.cron ?? "0 9 * * *";
    const hint = h("span", { class: "muted", style: "font-size:12.5px" }, auto.nextRun(cron.value) ? `${auto.describe(cron.value)} · 下次 ${auto.nextRun(cron.value).toLocaleString()}` : "");
    e.params ??= { title: "", description: "", assignee: "" };
    const pt = h("input", { placeholder: "工作项标题，可用 {date}", oninput: (ev) => (e.params.title = ev.target.value) }); pt.value = e.params.title;
    const pd = h("textarea", { placeholder: "描述与验收标准（会参与需求评分，越具体越好）", oninput: (ev) => (e.params.description = ev.target.value) }, e.params.description);
    return h("div", { class: "card", style: "margin-bottom:12px" }, h("div", { class: "fields" },
      field("名称", name),
      field("执行时间", h("div", { class: "row" }, select([["", "常用…"], ...CRON_PRESETS], "", (v) => { if (v) { cron.value = v; e.cron = v; cron.dispatchEvent(new Event("input")); } }, { style: "width:auto" }), cron, hint)),
      field("动作", select(ACTIONS.filter((a) => !["sentinel", "lead"].includes(a[0])), e.action ?? "create", (v) => { e.action = v; renderAutomation(); }, { style: "max-width:280px" })),
      ["create", "regression"].includes(e.action ?? "create") ? field("项目", select(issuesApi.projects().map((p) => [p.id, `${p.key} · ${p.name}`]), e.projectId ?? curProject()?.id, (v) => (e.projectId = v), { style: "max-width:280px" })) : null,
      (e.action ?? "create") === "create" ? [field("工作项标题", pt), field("描述", pd), field("负责人", select([["", "交给项目负责人分派"], ...agentNames().map((n) => [n, n])], e.params.assignee, (v) => (e.params.assignee = v), { style: "max-width:280px" }))] : null,
      h("div", { class: "row", style: "justify-content:flex-end" }, h("button", { onclick: () => { au.edit = null; renderAutomation(); } }, "取消"),
        h("button", { class: "primary", onclick: () => auto.saveJob({ action: "create", projectId: curProject()?.id, ...e, cron: cron.value }).then(() => { au.edit = null; renderAutomation(); toast("定时任务已保存", "ok"); }).catch(fail) }, "保存"))));
  })() : h("div", { style: "margin-bottom:10px" }, h("button", { class: "primary", onclick: () => { au.edit = { action: "create", cron: "0 9 * * 1" }; renderAutomation(); } }, "+ 新建定时任务"));
  return [form, h("div", { class: "panel-box" }, h("table", { class: "lc-table", style: "border:none" },
    h("thead", {}, h("tr", {}, ["", "名称", "执行时间", "动作", "下次运行", "最近结果", ""].map((x) => h("th", {}, x)))),
    h("tbody", {}, A.jobs.map((j) => {
      const sw = h("input", { type: "checkbox", disabled: j.system ? "" : null, onchange: (ev) => { auto.toggle(j.id, ev.target.checked); renderAutomation(); } }); sw.checked = j.on;
      const last = j.history[0];
      return h("tr", { style: "cursor:default" },
        h("td", {}, sw),
        h("td", {}, h("b", {}, j.name), j.system ? h("span", { class: "tag", style: "margin-left:6px" }, "系统") : null,
          j.projectId ? h("div", { class: "muted", style: "font-size:12px" }, issuesApi.project(j.projectId)?.name ?? "") : null),
        h("td", {}, auto.describe(j.cron), h("div", { class: "muted", style: "font-size:11.5px;font-family:var(--mono)" }, j.cron)),
        h("td", { style: "font-size:12.5px" }, j.action === 'flow-scan' ? '检查水位并按项目限额补单' : ACTIONS.find((a) => a[0] === j.action)?.[1]),
        h("td", { style: "font-size:12.5px" }, j.on && j.nextAt ? (["sentinel", "lead"].includes(j.action) ? "持续" : new Date(j.nextAt).toLocaleString()) : "—"),
        h("td", { style: "font-size:12.5px" }, last ? h("span", { class: last.ok ? "" : "err-text" }, `${last.result} · ${ago(last.at)}`) : h("span", { class: "muted" }, "尚未运行")),
        h("td", { style: "white-space:nowrap" }, h("button", { onclick: () => auto.run(j.id).then(() => { renderAutomation(); toast(`已运行「${j.name}」`, "ok"); }) }, "立即运行"),
          !j.system ? [" ", h("button", { onclick: () => { au.edit = JSON.parse(JSON.stringify(j)); renderAutomation(); } }, "编辑"), " ",
            h("button", { class: "danger", onclick: () => { if (confirm(`删除定时任务「${j.name}」？`)) { auto.remove(j.id); renderAutomation(); } } }, "删除")] : null));
    }))))];
}
function logView(A) {
  const K = { nudge: "提醒", restart: "重启", reassign: "改派", escalate: "上报", boost: "提速", upgrade: "升级模型", retry: "重试", remind: "提醒你", watch: "交接检查", job: "定时" };
  return h("div", { class: "panel-box" }, A.log.length ? A.log.slice(0, 100).map((l) => h("div", { class: "feed-row" + (["reassign", "escalate"].includes(l.kind) ? " fail" : ""), onclick: () => { if (l.key) location.hash = "#issue=" + l.key; } },
    h("span", { class: "tag" }, K[l.kind] ?? l.kind), h("span", { class: "b", title: l.text }, l.text), h("span", { class: "time" }, ago(l.at))))
    : h("div", { class: "empty" }, "还没有记录"));
}
auto.onChange(() => { if (viewActive("settings") && sg.tab === "automation") debounce("automation", renderAutomation, 150); });
