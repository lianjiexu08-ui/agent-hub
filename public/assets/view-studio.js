// ======================= 智能体工作室 =======================
const MODELS = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", tag: "默认", desc: "综合能力强，适合大多数智能体和多步骤任务", price: "$4 / $20 每百万 tokens" },
  { id: "claude-fable-5-2", name: "Claude Fable 5.2", tag: "最强", desc: "最难的推理与长程任务；更慢、更贵", price: "$8 / $40 每百万 tokens" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", tag: "均衡", desc: "速度与能力兼顾，适合日常写作和编码", price: "$2 / $10 每百万 tokens" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", tag: "最快", desc: "简单、高频任务，成本最低", price: "$0.10 / $0.50 每百万 tokens" },
];
const modelShort = (id) => modelLabel(id).replace("Claude ", "");
const EFFORTS = [["low", "低 · 简单任务，最快"], ["medium", "中 · 默认"], ["high", "高 · 复杂任务"], ["xhigh", "很高 · 长程编码与多步骤任务"], ["max", "最高 · 不计成本"]];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const studio = {
  init() {},
  agents: () => S.agents.map((a) => ({ runtime: "builtin", cliModel: "", skills: [], ...a })),
  skills: () => S.skills,
  agent: (n) => studio.agents().find((a) => a.name === n),
  skill: (id) => S.skills.find((s) => s.id === id),
  usage: (id) => studio.agents().filter((a) => (a.skills ?? []).includes(id)).map((a) => a.name),
  saveAgent: (a, orig) => act("studio.saveAgent", a, orig ?? null),
  deleteAgent: (n) => act("studio.deleteAgent", n),
  saveSkill: (s, orig) => act("studio.saveSkill", s, orig ?? null),
  deleteSkill: (id) => act("studio.deleteSkill", id),
  nextSkillId() { let n = S.skills.length + 1; while (S.skills.some((s) => s.id === "skill-" + n)) n++; return "skill-" + n; },
};

// ---------- 工作室状态 ----------
const st = { sel: { kind: "agent", id: null }, draft: null, orig: null, attachTo: null, realTools: [], realMcp: [] };
const clone = (x) => JSON.parse(JSON.stringify(x));
const isDirty = () => st.draft != null && (st.sel.id == null || JSON.stringify(st.draft) !== st.orig);
function loadDraft() {
  const { kind, id } = st.sel;
  if (kind === "agent") st.draft = id ? clone(studio.agent(id) ?? null) : null;
  else if (kind === "skill") st.draft = id ? clone(studio.skill(id) ?? null) : { id: studio.nextSkillId(), name: "", description: "", instructions: "", createdBy: ME };
  else st.draft = null;
  st.orig = JSON.stringify(st.draft);
}
function selectStudio(kind, id, opts = {}) {
  if (isDirty() && !confirm("有未保存的修改，确定离开？")) return;
  st.sel = { kind, id };
  st.attachTo = opts.attachTo ?? null;
  loadDraft();
  renderStudio();
  $("#studioMain").scrollTop = 0;
  if (viewActive("config")) setHash("config", { studio: kind, sel: id });
}
function touch() {
  const bar = $("#savebar");
  if (bar) bar.classList.toggle("clean", !isDirty());
}

/** 重新拉取自定义工具与 MCP 列表。保存/删除后必须调用，否则列表要等重新进入视图才更新 */
async function reloadStudioData() {
  try { [st.realTools, st.realMcp] = await Promise.all([api("/tools"), api("/mcp-servers")]); } catch { /* 拉取失败时保留旧数据 */ }
}

async function loadConfig() {
  await reloadStudioData();
  if (!st.sel.id && st.sel.kind === "agent") { st.sel.id = studio.agents()[0]?.name ?? null; loadDraft(); }
  renderStudio();
}

function renderStudio() {
  renderStudioSide();
  const { kind } = st.sel;
  const main = $("#studioMain");
  if (kind === "agent" && st.draft) fill(main, h("div", { class: "studio-inner" }, agentEditor()));
  else if (kind === "skill" && st.draft) fill(main, h("div", { class: "studio-inner" }, skillEditor()));
  else if (kind === "tools") fill(main, h("div", { class: "studio-inner" }, toolsView()));
  else if (kind === "mcp") fill(main, h("div", { class: "studio-inner" }, mcpView()));
  else fill(main, h("div", { class: "empty" }, "在左侧选择一个智能体或技能"));
}

function renderStudioSide() {
  const sel = (k, id) => st.sel.kind === k && st.sel.id === id;
  fill($("#studioSide"), 
    h("div", { class: "side-head" }, h("span", {}, `智能体 ${studio.agents().length}`),
      h("button", { onclick: () => openBuilder(null), title: "通过与 AI 对话创建" }, "✦ 新建")),
    studio.agents().map((a) => h("div", { class: "side-item" + (sel("agent", a.name) ? " sel" : ""), onclick: () => selectStudio("agent", a.name) },
      avatar(a.name),
      h("div", { class: "meta" }, h("div", { class: "t" }, a.name, h("span", { class: "model-chip" }, (a.runtime ?? "builtin") === "builtin" ? modelShort(a.model) : rtDef(a.runtime).short),
        (S.modelProblems ?? []).some((x) => x.agent === a.name) ? h("span", { class: "lstate fail", title: "配置的模型在本机不可用，运行时会直接用兜底模型" }, "模型不可用") : null),
        h("div", { class: "s" }, a.description || "—")))),
    h("div", { class: "side-head" }, h("span", {}, `技能 ${studio.skills().length}`),
      h("button", { onclick: () => selectStudio("skill", null), title: "从空白开始写" }, "+ 新建"),
      h("button", { onclick: () => openSkillImporter(), title: "粘贴一段技能说明或给一个地址，由 AI 整理成技能" }, "✦ AI 新建")),
    studio.skills().map((s) => h("div", { class: "side-item" + (sel("skill", s.id) ? " sel" : ""), onclick: () => selectStudio("skill", s.id) },
      h("span", { class: "skill-icon" }, "✦"),
      h("div", { class: "meta" }, h("div", { class: "t" }, s.name), h("div", { class: "s" }, `${studio.usage(s.id).length} 个智能体在用 · ${s.description || "—"}`)))),
    st.sel.kind === "skill" && st.sel.id == null
      ? h("div", { class: "side-item sel" }, h("span", { class: "skill-icon" }, "✦"), h("div", { class: "meta" }, h("div", { class: "t" }, st.draft?.name || "新技能"), h("div", { class: "s" }, "未保存")))
      : null,
    h("div", { class: "side-head" }, h("span", {}, "连接")),
    h("div", { class: "side-item" + (st.sel.kind === "tools" ? " sel" : ""), onclick: () => selectStudio("tools", "tools") },
      h("span", { class: "skill-icon", style: "color:var(--muted);background:var(--panel-2)" }, "⚙"), h("div", { class: "meta" }, h("div", { class: "t" }, "工具目录"), h("div", { class: "s" }, `内置 ${(S.builtinTools ?? []).length} 个 · 自定义 ${st.realTools.length} 个`))),
    h("div", { class: "side-item" + (st.sel.kind === "mcp" ? " sel" : ""), onclick: () => selectStudio("mcp", "mcp") },
      h("span", { class: "skill-icon", style: "color:var(--muted);background:var(--panel-2)" }, "⇄"), h("div", { class: "meta" }, h("div", { class: "t" }, "MCP 服务器"), h("div", { class: "s" }, `${st.realMcp.length} 个服务器`))),
    null,
  );
}

// ---------- 表单小部件 ----------
const section = (title, desc, ...body) => h("div", { class: "ed-section" }, h("div", { class: "lbl" }, h("b", {}, title), desc ? h("span", {}, desc) : null), h("div", { class: "fields" }, body));
const field = (label, input, help) => h("div", { class: "field" }, h("label", {}, label), input, help ? h("div", { class: "help" }, help) : null);
function textIn(obj, key, attrs = {}) {
  const tag = attrs.multiline ? "textarea" : "input";
  const { multiline, ...rest } = attrs;
  const el = h(tag, { ...rest, oninput: (e) => { obj[key] = e.target.value; touch(); } }, multiline ? obj[key] : null);
  if (!multiline) el.value = obj[key] ?? "";
  return el;
}
function listIn(obj, key, placeholder) {
  const el = h("input", { placeholder, oninput: (e) => { obj[key] = e.target.value.split(/[,，]/).map((x) => x.trim()).filter(Boolean); touch(); } });
  el.value = obj[key].join(", ");
  return el;
}
function checkbox(checked, onchange, label, small) {
  const input = h("input", { type: "checkbox", onchange: (e) => { onchange(e.target.checked); touch(); } });
  input.checked = checked;
  return h("label", { class: "check" }, input, h("span", {}, label, small ? h("small", {}, small) : null));
}
const toggleIn = (arr, v, on) => { const i = arr.indexOf(v); if (on && i < 0) arr.push(v); if (!on && i >= 0) arr.splice(i, 1); };
/** 从「设置 → 模型」里已启用的模型中选择；当前绑定的模型若已停用也会显示出来 */
function modelPicker(d) {
  const list = settings.models().filter((m) => m.enabled || m.id === d.model);
  const wrap = h("div", { class: "models" }, list.map((m) => {
    const prov = settings.provider(m.providerId);
    return h("div", {
        class: "model-opt" + (d.model === m.id ? " sel" : "") + (prov?.verifiedAt || simulateMode() ? "" : " warn"), "data-id": m.id,
        onclick: () => { d.model = m.id; wrap.querySelectorAll(".model-opt").forEach((x) => x.classList.toggle("sel", x.dataset.id === m.id)); touch(); },
      },
      h("div", { class: "n" }, m.label, m.tag ? h("span", { class: "model-chip" }, m.tag) : null),
      h("div", { class: "d" }, m.enabled ? (m.desc ?? m.modelId) : "已在设置中停用，请改选其他模型"),
      h("div", { class: "p" }, `${prov?.name ?? "—"} · ${simulateMode() ? "演示模式" : prov?.verifiedAt ? (m.price ?? m.modelId) : "连接未配置凭据"}`));
  }));
  return h("div", {}, wrap, h("div", { class: "help", style: "margin-top:6px" }, "模型和凭据在 ", h("a", { class: "link", onclick: () => showView("settings") }, "设置 → 模型"), " 中统一管理"));
}
function savebar(label, onSave, onCancel) {
  return h("div", { class: "savebar" + (isDirty() ? "" : " clean"), id: "savebar" },
    h("span", { class: "hint" }, label), h("button", { onclick: onCancel }, st.sel.id ? "放弃修改" : "取消"), h("button", { class: "primary", onclick: onSave }, st.sel.id ? "保存" : "创建"));
}

// ---------- 智能体编辑 ----------
function agentEditor() {
  const d = st.draft;
  const others = studio.agents().filter((a) => a.name !== st.sel.id);
  const deleg = d.delegation === "any" ? "any" : d.delegation === "none" ? "none" : "list";
  const skillChips = h("div", { class: "chips" },
    d.skills.map((id) => {
      const s = studio.skill(id);
      return h("span", { class: "chip", title: s?.description ?? "", onclick: () => selectStudio("skill", id) },
        h("span", { class: "skill-icon" }, "✦"), s?.name ?? id,
        h("span", { class: "x", title: "移除", onclick: (e) => { e.stopPropagation(); toggleIn(d.skills, id, false); renderStudio(); touch(); } }, "×"));
    }),
    select([["", "+ 添加已有技能"], ...studio.skills().filter((s) => !d.skills.includes(s.id)).map((s) => [s.id, s.name])], "",
      (v) => { if (v) { d.skills.push(v); renderStudio(); touch(); } }, { style: "width:auto" }),
    h("a", { class: "link", style: "font-size:13px", onclick: () => selectStudio("skill", null, { attachTo: st.sel.id }) }, "+ 新建技能"));

  const save = async () => {
    try {
      const orig = st.sel.id;
      const a = await studio.saveAgent(d, orig);
      st.sel.id = a.name;
      loadDraft();
      renderStudio();
      renderAssigneeFilter();
      toast(`已保存 ${a.name}`, "ok");
    } catch (e) { fail(e); }
  };
  return [
    h("div", { class: "ed-head" },
      h("span", { class: "avatar lg", style: `--hue:${hue(d.name || "?")}` }, (d.name || "?")[0].toUpperCase()),
      h("div", {}, h("h2", {}, st.sel.id, h("span", { class: "model-chip" }, (studio.agent(st.sel.id)?.runtime ?? "builtin") === "builtin" ? modelShort(studio.agent(st.sel.id)?.model) : `${rtDef(studio.agent(st.sel.id)?.runtime).short}${studio.agent(st.sel.id)?.cliModel ? " · " + studio.agent(st.sel.id).cliModel : ""}`)), h("div", { class: "sub" }, studio.agent(st.sel.id)?.description || "—")),
      h("div", { class: "actions" },
        h("button", { onclick: () => { if (isDirty() && !confirm("放弃未保存的修改，用 AI 调整？")) return; loadDraft(); openBuilder(st.sel.id); } }, "✦ 用 AI 调整"),
        h("button", { class: "danger", onclick: () => {
          if (!confirm(`删除智能体 ${st.sel.id}？`)) return;
          studio.deleteAgent(st.sel.id).then(() => {
            st.sel = { kind: "agent", id: studio.agents()[0]?.name ?? null };
            loadDraft(); renderStudio(); renderAssigneeFilter();
          }).catch(fail);
        } }, "删除"))),
    section("基本信息", "名称用于指派和委派，描述会展示给其他智能体，帮助它们判断该找谁。",
      field("名称", textIn(d, "name", { placeholder: "如 weekly-reporter" }), "字母、数字、- 和 _"),
      field("描述", textIn(d, "description", { placeholder: "一句话说明它负责什么" }))),
    section("运行底座", "这个智能体实际在哪里运行。编码类任务建议交给 Claude Code 等 CLI 智能体，在项目仓库的独立工作目录里改代码、提 PR。",
      runtimePicker(d)),
    section("模型", (d.runtime ?? "builtin") === "builtin" ? "不同智能体可以用不同模型：难题用强模型，高频简单任务用快模型。" : `由 ${rtDef(d.runtime).name} 调用模型。`,
      (d.runtime ?? "builtin") === "builtin"
        ? [modelPicker(d), field("思考强度", select(EFFORTS, d.effort, (v) => { d.effort = v; touch(); }, { style: "max-width:320px" }), "越高越仔细，也越慢、越贵")]
        : [cliModelField(d), S.concurrency?.total ? allowedModelField(d) : h("small", {class:"muted"}, "重启新版后端后可设置角色许可模型")] ),
    section("技能", "技能是可复用的专业指令。智能体平时只看到技能名称和「何时使用」，需要时才加载完整指令。", skillChips),
    section("系统提示词", "定义角色、职责、工作方式和输出要求。",
      textIn(d, "system", { multiline: true, class: "prompt-area", placeholder: "你是……负责……" })),
    section("协作", "能否把子任务交给其他智能体，以及订阅哪些消息主题。",
      field("委派", select([["none", "不能委派"], ["any", "可以委派给任何智能体"], ["list", "只能委派给指定智能体"]], deleg, (v) => {
        d.delegation = v === "list" ? [] : v;
        renderStudio(); touch();
      }, { style: "max-width:320px" })),
      deleg === "list" ? h("div", { class: "checks" }, others.map((o) => checkbox(d.delegation.includes(o.name), (on) => toggleIn(d.delegation, o.name, on), o.name, o.description))) : null,
      field("订阅主题", listIn(d, "subscribe", "如 drafts, reviews（逗号分隔）"), "主题上有新消息时自动唤醒这个智能体")),
    section("工具", "内置工具始终可用；文件、命令类会真的在服务器上读写执行，按需开启。",
      field("始终可用", (() => {
        const meta = (S.builtinTools ?? []).filter((t) => t.always);
        const byGroup = {};
        for (const t of meta) (byGroup[t.group] ??= []).push(t.name);
        return h("div", { class: "chips" }, Object.entries(byGroup).map(([g, names]) => h("span", { class: "chip", style: "padding:0 8px;cursor:default", title: names.join("、") }, `${g} ${names.length}`)));
      })(), "协作、工作项、流程、检索类；具体清单见左侧「工具目录」"),
      h("div", { class: "checks" },
        checkbox(d.serverTools.includes("web_search"), (on) => toggleIn(d.serverTools, "web_search", on), "联网搜索", "web_search，由 Anthropic 服务端执行"),
        checkbox(d.serverTools.includes("web_fetch"), (on) => toggleIn(d.serverTools, "web_fetch", on), "网页抓取", "web_fetch，读取对话中出现的链接")),
      field("扩展工具", builtinToolToggles(d),
        "开启文件或命令工具后，这个任务会在项目仓库的独立工作目录里执行；命令受超时与输出上限约束，路径不能逃出该目录"),
      field("自定义工具", st.realTools.length
        ? h("div", { class: "checks" }, st.realTools.map((t) => checkbox(d.tools.includes(t.name), (on) => toggleIn(d.tools, t.name, on), t.name, t.description)))
        : h("div", { class: "muted", style: "font-size:13px" }, "还没有注册 webhook 工具")),
      field("MCP 服务器", st.realMcp.length
        ? h("div", { class: "checks" }, st.realMcp.map((m) => checkbox(d.mcp.includes(m.name), (on) => toggleIn(d.mcp, m.name, on), m.name, m.transport === "stdio" ? m.command : m.url)))
        : h("div", { class: "muted", style: "font-size:13px" }, "还没有注册 MCP 服务器"))),
    section("高级", null,
      field("最大轮数", (() => { const el = h("input", { type: "number", min: 1, max: 200, style: "max-width:120px", oninput: (e) => { d.maxTurns = Number(e.target.value) || 30; touch(); } }); el.value = d.maxTurns; return el; })(),
        "单次运行中与模型往返的上限，防止失控")),
    savebar("有未保存的修改", save, () => { loadDraft(); renderStudio(); }),
  ];
}

// ---------- 技能编辑 ----------
function skillEditor() {
  const d = st.draft;
  const isNew = st.sel.id == null;
  const users = isNew ? [] : studio.usage(st.sel.id);
  const save = async () => {
    try {
      const s = await studio.saveSkill(d, st.sel.id);
      if (isNew && st.attachTo) {
        const a = clone(studio.agent(st.attachTo));
        if (a && !a.skills.includes(s.id)) { a.skills.push(s.id); await studio.saveAgent(a, a.name); }
        toast(`已创建技能「${s.name}」并添加到 ${st.attachTo}`, "ok");
        st.sel = { kind: "agent", id: st.attachTo };
        st.attachTo = null;
      } else {
        toast(isNew ? `已创建技能「${s.name}」` : `已保存「${s.name}」`, "ok");
        st.sel = { kind: "skill", id: s.id };
      }
      loadDraft();
      renderStudio();
    } catch (e) { fail(e); }
  };
  const cancel = () => {
    if (isNew) { st.draft = null; const back = st.attachTo; st.attachTo = null; st.sel = back ? { kind: "agent", id: back } : { kind: "agent", id: studio.agents()[0]?.name }; loadDraft(); renderStudio(); }
    else { loadDraft(); renderStudio(); }
  };
  return [
    h("div", { class: "ed-head" },
      h("span", { class: "skill-icon lg" }, "✦"),
      h("div", {}, h("h2", {}, isNew ? "新建技能" : studio.skill(st.sel.id)?.name),
        h("div", { class: "sub" }, isNew ? (st.attachTo ? `创建后会添加到 ${st.attachTo}` : "可复用的专业指令，可挂到任意智能体上") : `${users.length} 个智能体在用 · 创建者 ${d.createdBy ?? ME}`)),
      !isNew ? h("div", { class: "actions" }, h("button", { class: "danger", onclick: () => {
        if (!confirm(`删除技能「${d.name}」？${users.length ? `\n${users.join("、")} 将不再使用它。` : ""}`)) return;
        studio.deleteSkill(st.sel.id).then(() => {
          st.sel = { kind: "agent", id: studio.agents()[0]?.name };
          loadDraft(); renderStudio();
        }).catch(fail);
      } }, "删除")) : null),
    section("基本信息", "「何时使用」决定智能体在什么情况下加载这个技能，写得越具体越准。",
      field("名称", textIn(d, "name", { placeholder: "如 周报模板" })),
      field("标识", textIn(d, "id", { placeholder: "如 weekly-report" }), "英文标识，智能体通过它加载技能"),
      field("何时使用", textIn(d, "description", { placeholder: "如 生成周报、月报等定期汇报时使用" })),
      checkbox(!!d.always, (v) => { d.always = v; }, "常驻", "挂载它的智能体每次都直接拿到正文，不用自己加载。适合必须遵守的规范；正文会占用提示长度")),
    section("指令", "加载技能后智能体会读到的完整内容，支持 Markdown。可以写步骤、模板、检查清单、示例。",
      textIn(d, "instructions", { multiline: true, class: "prompt-area", placeholder: "## 步骤\n\n1. …\n2. …" })),
    !isNew ? section("使用者", "在智能体的「技能」里添加或移除。",
      users.length ? h("div", { class: "chips" }, users.map((n) => h("span", { class: "chip", onclick: () => selectStudio("agent", n) }, avatar(n), n, h("span", { style: "width:4px" }))))
        : h("div", { class: "muted", style: "font-size:13px" }, "还没有智能体使用这个技能")) : null,
    savebar(isNew ? "新技能尚未创建" : "有未保存的修改", save, cancel),
  ];
}

/**
 * 用一段现成的技能素材建技能：粘贴 prompt 正文，或给一个地址由服务器抓取。
 * 整理结果先进编辑器，用户确认后再保存——AI 起草的东西不该直接进库。
 */
function openSkillImporter() {
  const text = h("textarea", { class: "prompt-area", style: "min-height:160px", placeholder: "把技能说明粘进来。可以是一段 prompt、一份规范、一个检查清单……" });
  const url = h("input", { placeholder: "或者填一个 https 地址，如 https://…/skill.md（可选）" });
  const note = h("span", { class: "muted", style: "font-size:12.5px" });
  const go = async (btn) => {
    if (!text.value.trim() && !url.value.trim()) return note.textContent && toast("先粘贴内容或填地址", "err");
    btn.disabled = true; note.textContent = "正在整理…";
    try {
      const d = await rpc("assistant.draftSkill", { text: text.value, url: url.value.trim() });
      closeModal(true);
      selectStudio("skill", null);
      // 已经存在同名标识时加后缀，避免直接覆盖别人的技能
      let id = d.id;
      while (studio.skill(id)) id = `${d.id}-${Math.random().toString(36).slice(2, 6)}`;
      st.draft = { id, name: d.name, description: d.description, instructions: d.instructions, createdBy: ME };
      renderStudio();
      toast(`已整理成技能「${d.name}」，确认后保存`, "ok");
    } catch (e) { note.textContent = ""; fail(e); } finally { btn.disabled = false; }
  };
  const submit = h("button", { class: "primary", onclick: (e) => go(e.currentTarget) }, "交给 AI 整理");
  fill($("#modal"), h("div", { class: "modal", onclick: (e) => e.stopPropagation() },
    h("div", { class: "dr-head" }, h("span", {}, "用 AI 新建技能")),
    h("div", { class: "fields" },
      text,
      h("div", { class: "row", style: "gap:10px;align-items:center" }, url),
      h("div", { class: "help" }, "地址只支持 https，由 Hub 服务器抓取后整理；整理结果先进编辑器，不会直接入库。")),
    h("div", { class: "modal-foot" }, note, h("span", { style: "margin-left:auto" }),
      h("button", { onclick: () => closeModal() }, "取消"), submit)));
  $("#modal").classList.add("open"); $("#modal").setAttribute("aria-hidden", "false");
  setTimeout(() => text.focus());
}

// ---------- 工具 / MCP（真实数据，只读） ----------
/** 可选的内置工具：默认全关，按智能体开启。risk 决定标记颜色 */
function builtinToolToggles(d) {
  const meta = (S.builtinTools ?? []).filter((t) => t.always === false);
  d.builtinTools ??= [];
  if (!meta.length) return h("div", { class: "muted", style: "font-size:13px" }, "没有可选的扩展工具");
  return h("div", { class: "checks" }, meta.map((t) => {
    const marked = t.risk === "exec" ? h("span", { class: "err-text" }, "可执行命令")
      : t.risk === "write" ? h("span", { style: "color:var(--accent)" }, "可写文件")
      : null;
    return checkbox(d.builtinTools.includes(t.name), (on) => toggleIn(d.builtinTools, t.name, on), t.name,
      h("span", {}, t.desc, marked ? h("span", { style: "margin-left:6px;font-size:11.5px" }, `· ${marked.textContent}`) : null));
  }));
}

function toolsView() {
  const meta = S.builtinTools ?? [];
  const groups = [...new Set(meta.map((t) => t.group))];
  const usageOf = (name, always) => {
    if (always) return "全部智能体";
    const names = studio.agents().filter((a) => (a.builtinTools ?? []).includes(name)).map((a) => a.name);
    return names.length ? names.join("、") : "未启用";
  };
  const riskTag = (r) => (r === "exec" ? h("span", { class: "tag", style: "color:var(--failed);border-color:currentColor" }, "执行")
    : r === "write" ? h("span", { class: "tag", style: "color:var(--accent);border-color:currentColor" }, "写入")
    : r === "read" ? h("span", { class: "tag" }, "只读") : null);

  const form = sg.toolForm;
  const toolForm = form ? (() => {
    const f = { name: "", description: "", url: "", timeoutMs: 60000, input_schema: '{"type":"object","properties":{}}', ...form };
    const name = h("input", { placeholder: "如 lookup_order（字母数字下划线）", oninput: (e) => (f.name = e.target.value) });
    name.value = f.name;
    const desc = h("input", { placeholder: "一句话说明这个工具做什么", oninput: (e) => (f.description = e.target.value) });
    desc.value = f.description;
    const url = h("input", { placeholder: "https://example.com/hooks/lookup_order", oninput: (e) => (f.url = e.target.value) });
    url.value = f.url;
    const timeout = h("input", { type: "number", min: 1, max: 600, style: "max-width:120px", oninput: (e) => (f.timeoutMs = Number(e.target.value) * 1000 || 60000) });
    timeout.value = Math.round(f.timeoutMs / 1000);
    const schema = h("textarea", { class: "prompt-area", style: "min-height:110px;font-family:var(--mono)", oninput: (e) => (f.input_schema = e.target.value) }, f.input_schema);
    const status = h("span", { style: "font-size:12.5px" });
    const save = async () => {
      let parsed;
      try { parsed = JSON.parse(f.input_schema || "{}"); }
      catch { status.className = "err-text"; status.textContent = "input_schema 不是合法 JSON"; return; }
      status.className = "muted"; status.textContent = "保存中…";
      try {
        await rpc("studio.saveTool", { name: f.name.trim(), description: f.description.trim(), url: f.url.trim(), timeoutMs: f.timeoutMs, input_schema: parsed, headers: {} });
        sg.toolForm = null;
        await Promise.all([refreshState(), reloadStudioData()]); renderStudio();
        toast(`已保存工具 ${f.name}`, "ok");
      } catch (err) { status.className = "err-text"; status.textContent = err.message; }
    };
    return h("div", { class: "card" },
      h("div", { class: "ttl" }, form.name ? `编辑 ${form.name}` : "新建自定义工具"),
      field("名称", name, "调用时模型看到的名字，不能与内置工具重名"),
      field("说明", desc, "模型据此判断什么时候调用，写清楚输入输出"),
      field("地址", url, "Hub 会 POST {input, context:{taskId, agent}} 到这个地址，期望返回 {content} 或纯文本"),
      field("超时", h("div", { class: "row" }, timeout, h("span", { class: "muted", style: "font-size:12.5px" }, "秒"))),
      field("input_schema", schema, "JSON Schema，描述参数结构"),
      h("div", { class: "row" },
        h("button", { class: "primary", onclick: save }, "保存"),
        h("button", { onclick: () => { sg.toolForm = null; renderStudio(); } }, "取消"),
        status));
  })() : null;

  return [
    h("div", { class: "ed-head" }, h("div", {}, h("h2", {}, "工具目录"), h("div", { class: "sub" }, "智能体能调用的全部能力：内置的始终可用，扩展的按智能体开启"))),
    h("div", { class: "ed-section" }, h("div", { class: "lbl" }, h("b", {}, "内置工具"), h("span", {}, "由 Hub 直接实现，不需要额外依赖")),
      h("div", { class: "fields" }, groups.map((g) => h("div", {},
        h("b", { style: "font-size:13px" }, g),
        h("table", { class: "map-table", style: "width:100%;margin-top:6px" },
          h("tr", {}, h("th", {}, "工具"), h("th", {}, "作用"), h("th", {}, "级别"), h("th", {}, "谁在用")),
          meta.filter((t) => t.group === g).map((t) => h("tr", {},
            h("td", {}, h("code", {}, t.name)),
            h("td", { style: "font-size:12.5px" }, t.desc),
            h("td", {}, riskTag(t.risk) ?? h("span", { class: "muted", style: "font-size:12px" }, "无副作用")),
            h("td", { class: "muted", style: "font-size:12px;max-width:260px" }, usageOf(t.name, t.always))))))))),
    h("div", { class: "ed-section" }, h("div", { class: "lbl" }, h("b", {}, "自定义工具"), h("span", {}, `HTTP webhook 实现，${st.realTools.length} 个`)),
      h("div", { class: "fields" },
        st.realTools.length ? h("div", { class: "grid" }, st.realTools.map((t) => h("div", { class: "card" },
          h("div", { class: "row" }, h("b", {}, t.name), h("span", { style: "margin-left:auto" }),
            h("button", { onclick: () => { sg.toolForm = { ...t, input_schema: JSON.stringify(t.input_schema, null, 2) }; renderStudio(); } }, "编辑"),
            h("button", { class: "danger", onclick: () => { if (!confirm(`删除工具 ${t.name}？使用它的智能体会失去这个能力。`)) return; rpc("studio.deleteTool", t.name).then(async () => { await Promise.all([refreshState(), reloadStudioData()]); renderStudio(); toast("已删除", "ok"); }).catch(fail); } }, "删除")),
          h("div", { class: "muted" }, t.description),
          kv(["URL", h("code", {}, t.url), "超时", `${t.timeoutMs} ms`], { style: "margin-top:6px" }),
          h("details", {}, h("summary", { class: "muted" }, "input_schema"), h("pre", {}, JSON.stringify(t.input_schema, null, 2))))))
          : h("div", { class: "muted", style: "font-size:13px" }, "还没有自定义工具。适合把内部系统的查询能力接进来，例如查订单、查日志、触发构建。"),
        toolForm ?? h("div", {}, h("a", { class: "link", style: "font-size:13px", onclick: () => { sg.toolForm = {}; renderStudio(); } }, "+ 新建自定义工具")))),
  ];
}
/** 常用 MCP 服务器预设：点一下就把表单填好，只留需要用户决定的部分（令牌、路径、连接串） */
const MCP_PRESETS = [
  { name: "playwright", label: "Playwright", desc: "浏览器自动化：打开页面、点击、填表、截图、读控制台与网络请求。验收前端改动最有用。", transport: "stdio", command: "npx", args: "-y\n@playwright/mcp@latest", env: "", needs: null },
  { name: "context7", label: "Context7 文档", desc: "按库名查最新版本文档，避免模型用过期 API。", transport: "stdio", command: "npx", args: "-y\n@upstash/context7-mcp@latest", env: "", needs: null },
  { name: "sequential-thinking", label: "结构化思考", desc: "把复杂问题拆成可回溯的推理步骤，适合排障与方案权衡。", transport: "stdio", command: "npx", args: "-y\n@modelcontextprotocol/server-sequential-thinking", env: "", needs: null },
  { name: "memory", label: "长期记忆", desc: "跨会话保存实体与关系，适合需要记住项目约定的智能体。", transport: "stdio", command: "npx", args: "-y\n@modelcontextprotocol/server-memory", env: "MEMORY_FILE_PATH=<改成服务器上一个可写路径>", needs: "填一个可写路径" },
  { name: "filesystem", label: "文件系统", desc: "按目录读写文件。Hub 已内置 worktree 内的读写工具，这个用于访问额外目录。", transport: "stdio", command: "npx", args: "-y\n@modelcontextprotocol/server-filesystem\n<改成要开放的绝对路径>", env: "", needs: "填要开放的目录" },
  { name: "postgres", label: "PostgreSQL", desc: "只读查询数据库，适合排查数据问题、核对线上状态。", transport: "stdio", command: "npx", args: "-y\n@modelcontextprotocol/server-postgres\npostgresql://user:pass@host:5432/db", env: "", needs: "替换连接串" },
  { name: "fetch", label: "网页抓取", desc: "抓取网页并转成 Markdown。需要服务器装有 uv。", transport: "stdio", command: "uvx", args: "mcp-server-fetch", env: "", needs: "需要 uv" },
  { name: "github-remote", label: "GitHub（托管）", desc: "GitHub 官方远程 MCP，读写 issue、PR、代码。", transport: "http", url: "https://api.githubcopilot.com/mcp/", headers: "Authorization: Bearer <粘贴 GitHub 令牌>", needs: "填 GitHub 令牌" },
  { name: "github", label: "GitHub（本地）", desc: "GitHub MCP 的本地实现，用 npx 启动。", transport: "stdio", command: "npx", args: "-y\n@modelcontextprotocol/server-github", env: "GITHUB_PERSONAL_ACCESS_TOKEN=<粘贴 GitHub 令牌>", needs: "填 GitHub 令牌" },
];

function mcpView() {
  const form = sg.mcpForm;
  const linesOf = (pairs) => pairs.map(([k, v]) => `${k}=${v}`).join("\n");
  const mcpForm = form ? (() => {
    const f = { name: "", transport: "stdio", command: "", args: "", env: "", url: "", headers: "", timeoutMs: 120000, ...form };
    const name = h("input", { placeholder: "如 github（字母数字下划线）", oninput: (e) => (f.name = e.target.value) });
    name.value = f.name;
    const transport = select([["stdio", "stdio：在服务器上启动一个进程"], ["http", "http：连接远程 MCP 服务"]], f.transport, (v) => { f.transport = v; sg.mcpForm = { ...f }; renderStudio(); }, { style: "max-width:340px" });

    const command = h("input", { placeholder: "npx", oninput: (e) => (f.command = e.target.value) });
    command.value = f.command;
    const args = h("textarea", { class: "prompt-area", style: "min-height:56px;font-family:var(--mono)", placeholder: "每行一个参数，例如：\n-y\n@modelcontextprotocol/server-github", oninput: (e) => (f.args = e.target.value) }, f.args);
    const env = h("textarea", { class: "prompt-area", style: "min-height:56px;font-family:var(--mono)", placeholder: "每行一个，KEY=VALUE，例如：\nGITHUB_PERSONAL_ACCESS_TOKEN=github_pat_xxx", oninput: (e) => (f.env = e.target.value) }, f.env);
    const url = h("input", { placeholder: "https://api.githubcopilot.com/mcp/", oninput: (e) => (f.url = e.target.value) });
    url.value = f.url;
    const headers = h("textarea", { class: "prompt-area", style: "min-height:56px;font-family:var(--mono)", placeholder: "每行一个，KEY: VALUE，例如：\nAuthorization: Bearer github_pat_xxx", oninput: (e) => (f.headers = e.target.value) }, f.headers);
    const timeout = h("input", { type: "number", min: 1, max: 600, style: "max-width:120px", oninput: (e) => (f.timeoutMs = Number(e.target.value) * 1000 || 120000) });
    timeout.value = Math.round(f.timeoutMs / 1000);
    const status = h("span", { style: "font-size:12.5px" });

    const save = async () => {
      const parsePairs = (text, sep) => Object.fromEntries(text.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
        const i = l.indexOf(sep);
        return i < 0 ? ["", ""] : [l.slice(0, i).trim(), l.slice(i + sep.length).trim()];
      }).filter(([k]) => k));
      const payload = f.transport === "stdio"
        ? { name: f.name.trim(), transport: "stdio", command: f.command.trim(), args: f.args.split("\n").map((x) => x.trim()).filter(Boolean), env: parsePairs(f.env, "="), timeoutMs: f.timeoutMs }
        : { name: f.name.trim(), transport: "http", url: f.url.trim(), headers: parsePairs(f.headers, ":"), timeoutMs: f.timeoutMs };
      status.className = "muted"; status.textContent = "保存中…";
      try {
        await rpc("studio.saveMcp", payload);
        sg.mcpForm = null;
        await Promise.all([refreshState(), reloadStudioData()]); renderStudio();
        toast(`已保存 MCP 服务器 ${f.name}`, "ok");
      } catch (err) { status.className = "err-text"; status.textContent = err.message; }
    };

    return h("div", { class: "card" },
      h("div", { class: "ttl" }, form.name ? `编辑 ${form.name}` : "新建 MCP 服务器"),
      h("div", { class: "muted", style: "font-size:12.5px;margin-bottom:6px" }, "从下方「常用服务器」点一个预设可以自动填好，也可以手动填写。"),
      field("名称", name, "智能体通过这个名字勾选它"),
      field("传输方式", transport, "stdio 会在服务器上启动进程；http 连接远程服务，可带认证头"),
      f.transport === "stdio"
        ? [field("命令", command, "可执行文件，如 npx、uvx、node"), field("参数", args), field("环境变量", env, "只保存在服务端，不会显示回浏览器")]
        : [field("地址", url), field("请求头", headers, "用于认证，只保存在服务端")],
      field("超时", h("div", { class: "row" }, timeout, h("span", { class: "muted", style: "font-size:12.5px" }, "秒"))),
      h("div", { class: "row" },
        h("button", { class: "primary", onclick: save }, "保存"),
        h("button", { onclick: () => { sg.mcpForm = null; renderStudio(); } }, "取消"),
        status));
  })() : null;

  return [
    h("div", { class: "ed-head" }, h("div", {}, h("h2", {}, "MCP 服务器"), h("div", { class: "sub" }, "Hub 作为 MCP 客户端连接外部工具服务；注册后在智能体的「工具」里勾选启用"))),
    h("div", { class: "ed-section" }, h("div", { class: "fields" },
      h("div", { class: "callout" },
        h("div", {}, h("b", {}, "这里的 GitHub 只给智能体用，不会让 Hub 获得仓库授权。"),
          h("div", { class: "muted", style: "font-size:12.5px;margin-top:4px" },
            "绑定仓库、克隆代码、提交 PR 由 Hub 自己做，需要在「设置 → 集成与通知 → GitHub」或「项目设置」里单独连接。两处可以用同一个令牌。"))))),
    h("div", { class: "ed-section" }, h("div", { class: "lbl" }, h("b", {}, "已注册"), h("span", {}, `${st.realMcp.length} 个服务器`)),
      h("div", { class: "fields" },
        st.realMcp.length ? h("div", { class: "grid" }, st.realMcp.map((m) => {
          const out = h("div", {});
          const used = studio.agents().filter((a) => (a.mcp ?? []).includes(m.name)).map((a) => a.name);
          return h("div", { class: "card" },
            h("div", { class: "row" }, h("b", {}, m.name), h("span", { class: "tag" }, m.transport),
              h("span", { style: "margin-left:auto" }),
              h("button", { onclick: async (e) => {
                e.target.disabled = true; fill(out, h("span", { class: "muted" }, "连接中…"));
                try { const ts = await api(`/mcp-servers/${m.name}/tools`); fill(out, h("div", { class: "s-completed" }, `✓ ${ts.length} 个工具`), h("div", { class: "muted", style: "font-size:13px" }, ts.map((t) => t.name).join(", "))); }
                catch (err) { fill(out, h("div", { class: "s-failed" }, err.message)); }
                e.target.disabled = false;
              } }, "检测连接"),
              h("button", { onclick: () => {
                sg.mcpForm = m.transport === "stdio"
                  ? { ...m, args: (m.args ?? []).join("\n"), env: linesOf(Object.entries(m.env ?? {})) }
                  : { ...m, headers: linesOf(Object.entries(m.headers ?? {})), command: "", args: "", env: "" };
                renderStudio();
              } }, "编辑"),
              h("button", { class: "danger", onclick: () => {
                if (!confirm(`删除 ${m.name}？${used.length ? `${used.join("、")} 将失去这些工具。` : ""}`)) return;
                rpc("studio.deleteMcp", m.name).then(async () => { await Promise.all([refreshState(), reloadStudioData()]); renderStudio(); toast("已删除", "ok"); }).catch(fail);
              } }, "删除")),
            h("code", { class: "muted" }, m.transport === "stdio" ? [m.command, ...(m.args ?? [])].join(" ") : m.url),
            used.length ? h("div", { class: "muted", style: "font-size:12px;margin-top:6px" }, `使用者：${used.join("、")}`) : h("div", { class: "muted", style: "font-size:12px;margin-top:6px" }, "还没有智能体使用"),
            out);
        })) : h("div", { class: "muted", style: "font-size:13px" }, "还没有注册 MCP 服务器。"),
        mcpForm ?? h("div", {}, h("a", { class: "link", style: "font-size:13px", onclick: () => { sg.mcpForm = {}; renderStudio(); } }, "+ 新建 MCP 服务器")))),
    h("div", { class: "ed-section" }, h("div", { class: "lbl" }, h("b", {}, "常用服务器"), h("span", {}, "点「填入」把表单填好，需要令牌或路径的已标出")),
      h("div", { class: "fields" }, h("div", { class: "grid" }, MCP_PRESETS.map((p) => {
        const registered = st.realMcp.some((m) => m.name === p.name);
        return h("div", { class: "card" },
          h("div", { class: "row" }, h("b", {}, p.label), h("span", { class: "tag" }, p.transport),
            registered ? h("span", { class: "tag", style: "color:var(--accent);border-color:currentColor" }, "已注册") : null,
            h("span", { style: "margin-left:auto" }),
            h("button", { onclick: () => {
              sg.mcpForm = { name: p.name, transport: p.transport, command: p.command ?? "", args: p.args ?? "", env: p.env ?? "", url: p.url ?? "", headers: p.headers ?? "", timeoutMs: 180000 };
              renderStudio();
              $("#studioMain").scrollTop = 0;
            } }, registered ? "重新填入" : "填入")),
          h("div", { class: "muted", style: "font-size:12.5px;margin-top:4px" }, p.desc),
          p.needs ? h("div", { class: "muted", style: "font-size:12px;margin-top:4px" }, `需要：${p.needs}`) : null);
      })))),
  ];
}
