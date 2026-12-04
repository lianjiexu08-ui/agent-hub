// ======================= 项目设置页 =======================
const pg = { draft: null, orig: null, pid: null, repoPick: "", newRepo: null };
function renderProjectPage() {
  if (holdWhileEditing("#projectPage", renderProjectPage)) return;
  const p = curProject();
  if (!p) return fill($("#projectPage"), h("div", { class: "empty" }, "还没有项目"), h("div", { style: "text-align:center" }, h("button", { class: "primary", onclick: openNewProject }, "新建项目")));
  if (pg.pid !== p.id) pg.newRepo = null;
  if (pg.pid !== p.id || !pg.draft) { pg.pid = p.id; pg.draft = { name: p.name, key: p.key, description: p.description, flowScan: p.flowScan && { ...p.flowScan }, multica: p.multica ? { ...p.multica } : undefined, sync: { ...p.sync }, delivery: { baseBranch: "", mode: "pr", localPath: "", afterMerge: "", ...structuredClone(p.delivery ?? {}) } }; pg.orig = JSON.stringify(pg.draft); }
  const d = pg.draft;
  const dirty = () => JSON.stringify(d) !== pg.orig;
  const bar = h("div", { class: "savebar" + (dirty() ? "" : " clean"), id: "pgSave" }, h("span", { class: "hint" }, "有未保存的修改"),
    h("button", { onclick: () => { pg.draft = null; renderProjectPage(); } }, "放弃修改"),
    h("button", { class: "primary", onclick: async () => { try { const original = JSON.parse(pg.orig);
        // 修改其他设置时不回写旧草稿里的来源或绑定。
        const patch = { ...d, delivery: {...d.delivery}, sync: Object.fromEntries(Object.entries(d.sync).filter(([k,v]) => original.sync[k] !== v)) };
        if (d.flowScan) {
          patch.flowScan = Object.fromEntries(Object.entries(d.flowScan).filter(([k,v]) => original.flowScan?.[k] !== v));
          if (!Object.keys(patch.flowScan).length) delete patch.flowScan;
        }
        if (JSON.stringify(d.delivery.reviewAlternate)===JSON.stringify(original.delivery.reviewAlternate)) delete patch.delivery.reviewAlternate;
        if (d.delivery.executionMode === original.delivery.executionMode) delete patch.delivery.executionMode;
        if (JSON.stringify(d.delivery.staged) === JSON.stringify(original.delivery.staged)) delete patch.delivery.staged;
        if (JSON.stringify(d.multica) === JSON.stringify(original.multica)) delete patch.multica;
        await issuesApi.saveProject(patch, p.id); pg.draft = null; renderProjectPage(); renderProjectSwitch(); renderBoard(); toast("项目设置已保存", "ok"); } catch (e) { fail(e); } } }, "保存"));
  const touchP = () => $("#pgSave")?.classList.toggle("clean", !dirty());
  const inp = (obj, k, attrs = {}) => { const el = h("input", { ...attrs, oninput: (e) => { obj[k] = attrs.upper ? e.target.value.toUpperCase() : e.target.value; touchP(); } }); el.value = obj[k] ?? ""; return el; };
  const gh = settings.get().github;
  const log = issuesApi.syncLog(p.id);

  let repoBlock;
  if (p.repo) {
    repoBlock = h("div", { class: "callout" }, ghIcon(), h("b", {}, p.repo.fullName), h("span", { class: "ok-text" }, "已绑定"),
      h("span", { style: "margin-left:auto" }),
      h("a", { class: "link", href: `https://github.com/${p.repo.fullName}`, target: "_blank", rel: "noopener" }, "在 GitHub 打开"),
      h("button", { class: "danger", onclick: async () => { if (confirm(`解绑 ${p.repo.fullName}？已关联的工作项会保留 GitHub 编号，但不再同步。`)) { await issuesApi.disconnectRepo(p.id); pg.draft = null; renderProjectPage(); } } }, "解绑"));
  } else if (!gh.connected) {
    // Hub 绑仓库用的是它自己的令牌；MCP 里的 GitHub 只给智能体调 API，两者不通用，这里直接给输入框避免来回跳
    const tok = h("input", { type: "password", autocomplete: "off", placeholder: "ghp_… 或 github_pat_…", style: "max-width:320px" });
    const st = h("span", { style: "font-size:12.5px" });
    repoBlock = h("div", { class: "fields" },
      h("div", { class: "callout warn" },
        h("div", {}, h("b", {}, "需要 Hub 自己的 GitHub 令牌才能绑定仓库。"),
          h("div", { class: "muted", style: "font-size:12.5px;margin-top:4px" },
            "这和 MCP 里的 GitHub 是两回事：MCP 让智能体能调 GitHub API，绑仓库、克隆、提 PR 由 Hub 自己做，需要单独授权。"))),
      h("div", { class: "row", style: "flex-wrap:nowrap" }, tok,
        h("button", { class: "primary", onclick: async (e) => {
          if (!tok.value.trim()) { st.className = "err-text"; st.textContent = "先填令牌"; return; }
          e.target.disabled = true; st.className = "muted"; st.textContent = "验证中…";
          try {
            await settings.githubPAT(tok.value.trim());
            pg.draft = null; renderProjectPage();
            toast("GitHub 已连接，可以选仓库了", "ok");
          } catch (err) { st.className = "err-text"; st.textContent = err.message; e.target.disabled = false; }
        } }, "验证并连接")),
      h("div", { class: "help" },
        "令牌在 ", h("a", { class: "link", href: "https://github.com/settings/tokens/new", target: "_blank", rel: "noopener" }, "GitHub → Settings → Developer settings"),
        " 创建，勾 repo（私有仓库）或 public_repo；要改 CI 再加 workflow。"),
      st);
  } else {
    const used = new Set(issuesApi.projects().filter((x) => x.repo).map((x) => x.repo.fullName));
    const pick = select([["", "选择仓库…"], ...gh.repos.map((r) => [r, used.has(r) ? `${r}（已绑定其他项目）` : r])], pg.repoPick, (v) => (pg.repoPick = v), { style: "max-width:320px" });
    [...pick.options].forEach((o) => { if (used.has(o.value)) o.disabled = true; });
    const bindRow = h("div", { class: "row" }, pick,
      h("button", { class: "primary", onclick: async () => {
        if (!pg.repoPick) return toast("先选择一个仓库", "err");
        try { await issuesApi.connectRepo(p.id, pg.repoPick); pg.repoPick = ""; pg.draft = null; renderProjectPage(); renderProjectSwitch(); toast("已绑定仓库，点「立即同步」导入 issue", "ok"); } catch (e) { fail(e); }
      } }, "绑定"),
      pg.newRepo ? null : h("button", { onclick: () => { pg.newRepo = { owner: "", name: suggestRepoName(p.name, p.key), private: true }; renderProjectPage(); } }, "新建仓库"),
      h("span", { class: "muted", style: "font-size:12.5px" }, `以 ${gh.login} 的身份访问`));
    const nr = pg.newRepo;
    repoBlock = !nr ? bindRow : h("div", { class: "fields" }, bindRow,
      h("div", { class: "callout" },
        h("div", { style: "flex:1" }, h("b", {}, "新建仓库"), h("div", { style: "margin-top:8px" }, newRepoFields(nr, renderProjectPage)),
          h("div", { class: "row", style: "gap:8px;margin-top:10px" },
            h("button", { class: "primary", onclick: async (e) => {
              if (!nr.name) return toast("填一下仓库名", "err");
              e.target.disabled = true; e.target.textContent = "创建中…";
              try {
                const r = await issuesApi.createRepo(p.id, { owner: nr.owner, org: ownerIsOrg(nr.owner), name: nr.name, private: nr.private });
                pg.newRepo = null; pg.draft = null; renderProjectPage(); renderProjectSwitch();
                toast(`已新建并绑定 ${r?.fullName ?? nr.name}`, "ok");
              } catch (err) { e.target.disabled = false; e.target.textContent = "创建并绑定"; fail(err); }
            } }, "创建并绑定"),
            h("button", { onclick: () => { pg.newRepo = null; renderProjectPage(); } }, "取消")))));
  }

  fill($("#projectPage"), h("div", { class: "studio-inner" },
    h("div", { class: "ed-head" }, pbadge(p),
      h("div", {}, h("h2", {}, p.name, h("span", { class: "model-chip" }, p.key)), h("div", { class: "sub" }, `${p.counts.total} 个工作项 · 进行中 ${p.counts.inProgress} · 待验收 ${p.counts.review}`)),
      h("div", { class: "actions" }, h("button", { onclick: () => showView("issues") }, "打开看板"))),
    section("基本信息", "前缀用于工作项编号。修改前缀后，所有编号会随之变化（如 HUB-3 → AH-3）。",
      field("名称", inp(d, "name")),
      field("编号前缀", inp(d, "key", { upper: 1, style: "max-width:180px;text-transform:uppercase" }), "2–6 位大写字母或数字"),
      field("描述", inp(d, "description"))),
    S.concurrency?.supportsStagedDelivery && d.delivery.mode==='local' ? stagedPolicySection(d.delivery,touchP) : null,
    d.flowScan ? flowScanSection(d.flowScan, touchP) : null,
    section("GitHub 仓库", "一个项目对应一个仓库（一个仓库也只能绑定一个项目）。绑定是为了让智能体在这里改代码、推分支、提 PR；issue 是否从 GitHub 导入，由下面的「工作项来源」单独决定。", repoBlock),
    p.repo ? section("仓库检查", "Hub 检查仓库，给出验证命令、测试门禁、受保护路径和项目知识的初稿，逐项采纳。新绑定仓库时自动做一次静态检查（不执行任何命令）。", onboardBlock(p)) : null,
    section("交付策略", "智能体改完的代码合到哪、怎么合。不同项目流程不同：有的开 PR 进主干，有的只合本地开发分支、再由人提测。提测与发版始终由人完成，Hub 不会触发。", (() => {
      const dv = d.delivery;
      const base = dv.baseBranch || p.repo?.defaultBranch || "main";
      const modes = [
        ["local", "合并到本机仓库（不推远端）"],
        ["pr", "推分支并开 PR"],
        ["branch", "只推分支，不开 PR"],
      ];
      const mainWarn = dv.mode === "pr" && /^(main|master)$/.test(base)
        ? h("div", { class: "callout warn", style: "margin-top:8px" }, h("div", {}, h("b", {}, `PR 会开向 ${base}。`),
            h("div", { class: "muted", style: "font-size:12.5px;margin-top:4px" }, "很多仓库合进主干就会触发发版流水线。如果你的流程是先进开发分支，把基线分支改成 dev。")))
        : null;
      return h("div", { class: "fields" },
        field("基线分支", inp(dv, "baseBranch", { placeholder: p.repo?.defaultBranch || "main", style: "max-width:220px" }),
          `智能体从这个分支拉代码，改完合回这个分支。留空用仓库默认分支（${p.repo?.defaultBranch || "main"}）`),
        field("交付方式", select(modes, dv.mode, (v) => { dv.mode = v; touchP(); renderProjectPage(); }, { style: "max-width:320px" })),
        dv.mode === "local" ? field("本机仓库目录", h("div", { class: "row", style: "gap:8px;flex-wrap:nowrap" },
            inp(dv, "localPath", { placeholder: "点右边「选择…」浏览服务器目录，或直接粘贴路径" }),
            h("button", { onclick: () => openDirPicker(dv.localPath, (path, info) => {
              dv.localPath = path; touchP(); renderProjectPage();
              if (info.branch && info.branch !== base) toast(`这个仓库当前在 ${info.branch} 分支，合并时要求停在 ${base} 上`, "err");
              else toast(`已选择 ${path}（${info.branch} 分支）`, "ok");
            }, { requireGit: true, title: "选择本机仓库目录" }) }, "选择…")),
          `合并进这个目录当前检出的 ${base} 分支；目录必须正停在 ${base} 上，否则拒绝合并。有冲突会自动撤销，不留半合并状态`) : null,
        dv.mode === "local" ? field("合并后执行", inp(dv, "afterMerge", { placeholder: "可选，如 pm2 restart opscenter；dev 服务热加载可留空" }), "在本机仓库目录里执行") : null,
        dv.mode !== "local" ? field("测试门禁", select([["github", "GitHub CI（跑不起来时改用本地验证）"], ["local", "只用本地验证，不等 GitHub CI"]], dv.ci ?? "github", (v) => { dv.ci = v; touchP(); renderProjectPage(); }, { style: "max-width:360px" }),
          "合并前必须通过的测试。GitHub Actions 额度用完、付款失败导致 CI 没启动时，配置了下面的本地验证命令就自动改用本地验证") : null,
        field("本地验证命令", inp(dv, "testCmd", { placeholder: "如 make lint test；留空则只认 GitHub CI" }), "在工作项的工作目录里执行，退出码 0 即通过（最多 30 分钟），失败日志交回开发修复"),
        dv.testCmd?.trim() ? checkboxP(dv.precheck !== false, (on) => { dv.precheck = on; touchP(); }, "检查时跑本地验证命令", "智能体做完后由 Hub 跑这条命令把关，通过就算检查通过，不另起模型验收；不通过带着输出交回同一个会话修。关掉则改由测试智能体验收") : null,
        field("合并方式", select([["manual", "手动：验收通过后由我确认合并"], ["auto", "自动：测试与评审通过后直接合并"]], p.lead?.mergePolicy ?? "auto",
          (v) => issuesApi.setLead(p.id, { mergePolicy: v }).then(() => toast(v === "manual" ? "改为手动合并" : "改为自动合并", "ok")).catch(fail), { style: "max-width:360px" }),
          "立即生效，不需要点保存"),
        field("最终验收", select([["human", "由我验收：合并后等我确认完成"], ["lead", "负责人验收：测试、CI、评审都通过并已合并后直接完成，我事后抽查"]], p.lead?.acceptance ?? "human",
          (v) => issuesApi.setLead(p.id, { acceptance: v }).then(() => toast(v === "lead" ? "改为负责人验收" : "改为由你验收", "ok")).catch(fail), { style: "max-width:360px" }),
          "Hub 接管仓库时选「负责人验收」；只有动了受保护路径、测试或 CI 没过的合并仍然要你处理"),
        field("等你处理的期限", select([["1", "1 分钟后交给负责人（全程无人值守）"], ["30", "30 分钟后交给负责人代为决定"], ["60", "1 小时后交给负责人代为决定"], ["240", "4 小时后交给负责人代为决定"], ["0", "一直等我，不代为决定"]], String(p.lead?.humanWaitMin ?? 30),
          (v) => issuesApi.setLead(p.id, { humanWaitMin: Number(v) }).then(() => toast(Number(v) ? `等你超过 ${v} 分钟交给负责人` : "改为一直等你", "ok")).catch(fail), { style: "max-width:360px" }),
          "被拦下的合并、反复失败等停在你这里的事，超时后负责人看过再决定合并、退回、重试或再给一轮。需求上的疑问由智能体在会话里调用 ask_lead 当场问负责人。涉及受保护路径、测试或 CI 没过的，永远等你"),
        mainWarn);
    })()),
    section("工作项来源", "每个项目只从一个来源导入工作项：Linear、Multica 或 GitHub。绑定 GitHub 仓库只影响代码与 PR，不改变这里的选择。", (() => {
        const cur = d.sync.source ?? (p.linear ? "linear" : p.repo ? "github" : "manual");
        const opts = [
          ["linear", p.linear ? `Linear 团队 · ${p.linear.teamName}` : "Linear 团队（还没绑定）"],
          ["github", p.repo ? `GitHub 仓库 · ${p.repo.fullName} 的 issue` : "GitHub 仓库（还没绑定）"],
          ["multica", "Multica 项目"],
          ["manual", "只手动创建，不导入"],
        ];
        const el = select(opts, cur, (v) => {
          if (v === "github" && !p.repo) return toast("先绑定 GitHub 仓库", "err");
          if (v === "linear" && !p.linear) return toast("先绑定 Linear 团队", "err");
          // 换来源只影响往后的导入；已经导入的工作项不会自动删，提示一下免得以为是 bug
          const imported = issuesApi.projects().find((x) => x.id === p.id)?.counts?.total ?? 0;
          d.sync.source = v;
          if (v === "multica") d.multica ??= { project: "", workspace: "", writeBack: false };
          else if (!p.multica) delete d.multica;
          if (v === "github") d.sync.mode = d.sync.mode === "off" ? "two_way" : d.sync.mode;
          if (v === "linear" && d.linear) d.linear.mode = d.linear.mode === "off" ? "two_way" : d.linear.mode;
          touchP(); renderProjectPage();
          if (imported) toast(`来源已切换。已导入的 ${imported} 个工作项不受影响，需要清理请在工作项页批量删除`, "ok");
        }, { style: "max-width:420px" });
        return h("div", { class: "row" }, el, h("button", {
          onclick: async (e) => {
            const src = d.sync.source ?? (p.linear ? "linear" : p.repo ? "github" : "manual");
            if (src === "manual") return toast("当前来源是「仅手动创建」，没有可导入的", "err");
            e.target.disabled = true; e.target.textContent = "导入中…";
            try {
              if (dirty()) return toast("请先保存项目设置，再导入", "err");
              toast(await (src === "multica" ? act("work.syncMultica", p.id) : src === "github" ? issuesApi.sync(p.id) : issuesApi.syncLinear(p.id)), "ok");
              renderProjectPage(); renderBoard();
            } catch (err) { fail(err); }
            finally { e.target.disabled = false; e.target.textContent = "立即导入"; }
          },
        }, "立即导入"));
      })()),
    section("GitHub 同步", p.repo ? `工作项与 ${p.repo.fullName} 的 issue 如何互相同步。` : "绑定仓库后才能开启同步。下面的设置只影响 GitHub，Linear 有自己的一组。",
      (() => {
        const src = d.sync.source ?? (p.linear ? "linear" : p.repo ? "github" : "manual");
        if (src === "github") return null;
        return h("div", { class: "callout" },
          h("div", {}, h("b", {}, "当前来源是「" + (src === "linear" ? "Linear 团队" : src === "multica" ? "Multica 项目" : "仅手动创建") + "」，不会从 GitHub 导入 issue。"),
            h("div", { class: "muted", style: "font-size:12.5px;margin-top:4px" }, "但下面的推送设置仍然有效：本地新建或改动的、已关联 GitHub 的工作项，照样会把状态写回 GitHub；智能体也在这里改代码、提 PR。要让 issue 也来自 GitHub，把上面的来源改过来（Linear 那边会停止导入）。")));
      })(),
      field("同步方向", select(SYNC_MODES, d.sync.mode, (v) => { d.sync.mode = v; touchP(); renderProjectPage(); }, { style: "max-width:320px", disabled: p.repo ? null : "" }),
        p.repo ? "" : "绑定仓库后可开启"),
      (d.sync.source ?? (p.linear ? "linear" : p.repo ? "github" : "manual")) === "github" && ["two_way", "import"].includes(d.sync.mode)
        ? field("导入范围", h("div", { class: "row" },
            select([["all", "所有 open 的 issue"], ["label", "只导入带指定标签的 issue"]], d.sync.importScope, (v) => { d.sync.importScope = v; touchP(); renderProjectPage(); }, { style: "max-width:260px" }),
            d.sync.importScope === "label" ? inp(d.sync, "importLabel", { placeholder: "标签，如 agent", style: "max-width:160px" }) : null), "导入后进入「待规划」，指派智能体后才会执行")
        : null,
      ["two_way", "push"].includes(d.sync.mode) ? h("div", { class: "checks" },
        checkboxP(d.sync.pushNew, (on) => { d.sync.pushNew = on; touchP(); }, "新建工作项时默认同时创建 GitHub issue", "新建时可单独取消勾选"),
        checkboxP(d.sync.postDeliverable, (on) => { d.sync.postDeliverable = on; touchP(); }, "智能体的交付结果回写为 GitHub 评论")) : null,
      field("状态映射", h("table", { class: "map-table" },
        h("tr", {}, h("th", {}, "工作项状态"), h("th", {}, "GitHub issue")),
        h("tr", {}, h("td", {}, "待规划 / 待办 / 进行中"), h("td", {}, "open")),
        h("tr", {}, h("td", {}, "待审核"), h("td", {}, h("code", {}, "open"), " + ", h("code", {}, S.github?.reviewLabel || "in-review"), " 标签")),
        h("tr", {}, h("td", {}, "完成"), h("td", {}, "closed（completed）")),
        h("tr", {}, h("td", {}, "已取消"), h("td", {}, "closed（not planned）"))), "GitHub 只有 open / closed，所以「待审核」用标签表示：进入待审核时打上、离开时摘掉。GitHub 上关闭或重新打开 issue 时，工作项状态也会对应变化")),
    d.sync.source === "multica" && d.multica ? section("Multica", "优先使用平台设置中的 Multica HTTP 连接，未配置时使用服务账号的 CLI。读取目录不会导入任务；选择后保存，再点立即导入。", multicaDirectory(d.multica, touchP), checkboxP(d.multica.writeBack, (on) => { d.multica.writeBack = on; touchP(); }, "允许写回已关联工作项的状态", "默认只读。双方都修改时优先远端；blocked 和自定义状态跳过并记录，不自动指派。")) : null,
    linearSection(p),
    leadSection(p),
    section("同步记录", p.lastSyncAt ? `上次同步：${new Date(p.lastSyncAt).toLocaleString()}` : "还没有同步过",
      h("div", { class: "row" }, h("button", { disabled: p.repo && p.sync.mode !== "off" ? null : "", onclick: async (e) => {
        e.target.disabled = true; e.target.textContent = "同步中…";
        try { toast(await issuesApi.sync(p.id), "ok"); } catch (err) { fail(err); }
        renderProjectPage();
      } }, "立即同步"), p.pendingRemote ? h("span", { class: "muted", style: "font-size:12.5px" }, `GitHub 上有 ${p.pendingRemote} 个 issue 尚未导入`) : null),
      log.length ? h("div", {}, log.slice(0, 10).map((l) => h("div", { class: "log-row " + l.kind }, h("span", { class: "time", style: "margin-left:0;min-width:80px" }, ago(l.at)), h("span", {}, l.text)))) : null),
    section("危险操作", null, h("div", {}, h("button", { class: "danger", onclick: async () => {
      if (!confirm(`删除项目「${p.name}」及其全部 ${p.counts.total} 个工作项？此操作不可撤销（不会删除 GitHub 上的 issue）。`)) return;
      await issuesApi.deleteProject(p.id);
      pg.draft = null;
      setProject(issuesApi.projects()[0]?.id ?? null);
      renderProjectPage();
    } }, "删除项目"))),
    bar));
}
function stagedPolicySection(delivery,touch) {
  const cfg=delivery.staged, box=h('div',{});
  const fields=[['strong','规划 / 困难执行'],['alternate','规划 / 困难执行的备用模型'],['execution','执行模型（首选）'],['review','独立 Review 首选模型']];
  if(S.concurrency?.supportsReviewAlternate) fields.push(['reviewAlternate','独立 Review 备用模型（可选）']);
  if(cfg){
    const sources=Object.keys(settings.get().runtimes).filter(k=>k!=='builtin');
    fill(box,'读取模型目录…');
    Promise.all(sources.map(async runtime=>{
      const data=await api(`/runtimes/${encodeURIComponent(runtime)}/models`).catch(()=>({models:[]}));
      return (data.models??[]).map(m=>({runtime,model:m.id}));
    })).then(lists=>{
      const choices=lists.flat();fill(box,...fields.map(([k,label])=>{
        const optional=k==='reviewAlternate', owner=optional?delivery:cfg, current=owner[k];
        const opts=[...choices];if(current?.model && !opts.some(m=>m.model===current.model && m.runtime===current.runtime)) opts.push(current);
        const ix=opts.findIndex(m=>m.model===current?.model && m.runtime===current?.runtime);
        return field(label,select([['',optional?'无备用（只用主评）':'选择目录中的模型'],...opts.map((m,j)=>[String(j),`${m.runtime} · ${m.model}`])],ix<0?'':String(ix),v=>{if(v!=='' || optional){owner[k]=v===''?null:opts[Number(v)];touch();}},{'aria-label':label}));
      }));
    });
  }
  return section('进行中 · 分阶段交付','仅对首次开工的 developer 工单生效。模型许可仅限本项目对应阶段，不改变角色默认模型、兜底或容量。停用后已开工单按原交接收尾。',checkboxP(!!cfg,on=>{delivery.staged=on?{}:null;touch();renderProjectPage();},'规划 → 执行 → 独立 Review'),cfg && S.concurrency?.supportsExecutionMode ? field('执行模型分派',select([['conservative','保守：简单 / 普通且低风险'],['difficulty','按难度：简单 / 普通'],['planned','按难度与方案：含设计完备的复杂单']],delivery.executionMode??'conservative',v=>{delivery.executionMode=v;touch();},{'aria-label':'执行模型分派'}),'后两种不按风险标签改派。复杂单交接须含 PRD 依据、设计、实施步骤、验收用例，且没有未决设计；保留 QA、独立 Review 和返工升级。') : null,box);
}
function flowScanSection(policy, touch) {
  const qty = (k, label) => {
    const input = h('input', { type:'number', min:1, max:100, step:1, 'aria-label':label, style:'max-width:100px', oninput:e=>{policy[k]=e.target.valueAsNumber; touch();} });
    input.value=policy[k]; return field(label,input);
  };
  return section('自动扫描与补单','每 5 分钟检查水位。先待办、后待规划，两栏合计每轮最多检查 10 张；各栏目标或上限先到就停。未通过或超时也计数。只排队未启动的批次 1 分钟后单独重试，不重扫全板。人工阻塞和未满足的依赖不会被绕过。',
    checkboxP(policy.on,on=>{policy.on=on;touch();},'启用自动扫描','项目负责人关闭时不运行。手动全量扫描不受此处限制。'),
    h('div',{class:'fields'},h('b',{},'待办 → 开工'),qty('runLow','进行中低于多少张时启动'),qty('runTarget','进行中补到多少张停止'),qty('todoMax','待办每轮最多检查几张')),
    h('div',{class:'fields'},h('b',{},'待规划 → 待办'),qty('readyLow','可开工待办低于多少张时启动'),qty('readyTarget','可开工待办补到多少张停止'),qty('backlogMax','待规划每轮最多检查几张')));
}
const LINEAR_MODES = [["two_way", "双向同步"], ["import", "仅从 Linear 导入"], ["push", "仅推送到 Linear"], ["off", "关闭同步"]];
const lg = { teamPick: "", members: {}, loading: {} };
const AUTO_SCOPES = [["off", "不自动：在 Hub 里指派智能体后才执行"], ["all", "全部自动：团队里的 issue 都交给智能体"], ["assignees", "只做指定成员的 issue"]];
const AUTO_STATES = [["backlog", "Backlog（待规划）"], ["todo", "Todo（待办）"], ["in_progress", "In Progress（进行中）"]];
/** Linear 自动执行范围：谁的 issue、处于什么状态时，不用人指派就交给智能体 */
function linearAutoField(p, cfg, save) {
  const A = { scope: "off", assignees: [], states: ["todo"], ...(cfg.autoRun ?? {}) };
  const put = (patch) => save({ autoRun: { ...A, ...patch } });
  const parts = [select(AUTO_SCOPES, A.scope, (v) => put({ scope: v }), { style: "max-width:360px" })];
  if (A.scope === "assignees") {
    const list = lg.members[p.id];
    if (!list && !lg.loading[p.id]) {
      lg.loading[p.id] = true;
      issuesApi.linearMembers(p.id).then((m) => { lg.members[p.id] = m ?? []; }).catch(() => { lg.members[p.id] = []; }).finally(() => { lg.loading[p.id] = false; renderProjectPage(); });
    }
    const chosen = new Set(A.assignees.map((x) => x.id));
    const pool = list ?? A.assignees;
    parts.push(pool.length
      ? h("div", { class: "checks" }, ...pool.map((m) => checkboxP(chosen.has(m.id), (on) => put({ assignees: on ? [...A.assignees.filter((x) => x.id !== m.id), m] : A.assignees.filter((x) => x.id !== m.id) }), m.name)))
      : h("div", { class: "muted", style: "font-size:12.5px" }, list ? "没有读到团队成员，先同步一次 Linear 再来选" : "正在读取团队成员…"));
    if (!A.assignees.length) parts.push(h("div", { class: "callout warn" }, "还没有选择成员，目前不会自动执行任何 issue。"));
  }
  if (A.scope !== "off") {
    const states = new Set(A.states);
    parts.push(h("div", { class: "muted", style: "font-size:12.5px;margin-top:6px" }, "处于以下状态时接手："),
      h("div", { class: "checks" }, ...AUTO_STATES.map(([v, t]) => checkboxP(states.has(v), (on) => put({ states: on ? [...A.states.filter((x) => x !== v), v] : A.states.filter((x) => x !== v) }), t))));
    if (!A.states.length) parts.push(h("div", { class: "callout warn" }, "没有勾选任何状态，目前不会自动执行任何 issue。"));
  }
  return field("自动执行", h("div", {}, ...parts),
    "命中范围的 issue 会按内容选研发角色并开始执行，bug 自动分诊也遵守这个范围。改派给范围外的人或拖出所选状态：还没开跑的取消自动指派，正在跑的不打断。你在 Hub 里手动指派、手动运行不受限制");
}
const multicaDirectories = new WeakMap();
function multicaDirectory(binding, touch) {
  let state = multicaDirectories.get(binding);
  if (!state) { state = { spaces: [], projects: [], serial: 0, message: "先读取工作区，或手动填写 UUID。" }; multicaDirectories.set(binding, state); }
  const rerender = () => { if (pg.draft?.multica === binding && viewActive("project")) renderProjectPage(); };
  const list = async (type) => {
    const serial = ++state.serial;
    state.loading = true; state.message = "正在读取…"; rerender();
    try {
      const rows = await (type === "spaces" ? rpc("work.multicaWorkspaces") : rpc("work.multicaProjects", binding.workspace));
      if (serial !== state.serial) return;
      state[type] = rows;
      if (type === "spaces" && rows.length === 1 && !binding.workspace) { changeSpace(rows[0].id); await list("projects"); return; }
      state.message = rows.length ? `读取到 ${rows.length} 个${type === "spaces" ? "工作区" : "项目"}` : `没有可见的${type === "spaces" ? "工作区" : "项目"}，请检查服务账号权限。`;
    } catch (e) { if (serial === state.serial) state.message = `读取失败：${e.message}`; }
    finally { if (serial === state.serial) { state.loading = false; rerender(); } }
  };
  const options = (rows, value, prompt) => [["", prompt], ...(value && !rows.some((x) => x.id === value) ? [[value, `当前选择：${value}`]] : []), ...rows.map((x) => [x.id, x.name])];
  const changeSpace = (v) => { ++state.serial; state.loading = false; if (binding.workspace !== v) { binding.project = ""; binding.writeBack = false; state.projects = []; } binding.workspace = v; touch(); };
  const manual = (key) => h("input", { value: binding[key], "aria-label": `Multica ${key} UUID`, onchange: (e) => { const v = e.target.value.trim(); if (key === "workspace") changeSpace(v); else { binding.project = v; binding.writeBack = false; touch(); } rerender(); } });
  // 没配 HTTP 直连、服务器上又没有 CLI：先说清楚在哪配，别等点了「读取工作区」才给一句死胡同的报错
  const notConnected = !settings.get().multicaOrigin ? h("div", { class: "callout warn" },
    h("div", {}, h("b", {}, "还没有连接 Multica。"),
      h("div", { class: "muted", style: "font-size:12.5px;margin-top:4px" }, "读取目录会回落到 Hub 服务器上的 multica CLI；没装 CLI 就读不到。填一次实例地址和 Token 即可，所有项目共用。")),
    h("span", { style: "margin-left:auto" }),
    h("button", { class: "primary", onclick: () => { sg.tab = "integrations"; showView("settings"); } }, "去设置连接")) : null;
  return h("div", { class: "fields" }, notConnected, field("工作区", h("div", { class: "row" }, select(options(state.spaces, binding.workspace, "请选择工作区"), binding.workspace, (v) => { changeSpace(v); if (v) list("projects"); else rerender(); }, { "aria-label": "Multica 工作区" }), h("button", { disabled: state.loading, onclick: () => list("spaces") }, "读取工作区"))),
    field("空间下的项目", h("div", { class: "row" }, select(options(state.projects, binding.project, "请选择项目"), binding.project, (v) => { binding.project = v; binding.writeBack = false; touch(); rerender(); }, { "aria-label": "Multica 项目", disabled: !binding.workspace }), h("button", { disabled: state.loading || !binding.workspace, onclick: () => list("projects") }, "刷新项目"))),
    h("small", { role: "status" }, state.message), h("details", {}, h("summary", {}, "手动填写 UUID"), field("工作区 UUID", manual("workspace")), field("项目 UUID", manual("project"))));
}
function linearSection(p) {
  const L = settings.get().linear ?? { connected: false };
  if (!L.connected) return section("Linear", "项目绑定一个 Linear 团队后，工作项与 Linear issue 双向同步。",
    h("div", { class: "callout warn" }, "还没有连接 Linear。", h("button", { class: "primary", onclick: () => { sg.tab = "integrations"; showView("settings"); } }, "去设置连接")));
  if (!p.linear) {
    const used = new Set(issuesApi.projects().filter((x) => x.linear).map((x) => x.linear.teamId));
    const pick = select([["", "选择团队…"], ...(L.teams ?? []).map((t) => [t.id, used.has(t.id) ? `${t.name}（${t.key}，已绑定其他项目）` : `${t.name}（${t.key}）`])], lg.teamPick, (v) => (lg.teamPick = v), { style: "max-width:320px" });
    [...pick.options].forEach((o) => { if (used.has(o.value)) o.disabled = true; });
    return section("Linear", "一个项目对应一个 Linear 团队（一个团队也只能绑定一个项目）。",
      h("div", { class: "row" }, pick,
        h("button", { class: "primary", onclick: async () => {
          if (!lg.teamPick) return toast("先选择一个团队", "err");
          try { await issuesApi.connectLinear(p.id, lg.teamPick); lg.teamPick = ""; pg.draft = null; renderProjectPage(); toast("已绑定 Linear 团队，点「同步 Linear」导入 issue", "ok"); } catch (e) { fail(e); }
        } }, "绑定"),
        h("span", { class: "muted", style: "font-size:12.5px" }, `以 ${L.viewer} 的身份访问`)));
  }
  const cfg = p.linear;
  const save = (patch) => issuesApi.saveProject({ name: p.name, key: p.key, linear: { ...cfg, ...patch } }, p.id).then(() => renderProjectPage()).catch(fail);
  const label = h("input", { placeholder: "标签，如 agent", style: "max-width:160px", value: cfg.importLabel, onchange: (e) => save({ importLabel: e.target.value.trim() || "agent" }) });
  return section("Linear", "工作项与 Linear issue 同步：导入 open issue、新建时同步创建、状态与优先级写回、交付结果回写评论。",
    h("div", { class: "callout" }, h("span", { class: "lin-mark", "aria-hidden": "true" }), h("b", {}, cfg.teamName), h("span", { class: "tag" }, cfg.teamKey), h("span", { class: "ok-text" }, "已绑定"),
      h("span", { style: "margin-left:auto" }),
      h("button", { disabled: cfg.mode === "off" ? "" : null, onclick: async (e) => {
        e.target.disabled = true; e.target.textContent = "同步中…";
        try { toast(await issuesApi.syncLinear(p.id), "ok"); } catch (err) { fail(err); }
        renderProjectPage();
      } }, "同步 Linear"),
      h("button", { class: "danger", onclick: async () => { if (confirm(`解绑 Linear 团队 ${cfg.teamName}？已关联的工作项会保留 Linear 编号，但不再同步。`)) { await issuesApi.disconnectLinear(p.id); renderProjectPage(); } } }, "解绑")),
    (() => {
      const src = p.sync.source ?? (p.linear ? "linear" : p.repo ? "github" : "manual");
      if (src === "linear") return null;
      return h("div", { class: "callout" },
        h("div", {}, h("b", {}, "当前来源是「" + (src === "github" ? "GitHub 仓库" : src === "multica" ? "Multica 项目" : "仅手动创建") + "」，不会从 Linear 导入 issue。"),
          h("div", { class: "muted", style: "font-size:12.5px;margin-top:4px" }, "但下面的推送设置仍然有效：本地新建或改动的、已关联 Linear 的工作项，会把状态写回 Linear。要让 issue 来自 Linear，把上面的来源改过来。")));
    })(),
    field("同步方向", select(LINEAR_MODES, cfg.mode, (v) => save({ mode: v }), { style: "max-width:320px" })),
    (p.sync.source ?? (p.linear ? "linear" : p.repo ? "github" : "manual")) === "linear" && ["two_way", "import"].includes(cfg.mode)
      ? field("导入范围", h("div", { class: "fields", style: "gap:8px" },
          h("div", { class: "row" },
            select([["all", "所有未完成的 issue"], ["label", "只导入带指定标签的 issue"], ["assignee", "只导入指派给指定成员的 issue"]], cfg.importScope, async (v) => {
              // 切到「按指派人」且还没选人时，默认选当前连接 Linear 的账号（也就是「我」）
              if (v === "assignee" && !(cfg.importAssignees ?? []).length) {
                const me = await issuesApi.linearMe().catch(() => null);
                return save({ importScope: v, importAssignees: me ? [{ id: me.id, name: me.name }] : [] });
              }
              save({ importScope: v });
            }, { style: "max-width:280px" }),
            cfg.importScope === "label" ? label : null),
          cfg.importScope === "assignee" ? importAssigneePicker(p, cfg, save) : null),
          cfg.importScope === "assignee" ? "按 Linear 上的指派人筛选；只影响以后的新导入，已经导入的工作项不会删除" : "导入后进入「待规划」，保留 Linear 优先级")
      : null,
    ["two_way", "import"].includes(cfg.mode) ? linearAutoField(p, cfg, save) : null,
    ["two_way", "push"].includes(cfg.mode) ? h("div", { class: "checks" },
      checkboxP(cfg.pushNew, (on) => save({ pushNew: on }), "新建工作项时默认同时创建 Linear issue", "新建时可单独取消勾选"),
      checkboxP(cfg.postDeliverable, (on) => save({ postDeliverable: on }), "智能体的交付结果回写为 Linear 评论")) : null,
    ["two_way", "push"].includes(cfg.mode) ? flowRules(p) : null,
    field("状态映射", h("table", { class: "map-table" },
      h("tr", {}, h("th", {}, "工作项状态"), h("th", {}, "Linear 状态类型")),
      h("tr", {}, h("td", {}, "待规划"), h("td", {}, "Backlog")),
      h("tr", {}, h("td", {}, "待办"), h("td", {}, "Unstarted（Todo）")),
      h("tr", {}, h("td", {}, "进行中 / 待审核"), h("td", {}, "Started（待审核优先匹配名称含 Review 的状态）")),
      h("tr", {}, h("td", {}, "完成"), h("td", {}, "Completed")),
      h("tr", {}, h("td", {}, "已取消"), h("td", {}, "Canceled"))), "优先级 1 紧急 · 2 高 · 3 中 · 4 低 与 Linear 一致。Hub 里的修改实时写回；Linear 上的完成、取消、重新打开和优先级修改在下次同步时拉回"),
    h("div", { class: "muted", style: "font-size:12.5px" }, cfg.lastSyncAt ? `上次同步：${new Date(cfg.lastSyncAt).toLocaleString()}${cfg.pendingRemote ? ` · ${cfg.pendingRemote} 个不在导入范围内` : ""}` : "还没有同步过"));
}
function checkboxP(checked, onchange, label, small) {
  const input = h("input", { type: "checkbox", onchange: (e) => onchange(e.target.checked) });
  input.checked = checked;
  return h("label", { class: "check" }, input, h("span", {}, label, small ? h("small", {}, small) : null));
}

/** 项目设置：仓库检查（自动接入） */
const obState = {};
function onboardBlock(p) {
  const wrap = h("div", { class: "fields" }, h("span", { class: "muted" }, "读取中…"));
  const busy = (k) => obState[p.id] === k;
  const go = (k, method, okMsg) => async () => {
    obState[p.id] = k; paint();
    try { await rpc(method, p.id); toast(okMsg, "ok"); } catch (e) { fail(e); }
    obState[p.id] = null; load();
  };
  let o = null;
  const load = () => rpc("work.onboard", p.id).then((x) => { o = x; paint(); }).catch(() => {});
  const paint = () => {
    const btn = (k, label, method, okMsg, primary) => h("button", { class: primary ? "primary" : "", disabled: obState[p.id] ? "" : null, onclick: go(k, method, okMsg) }, busy(k) ? `${label}中…` : label);
    const items = (o?.items ?? []).filter((x) => x.status === "pending");
    const done = (o?.items ?? []).filter((x) => x.status !== "pending");
    const item = (it) => {
      const el = h("input", { style: "flex:1;min-width:200px;font-size:12.5px" }); el.value = it.kind === "knowledge" ? it.value.split("|").slice(1).join("|") : it.value;
      const val = () => (it.kind === "knowledge" ? `${it.value.split("|")[0]}|${el.value}` : el.value);
      return h("div", { class: "panel-box", style: "padding:10px 12px;display:grid;gap:6px" },
        h("div", { class: "row", style: "gap:8px;align-items:baseline" }, h("b", { style: "font-size:13px" }, it.label.split("：")[0].split(" ")[0]), h("span", { class: "muted", style: "font-size:12px" }, it.why)),
        h("div", { class: "row", style: "gap:8px" }, el,
          h("button", { onclick: () => rpc("work.applyOnboard", p.id, it.id, false).then(load).catch(fail) }, "忽略"),
          h("button", { class: "primary", onclick: () => rpc("work.applyOnboard", p.id, it.id, true, val() !== it.value ? val() : "").then(() => { toast("已采纳", "ok"); load(); }).catch(fail) }, "采纳")));
    };
    fill(wrap,
      h("div", { class: "row", style: "gap:8px;flex-wrap:wrap" },
        btn("inspect", o ? "重新检查" : "检查仓库", "work.inspectRepo", "检查完成"),
        o ? btn("trial", "试跑这些命令", "work.trialOnboard", "试跑完成", true) : null,
        o ? btn("know", "起草项目知识", "work.draftKnowledge", "已起草项目知识") : null,
        o ? h("span", { class: "muted", style: "font-size:12px" }, `上次检查：${ago(o.at)}`) : null),
      o ? [
        o.stack.length ? h("div", { style: "font-size:13px" }, h("span", { class: "muted" }, "技术栈："), o.stack.join("、")) : null,
        o.commands.length ? h("div", {}, h("div", { class: "muted", style: "font-size:12.5px;margin-bottom:4px" }, o.status === "inspected" ? "试跑时会依次执行下面的命令（在接入用的独立工作目录里，写入隔离下）：" : "试跑结果："),
          h("table", { class: "lc-table", style: "border:none;width:100%" }, h("tbody", {}, o.commands.map((c) => h("tr", {},
            h("td", { style: "width:80px" }, c.ok === true ? h("span", { class: "ok-text" }, "✓ 通过") : c.ok === false ? h("span", { class: "err-text", title: c.tail }, "✕ 失败") : c.skipped ? h("span", { class: "muted", title: c.skipped }, "跳过") : h("span", { class: "muted" }, o.status === "trying" ? "…" : "待试跑")),
            h("td", {}, h("code", { style: "font-size:12px" }, c.cmd), c.tail ? h("details", {}, h("summary", { class: "muted", style: "font-size:12px;cursor:pointer" }, "失败输出"), h("pre", { style: "white-space:pre-wrap;font-size:11.5px;max-height:220px;overflow:auto" }, c.tail)) : null),
            h("td", { class: "muted", style: "font-size:12px" }, c.why), h("td", { class: "muted", style: "width:60px" }, c.secs != null ? `${c.secs} 秒` : "")))))) : null,
        o.problems.length ? h("div", { class: "warn", style: "font-size:12.5px" }, o.problems.map((x) => h("div", {}, "· ", x))) : null,
        items.length ? h("div", { style: "display:grid;gap:8px" }, h("div", { class: "muted", style: "font-size:12.5px" }, `${items.length} 项建议待处理（可以先改再采纳）：`), items.map(item)) : null,
        done.length ? h("div", { class: "muted", style: "font-size:12px" }, `已处理 ${done.length} 项：`, done.map((x) => `${x.status === "applied" ? "✓" : "—"} ${x.label.slice(0, 40)}`).join("；")) : null,
      ] : h("div", { class: "muted", style: "font-size:12.5px" }, "还没有检查过这个仓库。"));
  };
  load();
  return wrap;
}
