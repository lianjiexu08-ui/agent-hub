// ======================= 工作项详情：验收标准逐条结果 + 范围对照 =======================
const CHECK_STATE = { pass: ["✓", "ok-text", "通过"], fail: ["✕", "err-text", "没通过"], pending: ["◌", "muted", "待验"] };
const CHECK_BY = { cmd: "Hub 跑命令", test: "Hub 核对测试", review: "独立评审", page: "页面验收" };

/** 拆单写了检查方式的单：每条标准的检查方式、结果、依据（依据点开看全文） */
function checksPanel(d) {
  const checks = d.checks ?? [];
  if (!checks.length) return null;
  const res = d.checkResults ?? [];
  const n = (st) => res.filter((r) => r?.status === st).length;
  return h("div", { class: "dr-checks" },
    h("div", { class: "section-title" }, "验收标准", h("span", { class: "muted", style: "font-weight:400" },
      res.length ? ` ${n("pass")}/${checks.length} 通过${n("fail") ? ` · ${n("fail")} 条没通过` : ""}${n("pending") ? ` · ${n("pending")} 条待验` : ""}` : " 还没检查")),
    checks.map((c, k) => {
      const r = res[k];
      const [icon, cls, label] = CHECK_STATE[r?.status ?? "pending"];
      const first = r?.note?.split("\n")[0] ?? "";
      const more = r?.note && r.note.includes("\n");
      return h("div", { class: "dr-check" + (r?.status === "fail" ? " fail" : "") },
        h("span", { class: "ci " + cls, title: label }, icon),
        h("div", { class: "cb" },
          h("div", {}, c.text),
          h("div", { class: "muted cm" }, h("span", { class: "tag" }, CHECK_TEXT[c.check] ?? c.check), c.how ? h("span", { class: "how" }, c.how) : null),
          r ? h("div", { class: "cn " + (r.status === "fail" ? "err-text" : "muted") }, `${CHECK_BY[r.by] ?? ""}${r.at ? ` · ${ago(r.at)}` : ""}${first ? `：${first}` : ""}`) : null,
          more ? h("details", { class: "cnote" }, h("summary", {}, "看依据全文"), h("pre", {}, r.note)) : null));
    }));
}

/** 拆单时定的范围和实际改的文件对照：计划里的改了没有、改了计划外的哪些 */
function scopePanel(d) {
  const planned = [...(d.scope?.modify ?? []), ...(d.scope?.add ?? [])];
  const changed = d.changedFiles ?? [];
  if (!planned.length && !changed.length) return null;
  const inPlan = (f) => planned.some((p) => f === p || f.startsWith(`${p}/`));
  const touched = (p) => changed.some((f) => f === p || f.startsWith(`${p}/`));
  const outside = planned.length ? changed.filter((f) => !inPlan(f)) : [];
  const isNew = (p) => (d.scope?.add ?? []).includes(p);
  return h("div", { class: "dr-scope" },
    h("div", { class: "section-title" }, "范围", h("span", { class: "muted", style: "font-weight:400" },
      planned.length ? ` 计划 ${planned.length} 个${changed.length ? ` · 实际改了 ${changed.length} 个${outside.length ? `，其中 ${outside.length} 个在计划外` : ""}` : " · 还没有提交"}` : ` 实际改了 ${changed.length} 个`)),
    planned.map((p) => h("div", { class: "sc-row" }, h("code", {}, p), isNew(p) ? h("span", { class: "tag" }, "新增") : null,
      changed.length ? (touched(p) ? h("span", { class: "ok-text" }, "✓ 已改") : h("span", { class: "muted" }, "没改")) : null)),
    outside.map((f) => h("div", { class: "sc-row out" }, h("code", {}, f), h("span", { class: "tag warn", title: "不在拆单时定的范围里" }, "计划外"))),
    !planned.length ? changed.slice(0, 30).map((f) => h("div", { class: "sc-row" }, h("code", {}, f))) : null,
    d.scope?.keep?.length ? h("div", { class: "muted", style: "font-size:12px;margin-top:4px" }, `不动：${d.scope.keep.join("；")}`) : null);
}
