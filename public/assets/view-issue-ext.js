// ======================= 工作项详情扩展：验收视图 + 回滚 + 花费 =======================
function acceptancePanel(d) {
  const q = assessRequirement(d);
  const runs = qa.runsFor(d.key);
  const last = runs.find((r) => r.status === "passed") ?? runs[0];
  const env = qa.get().envs[d.projectId];
  const preview = d.pr && env?.preview ? env.preview.replace("{pr}", d.pr.number) : env?.baseUrl;
  const deliver = d.activity.filter((c) => c.kind === "agent").at(-1);
  const shots = last?.simulated ? last.cases.filter((c) => c.kind === "browser").flatMap((c, n) => c.steps.filter((s) => s.assert && s.status).map((s) => ({ src: shotSvg(last, c, s, n), title: c.title }))).slice(0, 4) : [];
  const crit = q.criteria.map((c, k) => {
    const hit = runs.flatMap((r) => r.cases.filter((x) => x.criterion === k));
    return { c, state: hit.some((x) => x.status === "passed") ? "pass" : hit.some((x) => x.status === "failed") ? "fail" : "none" };
  });
  const fact = (k, v, cls = "") => h("div", { class: "ac-fact" }, h("div", { class: "k" }, k), h("div", { class: "v " + cls }, v));
  return h("div", { class: "accept" },
    h("div", { class: "ac-title" }, "验收材料", h("span", { class: "muted" }, "AI 已完成测试与审核，以下供你做最终判断")),
    h("div", { class: "ac-facts" },
      fact("测试", last ? `${last.cases.filter((c) => c.status === "passed").length}/${last.cases.length} 通过` : "未运行", last?.status === "passed" ? "ok-text" : "err-text"),
      fact("AI 审核", d.pr?.guard ? "已拦截" : "通过", d.pr?.guard ? "err-text" : "ok-text"),
      fact("代码", d.pr ? `${prName(d.pr)} ${{ merged: "已合并", open: "待合并", reverted: "已回滚" }[d.pr.state] ?? ""}` : "无代码改动"),
      fact("返工", `${d.cycle} 轮`), fact("花费", usd(d.cost))),
    d.pr?.guard ? h("div", { class: "callout warn" }, `🛡 安全护栏：${d.pr.guard}。未自动合并，确认无误后点上方按钮合并。`) : null,
    preview ? h("div", { class: "row" }, h("span", { class: "muted", style: "font-size:12.5px" }, "预览"), h("a", { class: "link", href: preview, target: "_blank", rel: "noopener" }, preview)) : null,
    // 拆单写了检查方式的单，逐条结果在下面的「验收标准」里，这里不再按测试覆盖重复列一遍
    d.checks?.length ? null : h("div", { class: "ac-sub" }, "验收标准"),
    d.checks?.length ? null : h("div", {}, crit.map((x) => h("div", { class: "ac-crit" }, h("span", { class: x.state === "pass" ? "ok-text" : x.state === "fail" ? "err-text" : "muted" }, { pass: "✓", fail: "✕", none: "○" }[x.state]), h("span", {}, x.c),
      x.state === "none" ? h("span", { class: "muted", style: "font-size:12px;margin-left:auto" }, "未被测试覆盖，请人工确认") : null))),
    shots.length ? [h("div", { class: "ac-sub" }, "关键截图"), h("div", { class: "ac-shots" }, shots.map((s) => h("img", { src: s.src, title: s.title, onclick: () => zoomShot(s.src) })))] : null,
    deliver ? [h("div", { class: "ac-sub" }, "交付摘要"), h("div", { class: "text ac-deliver" }, deliver.body.split("\n").slice(0, 8).join("\n"))] : null,
    last ? h("div", {}, h("a", { class: "link", style: "font-size:12.5px", onclick: () => openRun(last.id) }, "查看完整测试报告 →")) : null);
}
const _renderDrawer = renderDrawer;
renderDrawer = async function () {
  await _renderDrawer();
  if (!ui.openKey) return;
  let d;
  try { d = await issuesApi.detail(ui.openKey); } catch { return; }
  const dr = $("#drawer");
  if (d.status === "in_review" && !dr.querySelector(".accept")) dr.querySelector(".actionbar")?.after(acceptancePanel(d));
  // 花费
  const props = dr.querySelector(".props");
  if (props && !props.querySelector(".cost-row")) props.append(h("label", { class: "cost-row" }, "花费"), h("div", { class: "row" }, h("span", {}, usd(d.cost)), h("span", { class: "muted", style: "font-size:12.5px" }, `${d.runs} 次运行 · ${d.cycle} 轮`)));
  // 回滚
  const call = [...dr.querySelectorAll(".callout")].find((c) => c.textContent.includes("PR #"));
  if (call && d.pr?.state === "merged" && !call.querySelector(".rb")) call.append(h("button", { class: "danger rb", onclick: () => { if (confirm(`回滚 PR #${d.pr.number}？会创建并合并 revert PR，工作项回到「待规划」。`)) issuesApi.rollback(d.key).then(() => toast(`已回滚 PR #${d.pr.number}`, "ok")).catch(fail); } }, "回滚"));
};
