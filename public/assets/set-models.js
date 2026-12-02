// ======================= 设置页：模型服务 / 模型 / GitHub =======================
const sg = { editing: null, modelForm: null, toolForm: null, mcpForm: null };
function renderSettings() {
  if (holdWhileEditing("#settingsPage", renderSettings)) return;
  const S = settings.get();
  const usage = (mid) => studio.agents().filter((a) => a.model === mid).map((a) => a.name);
  const provStatus = (p) => simulateMode()
    ? h("span", { class: "muted", style: "font-size:12.5px" }, "演示模式 · 脚本化模型，无需凭据")
    : p.verifiedAt
      ? h("span", { class: "ok-text", style: "font-size:12.5px" }, p.method === "key" ? `✓ 已验证 · ${p.keyHint}` : "✓ 使用本机 ant 登录凭据")
      : h("span", { class: "err-text", style: "font-size:12.5px" }, "未配置凭据");

  // 连接编辑表单：协议、Base URL、API Key，保存前探测可用模型
  const presets = S.providerPresets ?? [];
  const provForm = (p) => {
    const f = {
      name: p?.name ?? "",
      type: p?.type ?? "anthropic",
      baseUrl: p?.baseUrl ?? "https://api.anthropic.com",
      method: p?.method === "profile" ? "profile" : "key",
      key: "",
    };
    const name = h("input", { placeholder: "连接名称，如 DeepSeek（团队）", oninput: (e) => (f.name = e.target.value) });
    name.value = f.name;
    const baseUrl = h("input", { placeholder: "https://api.deepseek.com/v1", oninput: (e) => (f.baseUrl = e.target.value) });
    baseUrl.value = f.baseUrl;
    const key = h("input", { type: "password", autocomplete: "off", placeholder: p?.keyHint ? `当前：${p.keyHint}（留空则不修改）` : "sk-…", oninput: (e) => (f.key = e.target.value) });
    const presetSel = select([["", "选择常用服务，自动填好地址与协议…"], ...presets.map((x) => [x.key, `${x.name} · ${x.type === "anthropic" ? "Anthropic 协议" : "OpenAI 协议"}`])], "", (v) => {
      const pr = presets.find((x) => x.key === v);
      if (!pr) return;
      f.type = pr.type;
      f.baseUrl = pr.baseUrl;
      if (!f.name) { f.name = pr.name; name.value = pr.name; }
      baseUrl.value = pr.baseUrl;
      typeSel.value = pr.type;
      note.textContent = pr.note ?? "";
      doc.textContent = pr.docs ? `申请 Key：${pr.docs}` : "";
    }, { style: "max-width:360px" });
    const typeSel = select([["anthropic", "Anthropic 协议（Messages API 及其兼容接口）"], ["openai", "OpenAI 协议（Chat Completions 及其兼容接口）"]], f.type, (v) => (f.type = v), { style: "max-width:360px" });
    const note = h("div", { class: "help", style: "min-height:16px" });
    const doc = h("div", { class: "help" });
    const methodCards = h("div", { class: "radio-row" },
      [["key", "API Key", "在服务商控制台创建的密钥；也可以填自建服务的令牌"], ["profile", "本机登录凭据", "仅 Anthropic 官方：使用服务器上 ant auth login 的登录状态"]].map(([v, t, d]) =>
        h("div", { class: "radio-card" + (f.method === v ? " sel" : ""), onclick: (e) => {
          f.method = v;
          e.currentTarget.parentElement.querySelectorAll(".radio-card").forEach((c, i) => c.classList.toggle("sel", i === (v === "key" ? 0 : 1)));
          keyField.style.display = v === "key" ? "" : "none";
        } }, h("b", {}, t), h("span", {}, d))));
    const keyField = field("API Key", key, "密钥只保存在服务端，页面上只显示掩码");
    keyField.style.display = f.method === "key" ? "" : "none";
    const status = h("span", { style: "font-size:12.5px" });
    const probed = h("div", { class: "chips", style: "margin-top:6px" });
    const showModels = (list) => fill(probed, ...(list?.length ? [
      h("span", { class: "muted", style: "font-size:12.5px;margin-right:4px" }, `探测到 ${list.length} 个模型：`),
      ...list.slice(0, 24).map((id) => h("button", { class: "chip", style: "padding:0 8px", title: "添加为模型条目", onclick: () => { sg.modelForm = { label: id, modelId: id, providerId: p?.id }; renderSettings(); } }, id)),
    ] : []));
    if (p?.models?.length) showModels(p.models);
    return h("div", { class: "card", style: "margin-top:8px" }, h("div", { class: "fields" },
      field("常用服务", presetSel, "选择后自动填好协议与 Base URL，也可以手动填写任意兼容地址"),
      field("名称", name),
      field("协议", typeSel),
      field("Base URL", baseUrl, "OpenAI 协议需要包含版本路径（通常以 /v1 结尾）；Anthropic 协议填站点根地址即可"),
      note, methodCards, keyField, doc,
      h("div", { class: "row" }, status, h("span", { style: "margin-left:auto" }),
        h("button", { onclick: () => { sg.editing = null; renderSettings(); } }, "取消"),
        h("button", { class: "primary", onclick: async (e) => {
          if (f.method === "key" && !f.key && p?.keyHint) f.key = undefined;
          e.target.disabled = true; status.className = "muted"; status.textContent = "正在连接并拉取模型列表…";
          try {
            await settings.verifyProvider(p?.id, f);
            sg.editing = null; renderSettings(); toast("连接已验证并保存", "ok");
          } catch (err) { status.className = "err-text"; status.textContent = err.message; e.target.disabled = false; }
        } }, "验证并保存")),
      h("div", {}, h("a", { class: "link", style: "font-size:12.5px", onclick: async (e) => {
        if (!p?.id) return;
        e.target.textContent = "拉取中…";
        try { await act("settings.listProviderModels", p.id); renderSettings(); toast("模型列表已刷新", "ok"); }
        catch (err) { e.target.textContent = "重新拉取模型"; fail(err); }
      } }, "重新拉取模型列表")),
      probed));
  };

  // 添加 / 编辑模型
  const modelForm = () => {
    const m = sg.modelForm;
    const provider = S.providers.find((p) => p.id === (m.providerId ?? S.providers[0]?.id)) ?? S.providers[0];
    const known = [...new Set([...(provider?.models ?? []), ...MODELS.map((x) => x.id)])];
    const label = h("input", { placeholder: "显示名称，如 DeepSeek Chat", oninput: (e) => (m.label = e.target.value) });
    label.value = m.label ?? "";
    const custom = h("input", { placeholder: "模型 ID", oninput: (e) => (m.modelId = e.target.value) });
    custom.value = m.modelId ?? "";
    return h("div", { class: "card", style: "margin-top:8px" }, h("div", { class: "fields" },
      field("使用的连接", select(S.providers.map((p) => [p.id, `${p.name}${p.type === "openai" ? "（OpenAI 协议）" : "（Anthropic 协议）"}`]), m.providerId ?? S.providers[0]?.id, (v) => { m.providerId = v; renderSettings(); }, { style: "max-width:360px" })),
      field("模型 ID", h("div", { class: "row" }, select([["", known.length ? "从该连接的模型中选…" : "先验证连接以拉取模型…"], ...known.map((id) => [id, id])], "", (v) => { if (v) { m.modelId = v; custom.value = v; if (!m.label) { m.label = v; label.value = v; } } }, { style: "max-width:320px" }), custom), "可以直接填写服务商文档里的模型名"),
      field("显示名称", label),
      h("div", { class: "row", style: "justify-content:flex-end" },
        h("button", { onclick: () => { sg.modelForm = null; renderSettings(); } }, "取消"),
        h("button", { class: "primary", onclick: () => settings.saveModel({ providerId: m.providerId ?? S.providers[0]?.id, ...m }).then(() => { sg.modelForm = null; renderSettings(); toast("模型已保存", "ok"); }).catch(fail) }, "保存"))));
  };

  // GitHub
  let ghBlock;
  const gh = S.github;
  if (gh.connected) {
    ghBlock = h("div", { class: "fields" },
      h("div", { class: "acct" }, avatar(gh.login), h("div", {}, h("b", {}, gh.login), h("div", { class: "muted", style: "font-size:12.5px" },
        `Personal Access Token · ${gh.tokenHint} · ${ago(gh.connectedAt)}`)),
        h("span", { style: "margin-left:auto" }),
        h("button", { onclick: () => rpc("settings.refreshGithubRepos").then(refreshState).then(() => { renderSettings(); toast("已刷新仓库列表", "ok"); }).catch(fail) }, "刷新仓库"),
        h("button", { class: "danger", onclick: () => settings.disconnectGithub().then(() => { renderSettings(); toast("已断开 GitHub"); }).catch(fail) }, "断开")),
      field("权限范围", h("div", { class: "chips" }, gh.scopes.map((s) => h("span", { class: "tag" }, s)))),
      field("可访问的仓库", h("div", { class: "chips" }, gh.repos.map((r) => h("span", { class: "chip", style: "padding:0 8px;cursor:default" }, ghIcon(), r))),
        "项目设置里绑定仓库时，从这些仓库中选择"));
  } else {
    const tok = h("input", { type: "password", autocomplete: "off", placeholder: "ghp_… 或 github_pat_…" });
    const st2 = h("span", { style: "font-size:12.5px" });
    ghBlock = h("div", { class: "fields" },
      h("div", { class: "radio-row" },
        h("div", { class: "radio-card", style: "cursor:default" }, h("b", {}, "Personal Access Token"),
          h("span", {}, "推荐 fine-grained token，授权到需要的仓库，权限：Contents、Issues、Pull requests 读写，Metadata 只读"),
          h("div", { class: "row", style: "margin-top:10px;flex-wrap:nowrap" }, tok,
            h("button", { onclick: async (e) => {
              e.target.disabled = true; st2.className = "muted"; st2.textContent = "验证中…";
              try { await settings.githubPAT(tok.value); renderSettings(); toast("GitHub 已连接", "ok"); }
              catch (err) { st2.className = "err-text"; st2.textContent = err.message; e.target.disabled = false; }
            } }, "验证")), st2)));
  }

  // Linear
  let lnBlock;
  const L = S.linear ?? { connected: false };
  if (L.connected) {
    lnBlock = h("div", { class: "fields" },
      h("div", { class: "acct" }, avatar(L.viewer), h("div", {}, h("b", {}, L.viewer), h("div", { class: "muted", style: "font-size:12.5px" },
        `Personal API Key · ${L.keyHint} · ${ago(L.connectedAt)}`)),
        h("span", { style: "margin-left:auto" }),
        h("button", { onclick: () => settings.refreshLinearTeams().then(() => { renderSettings(); toast("已刷新团队列表", "ok"); }).catch(fail) }, "刷新团队"),
        h("button", { class: "danger", onclick: () => settings.disconnectLinear().then(() => { renderSettings(); toast("已断开 Linear"); }).catch(fail) }, "断开")),
      field("可访问的团队", h("div", { class: "chips" }, (L.teams ?? []).map((t) => h("span", { class: "chip", style: "padding:0 8px;cursor:default" }, h("span", { class: "lin-mark", "aria-hidden": "true" }), `${t.name}（${t.key}）`))),
        "项目设置里绑定团队时，从这些团队中选择"));
  } else {
    const tok = h("input", { type: "password", autocomplete: "off", placeholder: "lin_api_…" });
    const st3 = h("span", { style: "font-size:12.5px" });
    lnBlock = h("div", { class: "fields" },
      h("div", { class: "radio-row" },
        h("div", { class: "radio-card", style: "cursor:default" }, h("b", {}, "Personal API Key"),
          h("span", {}, "在 Linear → Settings → Security & access → Personal API keys 创建；需要读写 issue 与评论的权限"),
          h("div", { class: "row", style: "margin-top:10px;flex-wrap:nowrap" }, tok,
            h("button", { onclick: async (e) => {
              e.target.disabled = true; st3.className = "muted"; st3.textContent = "验证中…";
              try { await settings.connectLinear(tok.value); renderSettings(); toast("Linear 已连接", "ok"); }
              catch (err) { st3.className = "err-text"; st3.textContent = err.message; e.target.disabled = false; }
            } }, "验证")), st3)));
  }

  const mcAddress = h("input", { type: "url", value: S.multicaOrigin || "", placeholder: "粘贴 Multica 项目链接或 API 地址", "aria-label": "Multica 地址" });
  const mcToken = h("input", { type: "password", autocomplete: "off", placeholder: "建议使用只读服务账号的 Token", "aria-label": "Multica Token" });
  const mcBlock = h("div", { class: "fields" }, S.multicaOrigin ? h("b", {}, `已配置 HTTP 直连：${S.multicaOrigin}`) : null,
    field("实例地址或项目链接", mcAddress), field("Personal Access Token", mcToken),
    h("div", { class: "row" }, h("button", { onclick: async (e) => {
      if (/^http:/i.test(mcAddress.value.trim()) && !confirm("此地址使用明文 HTTP，Token 会在网络中明文传输。仅在可信内网继续。")) return;
      const btn = e.currentTarget; btn.disabled = true;
      try { const count = await act("settings.connectMultica", mcAddress.value, mcToken.value); mcToken.value = ""; renderSettings(); toast(count ? `已连接，可见 ${count} 个工作区` : "已连接，但没有可见工作区，请检查账号权限", "ok"); }
      catch (err) { fail(err); } finally { btn.disabled = false; }
    } }, "测试并保存连接"), S.multicaOrigin ? h("button", { onclick: async () => { if (!confirm("移除 HTTP 连接？现有项目将改用服务账号的 Multica CLI。")) return; try { await act("settings.disconnectMultica"); renderSettings(); } catch (e) { fail(e); } } }, "移除连接") : null));
  const enabled = S.models.filter((m) => m.enabled);

  // 自定义模型服务：没有可用运行底座时使用
  const customService = h("div", {},
    S.providers.map((p) => sg.editing === p.id ? provForm(p) : h("div", { class: "callout", style: "margin-bottom:6px" },
      h("span", { class: "ai-mark" }, "A"), h("div", {}, h("b", {}, p.name), h("div", {}, provStatus(p))),
      h("span", { style: "margin-left:auto" }),
      h("span", { class: "muted", style: "font-size:12.5px" }, `${S.models.filter((m) => m.providerId === p.id).length} 个模型`),
      h("button", { onclick: () => { sg.editing = p.id; renderSettings(); } }, p.verifiedAt ? "修改" : "配置"),
      S.providers.length > 1 ? h("button", { class: "danger", onclick: () => settings.removeProvider(p.id).then(renderSettings).catch(fail) }, "移除") : null)),
    sg.editing === "new" ? provForm(null) : h("div", {}, h("a", { class: "link", style: "font-size:13px", onclick: () => { sg.editing = "new"; renderSettings(); } }, "+ 添加连接")),
    h("div", { class: "muted", style: "font-size:12px" }, "支持两种协议：Anthropic（Messages API）与 OpenAI（Chat Completions）。官方与兼容端点都可以，例如 DeepSeek、Kimi、智谱、通义、豆包、SiliconFlow、OpenRouter、Ollama、vLLM 等。"));

  fill($("#settingsPage"), h("div", { class: "studio-inner" },
    h("div", { class: "ed-head" }, h("div", {}, h("h2", {}, "设置"), h("div", { class: "sub" }, "全局配置，所有项目共用")),
      h("div", { class: "actions" }, demoFlag(""))),
    runtimesSection(customService),
    withId(section("模型", "内置运行底座（走自定义模型服务）的智能体只能绑定这里已启用的模型，默认模型用于新建智能体；CLI 底座的模型见上方对应卡片。",
      h("table", { class: "map-table", style: "width:100%" },
        h("tr", {}, h("th", {}, "模型"), h("th", {}, "连接"), h("th", {}, "智能体"), h("th", {}, "启用"), h("th", {}, "默认"), h("th", {})),
        S.models.map((m) => {
          const en = h("input", { type: "checkbox", onchange: (e) => {
            if (!e.target.checked && usage(m.id).length && !confirm(`${usage(m.id).join("、")} 正在使用该模型，停用后它们需要改用其他模型。继续？`)) { e.target.checked = true; return; }
            m.enabled = e.target.checked; settings.patch({}); renderSettings();
          } });
          en.checked = m.enabled;
          const df = h("input", { type: "radio", name: "defModel", onchange: () => { settings.patch({ defaultModel: m.id }); renderSettings(); } });
          df.checked = S.defaultModel === m.id;
          if (!m.enabled) df.disabled = true;
          const prov = settings.provider(m.providerId);
          return h("tr", {},
            h("td", {}, h("b", {}, m.label), h("div", { class: "muted", style: "font-size:12px;font-family:var(--mono)" }, m.modelId), m.price ? h("div", { class: "muted", style: "font-size:11.5px" }, m.price) : null),
            h("td", {}, prov?.name ?? "—", simulateMode() ? h("div", { class: "muted", style: "font-size:12px" }, "演示模式无需凭据") : prov && !prov.verifiedAt ? h("div", { class: "err-text", style: "font-size:12px" }, "未配置凭据") : null),
            h("td", { style: "font-size:12.5px" }, usage(m.id).join("、") || h("span", { class: "muted" }, "—")),
            h("td", {}, en), h("td", {}, df),
            h("td", {}, h("a", { class: "link", style: "font-size:12.5px", onclick: () => { sg.modelForm = { ...m }; renderSettings(); } }, "编辑"),
              !m.builtin ? [" ", h("a", { class: "link", style: "font-size:12.5px;color:var(--failed)", onclick: () => { if (usage(m.id).length) return fail(new Error("还有智能体在用这个模型")); settings.removeModel(m.id).then(renderSettings).catch(fail); } }, "删除")] : null));
        })),
      sg.modelForm ? modelForm() : h("div", {}, h("a", { class: "link", style: "font-size:13px", onclick: () => { sg.modelForm = {}; renderSettings(); } }, "+ 添加模型")),
      field("默认思考强度", select(EFFORTS, S.defaultEffort, (v) => settings.patch({ defaultEffort: v }), { style: "max-width:320px" }), `已启用 ${enabled.length} 个模型`))),
    section("GitHub", "用于项目绑定仓库、同步 issue、提交和合并 PR。", ghBlock),
    section("Multica", "自部署实例只需配置一次，无需 CLI。测试只读取工作区，不绑定项目，也不导入任务。", mcBlock),
    section("Linear", "用于项目绑定 Linear 团队，工作项与 Linear issue 双向同步。", lnBlock),
  ));
}
