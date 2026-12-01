// ======================= AI 构建器 =======================
const bd = { open: false, mode: "create", target: null, draft: null, newSkills: [], msgs: [], busy: false, changed: new Set(), turn: 0, input: "" };
const BLANK_AGENT = () => ({ name: "", description: "", model: settings.get().defaultModel, effort: settings.get().defaultEffort, system: "", skills: [], delegation: "none", subscribe: [], serverTools: [], tools: [], mcp: [], maxTurns: 30 });
const TEMPLATES = [
  { re: /周报|日报|月报|汇报|总结/, name: "weekly-reporter", model: "claude-sonnet-5-5", effort: "medium", why: "例行写作，Sonnet 又快又省",
    description: "汇总一段时间的工作进展，生成结构化周报", reuse: ["chinese-copy"],
    newSkills: [{ id: "weekly-report", name: "周报模板", description: "生成周报、月报等定期汇报时使用", instructions: "## 周报结构\n\n1. 本周完成（按项目分组，尽量量化）\n2. 进行中与风险\n3. 下周计划\n4. 需要的支持" }],
    ask: ["工作记录从哪里来？手动粘贴、工作项看板，还是某个 MCP 工具？", "按团队还是按个人出周报？"] },
  { re: /代码|审查|review|\bpr\b|重构|bug/i, name: "code-reviewer", model: "claude-opus-5-5", effort: "high", why: "代码审查需要较强推理",
    description: "审查代码变更，指出缺陷、风险与改进建议", reuse: [],
    newSkills: [{ id: "code-review-checklist", name: "代码审查清单", description: "审查代码变更时使用", instructions: "## 审查清单\n\n- 正确性：边界条件、错误处理、并发\n- 安全：输入校验、权限、敏感信息\n- 可维护性：命名、重复、复杂度\n- 测试：是否覆盖新增逻辑\n\n按严重程度从高到低输出。" }],
    ask: ["主要审查哪些语言或仓库？", "需要它直接给出修改补丁，还是只提意见？"] },
  { re: /客服|答疑|faq|咨询|问答|售后/i, name: "support-agent", model: "claude-haiku-5-5", effort: "low", why: "高频简单问答，Haiku 最快最省",
    description: "回答用户的常见问题，必要时转人工", reuse: ["chinese-copy"],
    newSkills: [{ id: "support-playbook", name: "答疑话术", description: "回复用户咨询时使用", instructions: "## 答疑原则\n\n1. 先确认问题，再给答案\n2. 答案控制在 3 句以内，附操作步骤\n3. 涉及退款、账号安全时转人工\n4. 不确定就说不确定，不要编造" }],
    ask: ["知识来源是什么？文档链接还是知识库 MCP？", "遇到答不了的问题，转给谁？"] },
  { re: /翻译|英文|日文|translate/i, name: "translator", model: "claude-sonnet-5-5", effort: "medium", why: "翻译质量与速度兼顾",
    description: "在中英文之间翻译文档，保持术语一致", reuse: [],
    newSkills: [{ id: "glossary-translation", name: "术语表翻译", description: "翻译含专业术语的文档时使用", instructions: "## 翻译要求\n\n- 术语优先使用术语表中的译法\n- 保留原文格式（标题、列表、代码块）\n- 意译优先于直译，但不增删信息" }],
    ask: ["主要是哪两种语言互译？", "有没有必须统一的术语表？"] },
  { re: /调研|研究|资料|竞品|分析|行业/, name: "analyst", model: "claude-opus-5-5", effort: "high", why: "调研需要多步推理和联网", serverTools: ["web_search", "web_fetch"],
    description: "围绕给定问题做调研分析，输出带来源的结论", reuse: ["web-research", "report-writing"], newSkills: [],
    ask: ["调研结果给谁看？需要多深入？", "有没有指定的信息来源或需要排除的来源？"] },
];
const GENERIC = { name: "assistant", model: "claude-opus-5-5", effort: "medium", why: "默认模型，综合能力最均衡", description: "", reuse: [], newSkills: [],
  ask: ["它的产出交给谁、以什么格式？", "需要联网，或者调用其他智能体吗？"] };
const SUGGESTS = ["帮我做一个每周写周报的助手", "一个审查代码的智能体", "客服答疑，要快要省", "做竞品调研并出报告"];

function uniqueName(base) { let n = base, i = 2; while (studio.agent(n)) n = `${base}-${i++}`; return n; }
function uniqueSkillId(base) { let n = base, i = 2; while (studio.skill(n) || bd.newSkills.some((s) => s.id === n)) n = `${base}-${i++}`; return n; }
const bSkill = (id) => bd.newSkills.find((s) => s.id === id) ?? studio.skill(id);
const skillNames = (ids) => ids.map((id) => `「${bSkill(id)?.name ?? id}」`).join("、") || "暂无";

function mockBuilderReply(text) {
  const d = bd.draft;
  const ch = (k) => bd.changed.add(k);
  if (bd.turn++ === 0 && bd.mode === "create") {
    const t = TEMPLATES.find((x) => x.re.test(text)) ?? GENERIC;
    d.name = uniqueName(t.name);
    d.description = t.description || text.slice(0, 40);
    d.model = t.model;
    d.effort = t.effort;
    d.serverTools = [...(t.serverTools ?? [])];
    d.system = `你是${d.description ? "负责「" + d.description + "」的智能体" : "一个智能体"}。\n\n## 用户的要求\n${text}\n\n## 工作方式\n- 先确认输入是否完整，缺信息时明确指出\n- 按相关技能的指令完成工作\n- 输出结构清晰，结论先行`;
    bd.newSkills = t.newSkills.map((s) => ({ ...s, id: uniqueSkillId(s.id), createdBy: "AI 助手" }));
    d.skills = [...t.reuse.filter((id) => studio.skill(id)), ...bd.newSkills.map((s) => s.id)];
    ["name", "model", "skills", "system", "tools"].forEach(ch);
    return `好的，我在右侧起草了「${d.name}」：\n\n· 职责：${d.description}\n· 模型：${modelShort(d.model)}（${t.why}）\n· 技能：${skillNames(d.skills)}${bd.newSkills.length ? "（标「新」的会随智能体一起创建）" : ""}\n\n还想确认两点：\n1. ${t.ask[0]}\n2. ${t.ask[1]}\n\n直接回复就行，也可以说「换成 Haiku」「加一个技能：xxx」「名字叫 xxx」。`;
  }
  const notes = [];
  const lower = text.toLowerCase();
  const m = MODELS.find((x) => lower.includes(x.id.split("-")[1]));
  if (m && m.id !== d.model) { d.model = m.id; ch("model"); notes.push(`模型换成了 ${m.name}：${m.desc}。`); }
  const nm = /(?:名字|名称|叫做?|改名为?)\s*[「"“']?([a-zA-Z0-9_-]{2,40})/.exec(text);
  if (nm) { d.name = nm[1]; ch("name"); notes.push(`名称改为 ${nm[1]}。`); }
  const sk = /(?:加|添加|新增|创建|新建)(?:一个|个)?技能[：:\s]*(.+)/.exec(text);
  if (sk) {
    const name = sk[1].split(/[，。,.\n]/)[0].trim().slice(0, 20) || "新技能";
    const s = { id: uniqueSkillId(studio.nextSkillId()), name, description: `需要「${name}」相关能力时使用`, createdBy: "AI 助手",
      instructions: `## ${name}\n\n（根据对话起草，可在「技能」里继续完善）\n\n1. 明确输入与期望输出\n2. 按步骤执行，每步自检\n3. 输出前对照验收标准检查` };
    bd.newSkills.push(s);
    d.skills.push(s.id);
    ch("skills");
    notes.push(`新建了技能「${name}」并挂到这个智能体上，指令先起草了一版，之后可以在「技能」里细改。`);
  } else {
    const reuse = studio.skills().find((s) => text.includes(s.name) && !d.skills.includes(s.id));
    if (reuse) { d.skills.push(reuse.id); ch("skills"); notes.push(`挂上了已有技能「${reuse.name}」。`); }
  }
  if (/去掉|移除|删掉/.test(text)) {
    const rm = d.skills.find((id) => text.includes(bSkill(id)?.name ?? "\u0000"));
    if (rm) { toggleIn(d.skills, rm, false); ch("skills"); notes.push(`移除了技能「${bSkill(rm).name}」。`); }
  }
  if (/联网|搜索|上网|查资料/.test(text) && !d.serverTools.includes("web_search")) { toggleIn(d.serverTools, "web_search", true); toggleIn(d.serverTools, "web_fetch", true); ch("tools"); notes.push("开启了联网搜索和网页抓取。"); }
  if (/委派|调用其他|分派|找其他/.test(text) && d.delegation === "none") { d.delegation = "any"; ch("tools"); notes.push("允许它把子任务委派给其他智能体。"); }
  if (/深入|仔细|更强|多想/.test(text)) { d.effort = "high"; ch("model"); notes.push("思考强度调到「高」。"); }
  if (/更快|省钱|便宜|成本/.test(text) && !m) { d.model = "claude-haiku-5-5"; d.effort = "low"; ch("model"); notes.push("为了更快更省，换成 Haiku 5.5，思考强度「低」。"); }
  if (!notes.length) {
    d.system = (d.system ? d.system + "\n\n" : "") + `## 补充要求\n${text}`;
    ch("system");
    notes.push("已把这条要求写进系统提示词。");
  }
  return `${notes.join("\n")}\n\n还有要调整的吗？满意的话点右下角「${bd.mode === "edit" ? "应用修改" : "创建智能体"}」。`;
}

function openBuilder(target) {
  Object.assign(bd, {
    open: true, mode: target ? "edit" : "create", target, draft: target ? clone(studio.agent(target)) : BLANK_AGENT(),
    newSkills: [], busy: false, changed: new Set(), turn: 0, input: "",
    msgs: [{ role: "ai", text: target
      ? `已载入「${target}」的当前配置（右侧）。想怎么调整？比如换模型、加一个技能、改写职责。`
      : "你好！描述一下你想要的智能体：它负责什么、产出什么、需要哪些能力。\n我会边聊边在右侧起草配置，技能也可以在对话里一起创建。" }],
  });
  fill($("#modal"), h("div", { class: "builder", onclick: (e) => e.stopPropagation() },
    h("div", { class: "b-head" }, h("span", { class: "ai-mark" }, "✦"),
      h("b", {}, target ? `用 AI 调整 · ${target}` : "用 AI 创建智能体"),
      demoFlag(""),
      h("span", { style: "margin-left:auto" }), h("button", { onclick: () => closeModal() }, "✕")),
    h("div", { class: "b-chat" }, h("div", { class: "b-msgs", id: "bMsgs" }), h("div", { class: "suggests", id: "bSuggests" }),
    h("div", { class: "b-input" },
        h("textarea", { id: "bInput", placeholder: "描述你的需要…（Enter 发送，Shift+Enter 换行）", oninput: (e) => (bd.input = e.target.value),
          onkeydown: (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); bSend(e.target.value); } } }),
        h("button", { class: "primary", onclick: () => bSend($("#bInput").value) }, "发送"))),
    h("div", { class: "b-draft", id: "bDraft" })));
  $("#modal").classList.add("open", "builder-wrap"); $("#modal").setAttribute("aria-hidden", "false");
  renderBMsgs();
  renderBDraft();
  setTimeout(() => $("#bInput")?.focus());
}

function renderBMsgs() {
  const box = $("#bMsgs");
  if (!box) return;
  fill(box, ...bd.msgs.map((m) => m.role === "ai"
      ? h("div", { class: "ai-row" }, h("span", { class: "ai-mark" }, "✦"), h("div", { class: "bubble ai" }, m.text))
      : h("div", { class: "bubble me" }, m.text)),
    ...(bd.busy ? [h("div", { class: "ai-row" }, h("span", { class: "ai-mark" }, "✦"), h("div", { class: "bubble ai typing" }, "正在思考"))] : []));
  box.scrollTop = box.scrollHeight;
  const sug = bd.mode === "create" && bd.turn === 0 ? SUGGESTS : bd.mode === "edit" && bd.turn === 0 ? ["换成 Sonnet", "加一个技能：输出前自检", "需要联网查资料"] : [];
  fill($("#bSuggests"), ...sug.map((s) => h("button", { onclick: () => bSend(s) }, s)));
}

function renderBDraft() {
  const d = bd.draft;
  const fl = (k) => (bd.changed.has(k) ? " flash" : "");
  const name = h("input", { placeholder: "名称（如 weekly-reporter）", oninput: (e) => (d.name = e.target.value.trim()) });
  name.value = d.name;
  const desc = h("input", { placeholder: "一句话描述", oninput: (e) => (d.description = e.target.value) });
  desc.value = d.description;
  const deleg = d.delegation === "any" ? "可委派给任何智能体" : d.delegation === "none" ? "不能委派" : `可委派给 ${d.delegation.join("、")}`;
  const commit = async () => {
    try {
      if (!d.name) throw new Error("先给智能体起个名称");
      for (const s of bd.newSkills.filter((s) => d.skills.includes(s.id) && !studio.skill(s.id))) await studio.saveSkill(s, null);
      const a = await studio.saveAgent(d, bd.mode === "edit" ? bd.target : null);
      const created = bd.mode === "create";
      closeModal(true);
      toast(created ? `已创建智能体 ${a.name}` : `已更新 ${a.name}`, "ok");
      st.sel = { kind: "agent", id: a.name };
      loadDraft();
      renderStudio();
      renderAssigneeFilter();
    } catch (e) { fail(e); }
  };
  fill($("#bDraft"), 
    h("div", { class: "card" + fl("name") },
      h("div", { class: "ttl" }, bd.mode === "edit" ? "调整后的配置" : "草稿"),
      h("div", { class: "row", style: "flex-wrap:nowrap" }, h("span", { class: "avatar lg", style: `--hue:${hue(d.name || "?")}` }, (d.name || "?")[0].toUpperCase()),
        h("div", { style: "flex:1;display:flex;flex-direction:column;gap:6px" }, name, desc))),
    h("div", { class: "card" + fl("model") }, h("div", { class: "ttl" }, "模型"),
      h("div", { class: "row" }, h("b", {}, MODELS.find((m) => m.id === d.model)?.name ?? d.model), h("span", { class: "model-chip" }, `思考强度 ${EFFORTS.find((e) => e[0] === d.effort)?.[1].split(" ·")[0]}`))),
    h("div", { class: "card" + fl("skills") }, h("div", { class: "ttl" }, `技能 ${d.skills.length}`),
      d.skills.length ? h("div", { class: "chips" }, d.skills.map((id) => {
        const s = bSkill(id);
        const isNew = bd.newSkills.some((x) => x.id === id);
        return h("span", { class: "chip" + (isNew ? " new" : ""), title: s?.instructions ?? "" }, h("span", { class: "skill-icon" }, "✦"), s?.name ?? id,
          isNew ? h("span", { class: "newtag" }, "新") : null,
          h("span", { class: "x", onclick: () => { toggleIn(d.skills, id, false); renderBDraft(); } }, "×"));
      })) : h("div", { class: "muted", style: "font-size:13px" }, "还没有技能")),
    h("div", { class: "card" + fl("tools") }, h("div", { class: "ttl" }, "工具与协作"),
      h("div", { style: "font-size:13px" }, [d.serverTools.includes("web_search") ? "联网搜索" : null, d.serverTools.includes("web_fetch") ? "网页抓取" : null, deleg].filter(Boolean).join(" · "))),
    h("details", { class: "card" + fl("system"), open: bd.changed.has("system") || null }, h("summary", { class: "ttl", style: "margin:0" }, "系统提示词"),
      h("pre", { style: "margin-top:8px" }, d.system || "（空）")),
    h("div", { class: "b-foot" }, h("span", { class: "hint" }, bd.mode === "edit" ? "应用后立即生效" : "创建后可在表单里继续细改"),
      h("button", { class: "primary", onclick: commit }, bd.mode === "edit" ? "应用修改" : "创建智能体")),
  );
  bd.changed.clear();
}

async function bSend(text) {
  text = (text ?? "").trim();
  if (!text || bd.busy) return;
  bd.msgs.push({ role: "me", text });
  bd.busy = true;
  bd.input = "";
  const input = $("#bInput");
  if (input) input.value = "";
  renderBMsgs();
  let reply;
  try {
    const r = await rpc("assistant.builder", { mode: bd.mode, draft: bd.draft, history: bd.msgs.slice(0, -1).map((m) => ({ role: m.role, text: m.text })), text });
    if (r?.fallback) reply = mockBuilderReply(text);
    else {
      reply = r.reply;
      Object.assign(bd.draft, r.draft);
      for (const sk of r.newSkills ?? []) if (!bd.newSkills.some((x) => x.id === sk.id)) bd.newSkills.push(sk);
      for (const k of r.changed ?? []) bd.changed.add(k);
      bd.turn++;
    }
  } catch (e) { reply = `出错了：${e.message}`; }
  if (!bd.open) return;
  bd.msgs.push({ role: "ai", text: reply });
  bd.busy = false;
  renderBMsgs();
  renderBDraft();
}
