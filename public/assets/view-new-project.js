// ======================= 新建 GitHub 仓库（新建项目弹窗与项目设置页共用） =======================
const ghOwners = { list: null, loading: false, error: "" };
/** 仓库名建议：项目名里的英文单词，否则用前缀 */
const suggestRepoName = (name, key) => ((name || "").match(/[A-Za-z0-9]+/g) ?? []).join("-").toLowerCase() || (key || "").toLowerCase();
/**
 * 归属 / 仓库名 / 公开私有 三个字段。nr = { owner, name, private }，就地修改。
 * 归属列表首次用到时才去读（需要访问 GitHub），读完调用 rerender 重绘。
 */
function newRepoFields(nr, rerender) {
  if (!ghOwners.list && !ghOwners.loading && !ghOwners.error) {
    ghOwners.loading = true;
    issuesApi.githubOwners().then((l) => { ghOwners.list = l ?? []; }).catch((e) => { ghOwners.error = e.message; }).finally(() => { ghOwners.loading = false; rerender(); });
  }
  const owners = ghOwners.list ?? [];
  if (!nr.owner && owners.length) nr.owner = owners[0].login;
  const owner = owners.length
    ? select(owners.map((o) => [o.login, o.org ? `${o.login}（组织）` : o.login]), nr.owner, (v) => (nr.owner = v), { style: "max-width:200px" })
    : h("span", { class: "muted", style: "font-size:12.5px" }, ghOwners.error ? `读取账号失败：${ghOwners.error}` : "读取账号…");
  const name = h("input", { placeholder: "仓库名，如 my-app", style: "max-width:220px", oninput: (e) => (nr.name = e.target.value.trim()) });
  name.value = nr.name ?? "";
  const vis = select([["private", "私有"], ["public", "公开"]], nr.private === false ? "public" : "private", (v) => (nr.private = v !== "public"), { style: "max-width:100px" });
  return h("div", {},
    h("div", { class: "row", style: "gap:6px;align-items:center" }, owner, h("span", { class: "muted" }, "/"), name, vis),
    h("div", { class: "muted", style: "font-size:12.5px;margin-top:6px" }, "会带 README 初始化（空仓库没有默认分支，智能体开不了工作分支），建好后自动绑定到本项目"));
}
const ownerIsOrg = (login) => !!ghOwners.list?.find((o) => o.login === login)?.org;

// ======================= 新建项目 =======================
function openNewProject() {
  const gh = settings.get().github;
  const used = new Set(issuesApi.projects().filter((x) => x.repo).map((x) => x.repo.fullName));
  // 表单状态独立存着：切换运行方式会重绘，不能把用户已经填的内容弄丢
  const st = { brief: "", name: "", key: "", description: "", mode: "local", repo: "", repoMode: gh.connected && !gh.repos?.length ? "new" : "existing", newRepo: { owner: "", name: "", private: true } };

  const body = () => {
    const brief = h("textarea", { rows: 3, placeholder: "说说这个项目要做什么，比如：给官网加一个博客模块，支持 Markdown 和标签，第一期先能发布文章",
      oninput: (e) => (st.brief = e.target.value) });
    brief.value = st.brief;
    const name = h("input", { class: "title-input", placeholder: "项目名称，如 官网改版", oninput: (e) => { st.name = e.target.value; if (!st.keyTouched) { st.key = (st.name.match(/[A-Za-z]+/g) ?? []).join("").slice(0, 4).toUpperCase(); renderKey(); } } });
    name.value = st.name;
    const key = h("input", { placeholder: "编号前缀，如 WEB", style: "max-width:180px;text-transform:uppercase", oninput: (e) => { st.keyTouched = true; st.key = e.target.value.toUpperCase(); } });
    key.value = st.key;
    const renderKey = () => { key.value = st.key; };
    const desc = h("input", { placeholder: "一句话描述（可选）", oninput: (e) => (st.description = e.target.value) });
    desc.value = st.description;

    const asking = h("span", { class: "muted", style: "font-size:12.5px" });
    const draftBtn = h("button", { onclick: async (e) => {
      if (!st.brief.trim()) return toast("先说说这个项目要做什么", "err");
      e.target.disabled = true; asking.textContent = "管家正在起草…";
      try {
        const d = await rpc("assistant.draftProject", st.brief);
        st.name = d.name || st.name; st.key = (d.key || st.key).toUpperCase(); st.description = d.description || st.description;
        name.value = st.name; key.value = st.key; desc.value = st.description;
        asking.textContent = "已起草，可以改";
      } catch (err) { asking.textContent = ""; fail(err); } finally { e.target.disabled = false; }
    } }, "让管家起草");

    const modeBtn = (m, label, hint) => h("button", { class: st.mode === m ? "primary" : "", style: "text-align:left;flex:1;padding:10px 14px;height:auto",
      onclick: () => { st.mode = m; redraw(); } },
      h("div", { style: "font-weight:600" }, label), h("div", { style: "font-size:12px;opacity:.75;margin-top:2px;font-weight:400" }, hint));

    const repoBlock = st.mode !== "github" ? null : !gh.connected
      ? h("div", { class: "callout warn", style: "margin-top:10px" },
          h("div", {}, h("b", {}, "还没有连接 GitHub")),
          h("div", { class: "muted", style: "font-size:12.5px;margin-top:4px" },
            "可以先建项目，之后在「项目设置 → GitHub 仓库」里补令牌和仓库；不影响现在开始干。"))
      : (() => {
          const tab = (m, label) => h("button", { class: st.repoMode === m ? "primary" : "", onclick: () => { st.repoMode = m; if (m === "new" && !st.newRepo.name) st.newRepo.name = suggestRepoName(st.name, st.key); redraw(); } }, label);
          const tabs = h("div", { class: "row", style: "gap:6px;margin-top:10px" }, tab("existing", "选择已有仓库"), tab("new", "新建仓库"));
          if (st.repoMode === "new") return h("div", {}, tabs, h("div", { style: "margin-top:10px" }, newRepoFields(st.newRepo, redraw)));
          const pick = select([["", "选择仓库…"], ...gh.repos.map((r) => [r, used.has(r) ? `${r}（已绑定其他项目）` : r])], st.repo, (v) => (st.repo = v), { style: "max-width:360px;margin-top:10px" });
          [...pick.options].forEach((o) => { if (used.has(o.value)) o.disabled = true; });
          return h("div", {}, tabs, pick, h("div", { class: "muted", style: "font-size:12.5px;margin-top:6px" }, `以 ${gh.login} 的身份访问`));
        })();

    const wrap = h("div", { class: "modal", onclick: (e) => e.stopPropagation() },
      h("div", { class: "dr-head" }, h("span", {}, "新建项目")),
      h("div", { class: "fields" },
        brief,
        h("div", { class: "row", style: "gap:10px;align-items:center" }, draftBtn, asking)),
      name,
      h("div", { class: "modal-props" }, key, desc),
      h("div", { style: "margin-top:14px" }, h("div", { style: "font-size:12.5px;color:var(--muted);margin-bottom:8px" }, "代码放在哪"),
        h("div", { class: "row", style: "gap:10px;align-items:stretch" },
          modeBtn("local", "仅本地", "在服务器的工作区里开发，不往 GitHub 推代码"),
          modeBtn("github", "绑定 GitHub", "工作项与 issue 同步，智能体在仓库里改代码并提 PR"))),
      repoBlock,
      h("div", { class: "modal-foot" }, h("span", { class: "hint" }, "工作项编号会以前缀开头，如 WEB-1"),
        h("button", { onclick: () => closeModal() }, "取消"), h("button", { class: "primary", onclick: submit }, "创建")));
    return wrap;
  };

  const redraw = () => fill($("#modal"), body());

  const submit = async () => {
    if (!st.name.trim() || !st.key.trim()) return toast("名称和编号前缀都要填", "err");
    const creating = st.mode === "github" && gh.connected && st.repoMode === "new";
    if (creating && !st.newRepo.name) return toast("填一下新仓库的名字", "err");
    let p;
    try {
      p = await issuesApi.saveProject({ name: st.name.trim(), key: st.key.trim().toUpperCase(), description: st.description.trim() });
    } catch (e) { return fail(e); }
    // 项目已经建好；仓库这一步失败时不回滚项目，去项目设置页重试即可
    let bound = null, repoErr = null;
    try {
      if (creating) bound = (await issuesApi.createRepo(p.id, { owner: st.newRepo.owner, org: ownerIsOrg(st.newRepo.owner), name: st.newRepo.name, private: st.newRepo.private }))?.fullName;
      else if (st.mode === "github" && st.repo) { await issuesApi.connectRepo(p.id, st.repo); bound = st.repo; }
    } catch (e) { repoErr = e; }
    closeModal(true);
    setProject(p.id);
    showView("project");
    if (repoErr) toast(`已创建 ${p.name}，但仓库没建好：${repoErr.message}。可以在项目设置里重试`, "err");
    else toast(bound ? `已创建 ${p.name} 并${creating ? "新建、" : ""}绑定 ${bound}` : `已创建 ${p.name}（本地）`, "ok");
  };

  redraw();
  $("#modal").classList.add("open"); $("#modal").setAttribute("aria-hidden", "false");
}
