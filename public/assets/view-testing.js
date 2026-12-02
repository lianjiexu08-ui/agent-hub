// ======================= 验收板块 UI =======================
/**
 * 验收板块只看验收运行和结论（「做出来的东西靠不靠谱」），从上到下：
 * 1. 出问题的：连续没通过、超时、预览起不来
 * 2. 正在跑：一次运行一行，用到第几条用例、哪个浏览器、当前步骤（工作项走到哪一步在任务中心）
 * 3. 历史：默认按工作项合并，可按结果 / 类型筛选
 * 等你验收的在首页收件箱和看板「待你验收」列
 * 浏览器、并行数、测试环境这些配置在「设置」里；需求评分在「洞察」，标准覆盖在工作项详情的「验收材料」
 */
const tq = { view: "main", result: "all", kind: "all", group: true, open: new Set(), histN: 20 };
const RUN_STATUS = { queued: ["排队中", "s-pending"], running: ["执行中", "s-running"], passed: ["通过", "s-completed"], failed: ["未通过", "s-failed"], cancelled: ["已取消", "s-cancelled"] };
const runBadge2 = (s) => h("span", { class: "badge " + RUN_STATUS[s][1] }, RUN_STATUS[s][0]);
const caseCount = (r) => `${r.cases.filter((c) => c.status === "passed").length}/${r.cases.length}`;
const runDur = (a, b) => { if (!a) return "—"; const s = Math.round(((b ? new Date(b) : new Date()) - new Date(a)) / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`; };
/** 两类运行：合并前检查（不开浏览器的代码层检查）、验收（合并后；有测试环境时开浏览器） */
const runKind = (r) => (isCheck(r) ? "合并前检查" : "验收");
const runner = (r) => (r.browser === "local" ? "远程 Chrome" : r.browser ? `浏览器 ${r.browser}` : "不开浏览器");
const runIssue = (r) => (S.issues ?? []).find((i) => (i.hubKey ?? i.key) === r.issueKey);
/** 用例标题里的 **加粗**：渲染出来，不显示星号 */
const mdInline = (t) => String(t ?? "").split(/\*\*([^*]+)\*\*/).map((x, n) => (n % 2 ? h("b", {}, x) : x.replace(/`/g, "")));
/** 一次运行为什么没通过：未通过的用例 > 没验完 > 超时 / 预览失败 */
/**
 * 一次验收的结论：pass 通过 · defect 发现缺陷 · unverified 没验完（没跑起来、超时、验不了）。
 * 「没验完」不是代码有问题，不能和发现缺陷混在一起数——否则一条本机验不了的标准会显示成「连续 19 次未通过」
 */
function qaVerdict(r) {
  if (r.status === "passed") return "pass";
  const infra = /没有汇报这条用例|测试运行(失败|已取消)/;
  return r.cases.some((c) => c.status === "failed" && !infra.test(c.note ?? "")) ? "defect" : "unverified";
}
function failWhy(r) {
  const bad = r.cases.filter((c) => c.status === "failed");
  if (bad.length) return bad.map((c) => plainMd(c.title)).join("；");
  const unver = r.cases.filter((c) => c.status === "unverified").length;
  if (r.timedOut) return `超过验收时限${unver ? `，${unver} 条没验完` : ""}`;
  if (r.previewError) return `预览没有启动成功：${r.previewError}`;
  if (unver) return `${unver} 条没验完（没发现缺陷）`;
  return r.wait ?? "";
}
async function renderTesting() {
  if (!viewActive("testing")) return;
  if (holdWhileEditing("#testingPage", renderTesting)) return;
  const S = qa.settings();
  if (tq.view === "settings") {
    fill($("#testingPage"),
      h("div", { class: "center-head" }, h("a", { class: "link", onclick: () => { tq.view = "main"; renderTesting(); } }, "← 验收"), h("h2", {}, "验收设置"), demoFlag()),
      envView(S));
    return;
  }
  const runs = qa.runs(curProject()?.id);
  const queued = runs.filter((r) => r.status === "queued").sort((a, b) => prioOrder(a.priority) - prioOrder(b.priority) || Number(b.hotfix) - Number(a.hotfix) || a.queuedAt.localeCompare(b.queuedAt));
  const running = runs.filter((r) => r.status === "running");
  const done = runs.filter((r) => !["queued", "running"].includes(r.status)).sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""));
  const all = await issuesApi.list(curProject()?.id);
  const keyOf = (i) => i.hubKey ?? i.key;
  const activeRun = new Map([...queued, ...running].map((r) => [r.issueKey, r]));
  // 每个工作项结束了的运行（新的在前，不算取消的）
  const byIssue = new Map();
  for (const r of done) if (r.status !== "cancelled") (byIssue.get(r.issueKey) ?? byIssue.set(r.issueKey, []).get(r.issueKey)).push(r);

  // ---- 顶部：一行数字 ----
  const busyB = running.filter((r) => r.browser).length;
  const busyC = running.length - busyB;
  const week = Date.now() - 7 * 86400000;
  const weekIssues = [...byIssue.values()].map((rs) => rs.filter((r) => Date.parse(r.endedAt ?? "") >= week)).filter((rs) => rs.length);
  // 没发现过缺陷就算干净（没验完不算没通过）
  const clean = weekIssues.filter((rs) => rs.every((r) => qaVerdict(r) !== "defect")).length;
  const stat = (k, v, cls = "") => h("span", { class: "acc-stat" }, h("span", { class: "muted" }, k), h("b", { class: cls }, v));
  const head = h("div", { class: "center-head" }, h("h2", {}, "验收"),
    h("div", { class: "acc-stats" },
      stat("执行中", running.length, running.length ? "s-running" : ""), stat("排队", queued.length),
      stat("测试槽位", `${busyC}/${S.schedule === "serial" ? 1 : (S.ciParallel ?? S.maxParallel)}`), stat("浏览器槽位", `${busyB}/${S.browser === "local" ? 1 : S.maxParallel}`),
      h("span", { class: "acc-stat", title: "最近 7 天结束过运行的工作项里，没有一次发现缺陷的（没验完不算）" }, h("span", { class: "muted" }, "近 7 天"), h("b", {}, `${clean}/${weekIssues.length}`), h("span", { class: "muted" }, "个工作项一次通过"))),
    demoFlag(""),
    h("button", { class: "ghost", style: "margin-left:auto", onclick: () => { tq.view = "settings"; renderTesting(); } }, "⚙ 设置"));

  // ---- 出问题的：只看验收结论（等你验收的在首页收件箱和看板「待你验收」列） ----
  const bad = [];
  for (const i of all) {
    if (["done", "canceled"].includes(i.status)) continue;
    const rs = byIssue.get(keyOf(i)) ?? [];
    const last = rs[0];
    if (!last || last.status !== "failed") continue;
    // 连续计数只数同一种结论：一直发现缺陷是开发的问题，一直没验完是验证本身的问题（多半要别的单的数据）
    const v = qaVerdict(last);
    const streak = rs.findIndex((r) => qaVerdict(r) !== v);
    const n = streak < 0 ? rs.length : streak;
    if (n >= 2 || last.timedOut || last.previewError) {
      const now = activeRun.get(keyOf(i)) ? "正在重新验收" : i.now ? `${i.now.who} 在修` : "";
      bad.push({ i, r: last, n, tag: last.previewError ? "预览没起来" : last.timedOut ? "验收超时" : v === "defect" ? `连续 ${n} 次发现缺陷` : `连续 ${n} 次没验完`, why: failWhy(last), note: now });
    }
  }
  bad.sort((a, b) => b.n - a.n || prioOrder(a.i.priority) - prioOrder(b.i.priority));
  const badRow = (a) => h("div", { class: "acc-row", onclick: () => openRun(a.r.id) },
    h("span", { class: "lstate fail" }, a.tag),
    h("span", { class: "acc-title" }, prio(a.i.priority), h("span", { class: "ikey" }, a.i.key), h("span", { class: "t", title: a.i.title }, a.i.title)),
    h("span", { class: "acc-why err-text", title: a.why }, a.why),
    h("span", { class: "muted acc-note" }, a.note),
    h("button", { onclick: (e) => { e.stopPropagation(); openRun(a.r.id); } }, "看记录"));
  const attnBlock = h("div", { class: "center-block" },
    h("div", { class: "bh" }, "出问题的", h("span", { class: "muted" }, bad.length ? `${bad.length} 个工作项 · 连续发现缺陷、连续没验完、超时、预览起不来` : "")),
    bad.length ? h("div", { class: "panel-box acc-list" }, bad.map(badRow))
      : h("div", { class: "acc-empty" }, "没有反复失败的验收。"));

  // ---- 正在跑 / 排队的运行：一次运行一行（工作项走到哪一步在任务中心看） ----
  const runRow = (r) => {
    const cur = r.cursor && r.cases[r.cursor.c];
    const step = cur?.steps[r.cursor.s];
    return h("div", { class: "acc-row run", onclick: () => openRun(r.id) },
      runBadge2(r.status),
      h("span", { class: "acc-title" }, prio(r.priority), h("span", { class: "ikey" }, qaShownKey(r)), r.hotfix ? h("span", { class: "label hot" }, "⚡") : null, h("span", { class: "t", title: r.title }, r.title)),
      h("span", { class: "muted acc-kind" }, runKind(r), " · ", runner(r)),
      r.status === "running"
        ? h("div", { class: "acc-live" },
            h("span", { class: "t" }, `用例 ${r.cursor ? r.cursor.c + 1 : 0}/${r.cases.length} · ${runDur(r.startedAt)}`),
            r.previewUrl ? envLink(r, "预览") : null,
            r.previewError ? h("span", { class: "err-text", title: r.previewError }, "预览没起来") : null,
            step || cur ? h("span", { class: "acc-cur muted", title: step?.desc ?? cur.title }, step?.desc ?? plainMd(cur.title)) : null)
        : h("div", { class: "acc-live muted" }, h("span", { class: "t", title: r.wait ?? "" }, r.wait ?? `已排队 ${runDur(r.queuedAt)}`)));
  };
  const live = [...running, ...queued];
  const progBlock = h("div", { class: "center-block" },
    h("div", { class: "bh" }, "正在跑", h("span", { class: "muted" }, `${running.length} 个执行中 · ${queued.length} 个排队`),
      h("a", { class: "link", style: "margin-left:auto;font-size:12.5px;font-weight:400", onclick: () => showView("center") }, "工作项走到哪一步，看任务中心 →")),
    live.length ? h("div", { class: "panel-box acc-list" }, live.map(runRow)) : h("div", { class: "acc-empty" }, "现在没有在跑的验收"));

  fill($("#testingPage"), head, attnBlock, progBlock, historyBlock(done));
}

/** 预览地址：运行中可以点开；结束后预览已关闭，只显示地址 */
function envLink(r, label) {
  if (!r.previewUrl) return null;
  return r.status === "running"
    ? h("a", { class: "link", href: r.previewUrl, target: "_blank", rel: "noopener", title: `在新标签页打开这个分支的预览：${r.previewUrl}`, onclick: (e) => e.stopPropagation() }, label ?? r.previewUrl, " ↗")
    : h("span", { class: "muted", title: "验收结束后预览已关闭" }, label ?? r.previewUrl, "（已关闭）");
}

const TRIGGER = { lifecycle: "交付后", hotfix: "Hotfix", "post-merge": "合并后", manual: "手动", regression: "回归" };
const ISSUE_STAGE = { in_review: "已进入评审", done: "已完成", canceled: "已取消", in_progress: "回到执行", todo: "回到待办", backlog: "回到待规划" };
/** 历史：默认一个工作项一行（最近一次），展开看每一次 */
function historyBlock(done) {
  const rs = done.filter((r) => (tq.result === "all" || r.status === tq.result) && (tq.kind === "all" || runKind(r) === tq.kind));
  const seg = (k, opts) => h("div", { class: "seg" }, opts.map(([v, l]) => h("button", { class: tq[k] === v ? "on" : "", onclick: () => { tq[k] = v; tq.histN = 20; renderTesting(); } }, l)));
  const cells = (r, child) => {
    const issue = runIssue(r);
    const why = r.status === "failed" ? failWhy(r) : "";
    return [
      h("td", { class: "acc-hcell", title: r.title }, child ? h("span", { class: "muted" }, `└ 第 ${child} 次`) : [h("span", { class: "ikey" }, qaShownKey(r)), " ", r.hotfix ? h("span", { class: "label hot" }, "⚡ ") : null, r.title]),
      h("td", { class: "muted", title: `${TRIGGER[r.trigger] ?? r.trigger}触发 · ${runner(r)}` }, runKind(r)),
      h("td", {}, runBadge2(r.status), !child && r.status === "passed" && issue && ISSUE_STAGE[issue.status] ? h("span", { class: "muted", style: "font-size:12px;margin-left:6px" }, "→ ", ISSUE_STAGE[issue.status]) : null),
      h("td", { class: r.status === "passed" ? "ok-text" : r.status === "failed" ? "err-text" : "muted" }, caseCount(r)),
      h("td", { class: why ? "err-text" : "muted", title: why }, why || "—"),
      h("td", { class: "muted" }, runDur(r.startedAt, r.endedAt)),
      h("td", { class: "muted", title: r.endedAt ? new Date(r.endedAt).toLocaleString() : "" }, r.endedAt ? ago(r.endedAt) : "—"),
    ];
  };
  let rows;
  let total;
  if (tq.group) {
    const groups = new Map();
    for (const r of rs) (groups.get(r.issueKey) ?? groups.set(r.issueKey, []).get(r.issueKey)).push(r);
    const list = [...groups.values()];
    total = list.length;
    rows = list.slice(0, tq.histN).flatMap((g) => {
      const open = tq.open.has(g[0].issueKey);
      const fails = g.filter((r) => r.status === "failed").length;
      const top = h("tr", { onclick: () => openRun(g[0].id) }, cells(g[0]));
      if (g.length > 1) top.firstChild.append(h("a", { class: "link acc-more", title: "", onclick: (e) => { e.stopPropagation(); open ? tq.open.delete(g[0].issueKey) : tq.open.add(g[0].issueKey); renderTesting(); } },
        `${open ? "▾" : "▸"} 共 ${g.length} 次${fails ? `，${fails} 次未通过` : ""}`));
      return [top, open ? g.slice(1).map((r, n) => h("tr", { class: "acc-child", onclick: () => openRun(r.id) }, cells(r, g.length - 1 - n))) : null];
    });
  } else {
    total = rs.length;
    rows = rs.slice(0, tq.histN).map((r) => h("tr", { onclick: () => openRun(r.id) }, cells(r)));
  }
  return h("div", { class: "center-block" },
    h("div", { class: "bh acc-hhead" }, "历史", h("span", { class: "muted" }, tq.group ? `${total} 个工作项 · ${rs.length} 次` : `${total} 次`),
      h("span", { style: "margin-left:auto" }),
      seg("result", [["all", "全部"], ["failed", "未通过"], ["passed", "通过"]]),
      seg("kind", [["all", "全部类型"], ["合并前检查", "合并前检查"], ["验收", "验收"]]),
      checkboxP(tq.group, (on) => { tq.group = on; renderTesting(); }, "按工作项合并")),
    h("div", { class: "panel-box" }, h("table", { class: "lc-table acc-hist" },
      h("colgroup", {}, ["", "96px", "170px", "60px", "32%", "86px", "92px"].map((w) => h("col", w ? { style: `width:${w}` } : {}))),
      h("thead", {}, h("tr", {}, ["工作项", "类型", "结果", "用例", "未通过原因", "用时", "结束"].map((x) => h("th", {}, x)))),
      h("tbody", {}, rows.length ? rows : h("tr", {}, h("td", { colspan: 7, class: "muted" }, done.length ? "没有符合筛选条件的记录" : "还没有验收记录")))),
      total > tq.histN ? h("div", { style: "padding:8px 12px" }, h("a", { class: "link", onclick: () => { tq.histN += 30; renderTesting(); } }, `再显示 ${Math.min(30, total - tq.histN)} 条`)) : null));
}

/** 需求评分（洞察页用）：低分在前 */
function qualityView(qs) {
  const rows = qs.slice().sort((a, b) => a[1].score - b[1].score);
  return h("div", { class: "panel-box" }, h("table", { class: "lc-table", style: "border:none" },
    h("thead", {}, h("tr", {}, h("th", {}, "工作项"), h("th", {}, "评分"), ["目标清晰", "验收标准", "边界与异常", "范围", "可测性"].map((d) => h("th", {}, d)), h("th", {}, "状态"))),
    h("tbody", {}, rows.length ? rows.map(([i, q]) => h("tr", { onclick: () => { location.hash = "#issue=" + i.key; } },
      h("td", {}, h("div", { class: "lc-title" }, h("span", { class: "ikey" }, i.key), i.title)),
      h("td", {}, h("span", { class: "score " + (q.score >= 80 ? "hi" : q.score >= 60 ? "mid" : "lo") }, q.score)),
      q.dims.map((d) => h("td", {}, d.ok ? h("span", { class: "ok-text" }, "✓") : h("span", { class: "err-text", title: d.tip }, "✕"))),
      h("td", { style: "font-size:12.5px" }, q.score >= 60 ? h("span", { class: "muted" }, "可执行") : h("span", { class: "muted" }, "会按保守理解执行"))))
      : h("tr", {}, h("td", { colspan: 8, class: "muted" }, "没有进行中或待办的工作项")))));
}

function envView(S) {
  const set = (p) => { qa.setSettings(p); renderTesting(); };
  const db = qa.get();
  return h("div", { class: "center-grid" },
    h("div", { class: "center-block" }, h("div", { class: "bh" }, "浏览器"),
      h("div", { class: "panel-box", style: "padding:14px" }, h("div", { class: "fields" },
        h("div", { class: "radio-row" },
          h("div", { class: "radio-card" + (S.browser === "pool" ? " sel" : ""), onclick: () => set({ browser: "pool" }) }, h("b", {}, "服务器上的浏览器"), h("span", {}, "Hub 在服务器上用本机 Chrome 为每次验收开一个独立的浏览器会话（cookie、存储互不干扰），可并行验收")),
          h("div", { class: "radio-card" + (S.browser === "local" ? " sel" : ""), onclick: () => set({ browser: "local" }) }, h("b", {}, "远程 Chrome"), h("span", {}, "你电脑上的 Chrome 安装 DevEye 扩展后连接到服务器，在你眼前执行，一次一个"))),
        // CI 验收不开浏览器、互不干扰，可以多开；浏览器验收另外限（共用 8100 时本来就一个一个来）
        field("测试槽位（同时跑的不开浏览器的运行）", (() => { const el = h("input", { type: "number", min: 1, max: 16, style: "max-width:100px", onchange: (e) => set({ ciParallel: Math.max(1, Math.min(16, Number(e.target.value) || 1)) }) }); el.value = S.ciParallel ?? S.maxParallel; return el; })(), "合并前检查，以及没有测试环境时的代码层验收，同时最多运行几个"),
        S.browser === "pool" ? [
          field("浏览器槽位（同时跑的页面验收）", (() => { const el = h("input", { type: "number", min: 1, max: 8, style: "max-width:100px", onchange: (e) => set({ maxParallel: Math.max(1, Math.min(8, Number(e.target.value) || 1)) }) }); el.value = S.maxParallel; return el; })(), "要开浏览器的页面验收同时最多运行几个"),
          checkboxP(S.headless, (on) => set({ headless: on }), "无界面模式（headless）", "关闭后会弹出可见的浏览器窗口"),
          field("浏览器驱动", select([["builtin", "内置（推荐）：Hub 自带，直接驱动本机 Chrome"], ["deveye", "DevEye：需单独安装 DevEye"]], S.engine ?? "builtin", (v) => set({ engine: v }), { style: "max-width:360px" }),
            (S.engine ?? "builtin") === "deveye" ? (db.engine === "deveye" ? "✓ 已就绪：Hub 会托管 DevEye 服务端，为每次验收创建无头浏览器" : "DevEye 不可用，暂时改用内置驱动。需要本机能运行 deveye 命令，并填写下面的扩展目录")
              : db.browserReady ? "✓ 已就绪：找到了本机 Chrome" : "没有找到 Chrome：请安装 Google Chrome，或在下面填写 Chrome / Chromium 的路径"),
          (S.engine ?? "builtin") === "deveye"
            ? field("DevEye 扩展目录", (() => { const el = h("input", { placeholder: "/path/to/DevEye/packages/chrome-extension/dist", onchange: (e) => set({ deveyeExtension: e.target.value.trim() }) }); el.value = S.deveyeExtension ?? ""; return el; })(), "DevEye Chrome 扩展构建产物（dist）的目录")
            : field("Chrome 路径", (() => { const el = h("input", { placeholder: "留空自动查找，如 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome", onchange: (e) => set({ chromePath: e.target.value.trim() }) }); el.value = S.chromePath ?? ""; return el; })(), "Chrome、Chromium、Edge 均可"),
        ] : h("div", { class: "callout" }, h("span", { class: "busy-dot on" }), db.deveyeInstalled ? "服务器上已安装 DevEye" : "服务器上未检测到 DevEye（deveye 命令）", h("span", { class: "muted", style: "font-size:12.5px" }, "在 DevEye 扩展里填写服务器地址（ws://<服务器>:9888）和令牌")),
        field("调度方式", select([["auto", "自动：互不冲突的验收并行执行"], ["serial", "串行：一次只执行一个"]], S.schedule, (v) => set({ schedule: v }), { style: "max-width:360px" }), "冲突判断：同一环境下测试账号相同，或会修改同一类数据（订单、登录会话、内容）"),
        S.browser === "pool" ? field("实例", db.browsers.length ? h("div", { class: "chips" }, db.browsers.map((b) => h("span", { class: "tag" }, `${b.id} · ${b.status === "busy" ? "执行中" : "空闲"}`))) : h("span", { class: "muted", style: "font-size:12.5px" }, "按需创建，空闲超时后自动回收")) : null))),
    h("div", { class: "center-block" }, h("div", { class: "bh" }, "测试环境", h("span", { class: "muted" }, "按项目配置")),
      h("div", { class: "panel-box" }, issuesApi.projects().map((p) => {
        const e = db.envs[p.id] ?? { baseUrl: "", preview: "", accounts: [] };
        const inp = (k, ph) => { const el = h("input", { placeholder: ph, onchange: (ev) => qa.setEnv(p.id, { [k]: ev.target.value }) }); el.value = e[k] ?? ""; return el; };
        const acc = h("input", { placeholder: "qa-user-1, qa-user-2", onchange: (ev) => qa.setEnv(p.id, { accounts: ev.target.value.split(/[,，]/).map((x) => x.trim()).filter(Boolean) }) });
        acc.value = (e.accounts ?? []).join(", ");
        return h("div", { class: "proj-row", style: "cursor:default" }, pbadge(p), h("div", { class: "meta fields", style: "gap:8px" }, h("b", {}, p.name),
          field("测试地址", inp("baseUrl", "https://staging.example.com")),
          field("PR 预览地址", inp("preview", "https://pr-{pr}.preview.example.com"), "有 PR 时优先在预览环境验收，{pr} 会替换为 PR 编号；不同 PR 互不冲突"),
          field("本地预览命令", inp("previewCmd", "scripts/preview.sh"), "配置后，每次验收前 Hub 在该工作项的 worktree 里执行这条命令，启动本分支的前后端，验收结束自动关闭。命令拿到 PREVIEW_PORT（前端）、PREVIEW_API_PORT（后端）、HUB_ISSUE_SLUG（用于隔离数据库等），需前台运行；就绪以前端地址可访问为准（最多 3 分钟）。优先于上面两个地址"),
          field("测试账号", acc, "会写进验收任务交给测试智能体，请只填测试专用账号")));
      }))));
}

// ---------- 验收详情（抽屉） ----------
let qaOpen = null;
function openRun(id) {
  qaOpen = id;
  runSig = "";
  ui.focusReturn = document.activeElement;
  $("#qaDrawer").classList.add("open");
  $("#qaDrawer").setAttribute("aria-hidden", "false");
  $("#scrim").classList.add("open");
  renderRun();
  $("#qaDrawer").focus({ preventScroll: true });
}
function closeRun() { qaOpen = null; $("#qaDrawer").classList.remove("open"); $("#qaDrawer").setAttribute("aria-hidden", "true"); if (!ui.openKey) $("#scrim").classList.remove("open"); restoreFocus(); }
/** 验收详情里人手动展开 / 收起的用例（按验收 id + 用例 id 记），重绘后保持 */
const runOpen = new Map();
let runSig = "";
function renderRun() {
  const r = qaOpen && qa.run(qaOpen);
  if (!r) return;
  if (r.lite) qa.loadFull(r.id, () => { runSig = ""; renderRun(); });
  // 内容没变就不重绘：结束的验收不会再变；进行中的只在步骤推进时重绘
  const sig = JSON.stringify([r.id, r.status, r.wait, r.cursor, r.cases.map((c) => [c.status, c.steps.length, c.steps.filter((x) => x.status).length])]);
  if (sig === runSig && $("#qaDrawer").children.length) return;
  runSig = sig;
  const keepScroll = $("#qaDrawer").scrollTop;
  const bad = r.cases.filter((c) => c.status === "failed").length;
  const unver = r.cases.filter((c) => c.status === "unverified").length;
  fill($("#qaDrawer"),
    h("div", { class: "dr-head" }, h("a", { onclick: () => { closeRun(); location.hash = "#issue=" + qaShownKey(r); } }, qaShownKey(r)), h("span", {}, isCheck(r) ? "/ 合并前检查" : "/ 验收"), runBadge2(r.status),
      h("span", { style: "margin-left:auto" }),
      ["queued", "running"].includes(r.status) ? h("button", { class: "danger", onclick: () => { qa.cancel(r.id); } }, "取消") : h("button", { onclick: () => qa.rerun(r.id).then((nid) => { openRun(nid); toast("已重新加入验收队列"); }).catch(fail) }, "重新运行"),
      h("button", { onclick: closeRun }, "✕")),
    h("h2", { style: "margin:10px 0 6px;font-size:19px" }, r.title),
    kv(["触发", { lifecycle: "合并前检查", manual: "手动重跑", hotfix: "Hotfix", "post-merge": "合并到本地后的页面验收" }[r.trigger] ?? r.trigger,
      "浏览器", r.browser === "local" ? "远程 Chrome（你的浏览器经 DevEye 扩展连接）" : r.browser ? `内置浏览器 ${r.browser}` : r.status === "queued" && r.web !== false && r.env !== "CI" ? "待分配" : "不开浏览器（代码层）",
      ...(r.previewUrl || r.previewError ? ["预览", r.previewError ? h("span", { class: "err-text" }, "没有启动成功：", r.previewError) : envLink(r)]
        : r.env && r.env !== "CI" && r.env !== "preview" ? ["环境", h("code", {}, r.env)] : []),
      ...(r.account ? ["测试账号", r.account] : []), ...(r.mutates.length ? ["会修改", r.mutates.join("、")] : []),
      "用时", `${runDur(r.startedAt, r.endedAt)}${r.queuedAt && r.startedAt ? `（排队 ${runDur(r.queuedAt, r.startedAt)}）` : ""}`,
      "结果", ["passed", "failed"].includes(r.status) ? `用例 ${caseCount(r)} 通过${bad ? `，${bad} 个未通过` : ""}` : r.wait ?? "执行中…"]),
    r.status === "failed" ? h("div", { class: "callout warn", style: "margin-top:12px" }, bad
      ? "未通过的用例和复现步骤已写回工作项，智能体会回到「执行」阶段修复后重新验收。"
      : `${unver} 条没验完（没发现缺陷）：测试没跑起来的会自动补验；本机验不了的按通过处理（这条是改规则前的老记录）；补验两次仍验不了交给项目负责人裁定。`) : null,
    h("div", { class: "section-title" }, "用例"),
    r.cases.map((c, n) => h("details", { class: "case " + (c.status ?? "pending"),
      open: (runOpen.has(`${r.id}/${c.id}`) ? runOpen.get(`${r.id}/${c.id}`) : c.status === "failed" || (r.cursor && r.cursor.c === n)) || null,
      ontoggle: (e) => runOpen.set(`${r.id}/${c.id}`, e.currentTarget.open) },
      h("summary", {}, h("span", { class: "cst" }, { passed: "✓", failed: "✕", running: "●", skipped: "–", unverified: "◌", deferred: "⏭" }[c.status] ?? "○"),
        h("span", { class: "ctitle" }, mdInline(c.title)), c.status === "deferred" ? h("span", { class: "tag" }, c.dependsOn ? `依赖 ${c.dependsOn}` : "留到合并后页面验收") : null, h("span", { class: "tag" }, { browser: "浏览器验收", unit: "自动化测试", check: "检查清单", health: "健康检查" }[c.kind]),
        c.criterion != null ? h("span", { class: "muted", style: "font-size:11.5px" }, `标准 ${c.criterion + 1}`) : null),
      h("div", { class: "steps-list" }, c.steps.map((s, k) => h("div", { class: "step " + (s.status ?? "pending") },
        h("div", { class: "sl" }, h("span", { class: "cst" }, { passed: "✓", failed: "✕", skipped: "–" }[s.status] ?? (r.cursor && r.cursor.c === n && r.cursor.s === k ? "●" : "○")),
          h("div", { style: "flex:1;min-width:0" }, h("div", {}, s.desc, s.ms ? h("span", { class: "muted", style: "font-size:11.5px" }, ` · ${s.ms}ms`) : null),
            h("code", { class: "scmd" }, "$ ", s.cmd.replace("{url}", r.env ?? "").replace("{uid}", 12 + n * 3).replace("{run}", r.id).replace("{case}", c.id)),
            s.found ? h("div", { class: "muted", style: "font-size:12px" }, `定位到：${s.found}`) : null,
            s.error ? h("div", { class: "err-text", style: "font-size:12.5px;margin-top:2px" }, s.error) : null),
          s.shot ? h("img", { class: "sshot", src: `/qa-shots/${s.shot}`, alt: "验收截图", loading: "lazy", onclick: (e) => zoomShot(e.target.src) })
            : r.simulated && c.kind === "browser" && s.status && s.status !== "skipped" && (s.assert || s.locate) ? h("img", { class: "sshot", src: shotSvg(r, c, s, n), alt: "截图", onclick: (e) => zoomShot(e.target.src) }) : null)))))));
  if (keepScroll) $("#qaDrawer").scrollTop = keepScroll;
}
function zoomShot(src) {
  fill($("#modal"), h("div", { class: "modal", style: "width:min(900px,calc(100vw - 32px))", onclick: (e) => e.stopPropagation() },
    h("div", { class: "dr-head" }, h("span", {}, "截图"), h("span", { style: "margin-left:auto" }), h("button", { onclick: () => closeModal() }, "✕")),
    h("img", { src, style: "width:100%;margin-top:10px;border:1px solid var(--border);border-radius:6px" })));
  $("#modal").classList.add("open"); $("#modal").setAttribute("aria-hidden", "false");
}
qa.onChange(() => {
  if (viewActive("testing")) debounce("testing", renderTesting, 120);
  if (qaOpen) debounce("qarun", renderRun, 80);
});
