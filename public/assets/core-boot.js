/** 关闭对话框后把焦点还给触发它的元素 */
function restoreFocus() {
  const el = ui.focusReturn;
  ui.focusReturn = null;
  if (el && document.contains(el) && typeof el.focus === "function") el.focus({ preventScroll: true });
}
/** 当前打开的对话框，用于把 Tab 键限制在内部 */
function openDialog() {
  if ($("#modal").classList.contains("open")) return $("#modal");
  if ($("#qaDrawer").classList.contains("open")) return $("#qaDrawer");
  if ($("#drawer").classList.contains("open")) return $("#drawer");
  return null;
}
document.addEventListener("keydown", (e) => {
  if (e.key !== "Tab") return;
  const host = openDialog();
  if (!host) return;
  const items = [...host.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')]
    .filter((el) => el.offsetParent !== null);
  if (!items.length) { e.preventDefault(); host.focus(); return; }
  const first = items[0], last = items.at(-1);
  if (e.shiftKey && (document.activeElement === first || document.activeElement === host)) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});

/** 链接锚点路由：#issue=HUB-3 / #task=<id> / #view=bus（支持在页面内切换） */
async function route() {
  const hash = location.hash;
  const tab = showView;
  const issue = /issue=([\w-]+)/.exec(hash);
  const task = /task=([\w-]+)/.exec(hash);
  const view = /view=(\w+)/.exec(hash);
  closeModal();
  if (issue) { tab("issues"); history.replaceState(null, "", "#issue=" + issue[1]); openIssue(issue[1]); return; }
  const goal = /goal=([\w-]+)/.exec(hash);
  if (goal) { gv.id = goal[1]; tab("goals"); return; }
  if (ui.openKey) closeDrawer();
  if (task) {
    tab("tasks");
    try { const t = await api(`/tasks/${task[1]}`); selectRoot(t.rootId, t.id); } catch {}
    return;
  }
  if (view) {
    const v = view[1];
    const q = new URLSearchParams(hash.replace(/^#/, ""));
    if (v === "settings" && q.get("tab")) sg.tab = q.get("tab");
    if (v === "config" && q.get("studio")) {
      // 直接设置选择，不走 selectStudio（避免刷新时弹未保存确认）
      st.sel = { kind: q.get("studio"), id: q.get("sel") || null };
      st.attachTo = null;
      loadDraft();
    }
    tab(v, q.get("pane"));
    return;
  }
  tab("home");
}
window.addEventListener("hashchange", route);

(async () => {
  await checkSession();
  updateAuthButton();
  if (session.loginEnabled && !session.authenticated) { showLogin(); return; }
  try { await refreshState(); } catch (e) { console.error(e); }
  loadUiPrefs();
  connect();
  initIssues();
  await loadAll();
  renderAssigneeFilter();
  renderBoard();
  await route(); // 恢复刷新前的界面
  landing();
})();
setInterval(() => { if (state.tree && state.tree.status === "running") renderTree(); }, 5000);
