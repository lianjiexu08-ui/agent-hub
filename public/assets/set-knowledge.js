// ======================= 项目页扩展：项目知识 =======================
const kg = { kind: "约定", text: "" };
const _renderProjectPage = renderProjectPage;
renderProjectPage = function () {
  _renderProjectPage();
  const p = curProject();
  const bar = $("#pgSave");
  if (!p || !bar) return;
  const items = knowledge.list(p.id);
  const ta = h("textarea", { placeholder: "一条约定、架构说明或教训…", style: "min-height:60px", oninput: (e) => (kg.text = e.target.value) }, kg.text);
  const sec = section("项目知识", "这个项目的长期上下文。智能体每次执行都会带上已启用的条目。评审不通过、资深评审要求修改、CI 失败、与主干冲突时，负责人会把经过归纳成一条可推广的「教训」（同类问题合并计数、记下来源），只和某张单有关的不记。",
    h("div", { class: "panel-box" }, items.length ? items.map((k) => {
      const on = h("input", { type: "checkbox", onchange: (e) => knowledge.toggle(p.id, k.id, e.target.checked) });
      on.checked = k.on;
      return h("div", { class: "kn-row" }, on, h("span", { class: "tag kn-" + k.kind }, k.kind),
        h("div", { style: "flex:1;min-width:0" }, h("div", {}, k.text), h("div", { class: "muted", style: "font-size:11.5px;margin-top:2px" }, `${k.source} · ${ago(k.updatedAt ?? k.at)}${k.hits > 1 ? ` · 被 ${k.hits} 次经历印证` : ""}${k.evidence?.length ? ` · 来自 ${k.evidence.slice(-6).join("、")}` : ""}`)),
        h("a", { class: "link", style: "font-size:12.5px;color:var(--muted)", onclick: () => { knowledge.remove(p.id, k.id); renderProjectPage(); } }, "删除"));
    }) : h("div", { class: "empty", style: "padding:20px" }, "还没有项目知识")),
    h("div", { class: "row", style: "align-items:flex-start;flex-wrap:nowrap" }, select([["约定", "约定"], ["架构", "架构"], ["教训", "教训"]], kg.kind, (v) => (kg.kind = v), { style: "width:auto" }), ta,
      h("button", { onclick: () => { if (!kg.text.trim()) return ta.focus(); knowledge.add(p.id, kg.kind, kg.text.trim()); kg.text = ""; renderProjectPage(); toast("已添加到项目知识", "ok"); } }, "添加")));
  bar.before(sec);
};
