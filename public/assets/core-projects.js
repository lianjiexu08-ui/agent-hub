// ======================= 项目切换 =======================
ui.project = (() => { try { return localStorage.getItem("hubProject"); } catch { return null; } })();
const curProject = () => issuesApi.project(ui.project) ?? issuesApi.projects()[0] ?? null;
function setProject(id, opts = {}) {
  ui.project = id;
  try { localStorage.setItem("hubProject", id); } catch {}
  if (ui.openKey && !opts.keepDrawer) closeDrawer();
  renderProjectSwitch();
  renderBoard();
  if (viewActive("project")) renderProjectPage();
  if (viewActive("testing")) renderTesting();
}
function renderProjectSwitch() {
  const p = curProject();
  if (p && ui.project !== p.id) ui.project = p.id;
  fill($("#projBtn"), p ? [pbadge(p), h("span", { class: "n" }, p.name), h("span", { class: "caret" }, "▾")] : h("span", {}, "选择项目"));
  fill($("#projMenu"),
    h("div", { class: "mh" }, "项目（工作空间）"),
    issuesApi.projects().map((x) => h("div", { class: "mi", onclick: () => { closeMenu(); setProject(x.id); if (!PROJECT_VIEWS.some(viewActive)) showView("issues"); } },
      pbadge(x),
      h("div", { class: "meta" }, h("div", {}, h("b", {}, x.name), " ", h("span", { class: "muted", style: "font-size:12px" }, x.key)),
        h("div", { class: "s" }, x.repo ? [ghIcon(), " ", x.repo.fullName] : "未绑定仓库", ` · 进行中 ${x.counts.inProgress} · 未完成 ${x.counts.open}`)),
      x.id === p?.id ? h("span", { class: "tick" }, "✓") : null)),
    h("div", { class: "sep" }),
    h("div", { class: "mi", onclick: () => { closeMenu(); showView("project"); } }, h("span", { class: "muted" }, "⚙"), "项目设置"),
    h("div", { class: "mi", onclick: () => { closeMenu(); openNewProject(); } }, h("span", { class: "muted" }, "+"), "新建项目"));
}
/** 按当前项目显示的页面：在这些页面上切换项目，留在原页面显示新项目的内容；其余页面切换后跳到工作项 */
const PROJECT_VIEWS = ["issues", "project", "testing"];
const closeMenu = () => $("#projMenu").classList.remove("open");
$("#projBtn").addEventListener("click", (e) => { e.stopPropagation(); renderProjectSwitch(); $("#projMenu").classList.toggle("open"); });
document.addEventListener("click", (e) => { if (!$("#projSwitch").contains(e.target)) closeMenu(); });


/** 看板顶部的项目 / 同步信息条 */
const syncingBoardProjects = new Set();
function renderProjBar() {
  const p = curProject();
  if (!p) return fill($("#projBar"));
  // 工作项只有一个权威来源，所以同步按钮也只有一个：按来源喊对应的同步
  const src = p.sync?.source ?? (p.linear ? "linear" : p.repo ? "github" : "manual");
  const ghOn = !!p.repo && p.sync.mode !== "off";
  const lnOn = !!p.linear && p.linear.mode !== "off";
  const jobs = [];
  if (src === "multica" && p.multica) jobs.push(["Multica", () => act("work.syncMultica", p.id)]);
  else if (src === "linear" && lnOn) jobs.push(["Linear", () => issuesApi.syncLinear(p.id)]);
  else if (src === "github" && ghOn) jobs.push(["GitHub", () => issuesApi.sync(p.id)]);
  else if (src === "manual") {
    // 手动来源没有可导入的，但绑定了系统且开了推送的话，可以把本地改动推出去
    if (ghOn && ["two_way", "push"].includes(p.sync.mode)) jobs.push(["GitHub", () => issuesApi.sync(p.id)]);
    if (lnOn && ["two_way", "push"].includes(p.linear.mode)) jobs.push(["Linear", () => issuesApi.syncLinear(p.id)]);
  }
  const syncBtn = jobs.length
    ? h("button", { disabled: syncingBoardProjects.has(p.id), title: `同步 ${jobs.map((j) => j[0]).join("、")}`, onclick: async () => {
        if (syncingBoardProjects.has(p.id)) return;
        syncingBoardProjects.add(p.id); renderProjBar();
        const out = [];
        try {
          for (const [name, fn] of jobs) {
            out.push(await fn());
          }
          toast(out.join("；"), "ok");
          await refreshState();
          renderIssuesView();
        } catch (err) { fail(err); }
        finally { syncingBoardProjects.delete(p.id); renderProjBar(); }
      } }, syncingBoardProjects.has(p.id) ? "同步中…" : `⟳ 同步 ${jobs.map((j) => j[0]).join(" / ")}`)
    : null;
  const lastSync = src === "multica" ? null : src === "linear" ? p.linear?.lastSyncAt : p.lastSyncAt;
  const modeLabel = src === "multica" ? (p.multica?.writeBack ? "允许状态写回" : "只读导入") : src === "linear"
    ? LINEAR_MODES.find((m) => m[0] === p.linear?.mode)?.[1]
    : SYNC_MODES.find((m) => m[0] === p.sync.mode)?.[1];
  fill($("#projBar"),
    h("span", { class: "gh" }, ghIcon(), p.repo ? p.repo.fullName : "未绑定仓库"),
    h("span", {}, "·"),
    h("span", {}, src === "linear" ? "issue 来自 Linear" : src === "github" ? "issue 来自 GitHub" : src === "multica" ? "issue 来自 Multica" : "仅手动创建"),
    modeLabel && (src === "multica" ? !!p.multica : src === "linear" ? lnOn : ghOn) ? h("span", {}, `· ${modeLabel}`) : null,
    lastSync ? h("span", {}, `· ${ago(lastSync)}同步`) : null,
    src === "github" && p.pendingRemote && p.sync.mode !== "push" && ghOn ? h("span", { class: "tag", title: "GitHub 上有尚未导入的 issue" }, `${p.pendingRemote} 个待导入`) : null,
    p.linear ? h("span", { class: "gh lin", title: `Linear 团队 ${p.linear.teamName}` }, h("span", { class: "lin-mark", "aria-hidden": "true" }), p.linear.teamKey) : null,
    syncBtn);
}
