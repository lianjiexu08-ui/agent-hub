// ======================= 项目设置：项目负责人 =======================
function leadSection(p) {
  const L = p.lead;
  const set = (patch) => issuesApi.setLead(p.id, patch).then(() => { renderProjectPage(); });
  const modes = [["off", "关闭", "不主动处理，只在你分配工作项时执行"], ["on_demand", "按需", "处理流转、审核、bug 修复和测试分发，不主动提新工作"], ["autopilot", "持续迭代", "在按需基础上，主动巡检项目、提出改进并推进"]];
  const lim = h("input", { type: "number", min: 1, max: 500, style: "max-width:120px", onchange: (e) => set({ dailyRuns: Number(e.target.value) || 20 }) });
  lim.value = L.dailyRuns;
  const log = issuesApi.leadActivity(p.id);
  return section("项目负责人", "以项目为单位负责迭代：issue 状态流转与审核、bug 修复、测试分发，以及（持续迭代模式下）主动推进项目。",
    field("由谁担任", select(agentNames().map((n) => [n, n]), L.agent, (v) => set({ agent: v }), { style: "max-width:320px" }), "建议使用 project-lead，可在「智能体与工具」里调整它的提示词与技能"),
    field("工作模式", h("div", { class: "radio-row" }, modes.map(([v, t, d]) => h("div", { class: "radio-card" + (L.mode === v ? " sel" : ""), onclick: () => set({ mode: v }) }, h("b", {}, t), h("span", {}, d))))),
    L.mode !== "off" ? [
      field("职责", h("div", { class: "checks" },
        checkboxP(L.duties.flow, (on) => set({ duties: { flow: on } }), "状态流转", "跟进卡住的工作项，推动进入下一阶段"),
        checkboxP(L.duties.review, (on) => set({ duties: { review: on } }), "审核交付", "智能体交付后先由负责人审核，再交给你验收"),
        checkboxP(L.duties.bugs, (on) => set({ duties: { bugs: on } }), "bug 修复", "带 bug 标签且未指派的工作项，自动指派给 developer 修复"),
        checkboxP(L.duties.testing, (on) => set({ duties: { testing: on } }), "测试分发", "有代码改动时分发给 tester 验证，结果写到 PR 上"))),
      field("合并方式", h("span", { class: "muted", style: "font-size:13px" }, `${L.mergePolicy === "manual" ? "手动：验收通过后由你确认合并" : "自动：测试与评审通过后直接合并"}（在上面「交付策略」里修改）`)),
      field("每日运行上限", h("div", { class: "row" }, lim, h("span", { class: "muted", style: "font-size:12.5px" }, `今天已用 ${L.runsToday} 次`)), "负责人发起的运行（修 bug、改进项）超过上限后暂停，次日恢复"),
    ] : null,
    field("最近动作", log.length ? h("div", {}, log.slice(0, 8).map((l) => h("div", { class: "log-row" }, h("span", { class: "time", style: "margin-left:0;min-width:80px" }, ago(l.at)), h("span", {}, l.text))))
      : h("span", { class: "muted", style: "font-size:13px" }, "暂无")));
}
