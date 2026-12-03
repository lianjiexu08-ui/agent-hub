// 选择仅定位配额，不更改角色的模型指派。模型目录只枚举，不发推理请求。
const quotaPick = { target: "", provider: "", model: "" };
const quotaCatalog = new Map();
function capacityPicker(cfg, row) {
  const box = h("div", { class: "quota-picker" });
  const agents = S.agents.filter((a) => a.runtime && a.runtime !== "builtin");
  const targets = [...agents.map((a) => [a.name, `${a.name} · ${a.runtime}`]), ...Object.keys(cfg.runtimes).map((rt) => [`@${rt}`, `按底座查看 · ${rt}`])];
  if (!targets.length) return box;
  if (!targets.some(([k]) => k === quotaPick.target)) quotaPick.target = (agents.find((a) => a.runtime === "pi") ?? agents[0])?.name ?? targets[0][0];
  let generation = 0;
  const draw = async () => {
    const token = ++generation;
    const agent = agents.find((a) => a.name === quotaPick.target);
    const rt = agent?.runtime ?? quotaPick.target.slice(1), c = cfg.runtimes[rt];
    const choose = (label, opts, value, change) => h("label", {}, label, select(opts, value, change, { "aria-label": label }));
    const who = choose("智能体", targets, quotaPick.target, (v) => { Object.assign(quotaPick, { target: v, provider: "", model: "" }); draw(); });
    fill(box, who, "正在读取模型目录…");
    if (!c) return fill(box, who, "该底座尚未配置");
    if (!quotaCatalog.has(rt)) quotaCatalog.set(rt, api(`/runtimes/${encodeURIComponent(rt)}/models`).then((d) => d.models.map((m) => m.id)));
    let ids, error;
    try { ids = await quotaCatalog.get(rt); } catch (e) { quotaCatalog.delete(rt); ids = []; error = e.message; }
    if (token !== generation) return;
    const providerOf = (id) => id.includes("/") ? id.split("/")[0] : "";
    ids = [...new Set([...ids, ...Object.keys(c.modelLimits ?? {}), ...agents.filter((a) => a.runtime === rt).map((a) => a.cliModel), ...[cfg.smallTickets, cfg.escalation, ...agents.flatMap(a=>a.allowedModels ?? [])].filter((r) => r?.runtime === rt).map((r) => r.model)].filter(Boolean))];
    const ps = [...new Set([...ids.map(providerOf), ...Object.keys(c.providers ?? {})])].sort();
    const p = ps.includes(quotaPick.provider) && (quotaPick.provider || quotaPick.model) ? quotaPick.provider : ps.includes(providerOf(agent?.cliModel || "")) ? providerOf(agent?.cliModel || "") : ps[0];
    const ms = ids.filter((id) => providerOf(id) === p).sort();
    const m = ms.includes(quotaPick.model) ? quotaPick.model : ms.includes(agent?.cliModel) ? agent.cliModel : ms[0];
    const patch = (key, id) => (s, n) => {
      const current = s.runtimes[rt], limits = { ...current[key] };
      if (n === null) delete limits[id]; else limits[id] = n;
      return { runtimes: { [rt]: { ...current, [key]: limits } } };
    };
    fill(box, h("div", { class: "row", style: "gap:12px;flex-wrap:wrap" }, who,
      ps.length ? choose("供应商", ps.map((s) => [s, s || "底座默认供应商"]), p, (v) => { quotaPick.provider = v; quotaPick.model = ids.find((id) => providerOf(id) === v) || ""; draw(); }) : null,
      ms.length ? choose("模型", ms.map((id) => [id, p ? id.slice(p.length + 1) : id]), m, (v) => { quotaPick.provider = p; quotaPick.model = v; draw(); }) : null),
      h("p", { class: "muted" }, `${rt} 共享上限：${c.max}。选择不会改变智能体的默认模型。`),
      error ? h("span", { class: "muted" }, `目录读取失败，显示已配置项：${error} `, h("button", { onclick: draw }, "重试")) : null,
      p ? row(`${rt} / ${p}`, c.providers?.[p], "该供应商下所有模型共用；留空不单独限制", patch("providers", p), true, "共享") : null,
      m && S.concurrency?.supportsModelLimits ? row(m, c.modelLimits?.[m], "仅限制这个模型；使用它的所有智能体共享。留空继承上层上限", patch("modelLimits", m), true, "共享") : m ? "重启到新版 Hub 后可设置模型级限额。" : "该供应商尚无可选模型");
  };
  draw(); return box;
}
function capacityPanel() {
  const cfg = settings.get(), usage = S.concurrency ?? {};
  const row = (name, value, hint, patch, optional = false, placeholder = "", max = null) => {
    const input = h("input", { type: "number", min: 1, max, step: 1, required: !optional, placeholder, "aria-label": name + "上限" });
    input.value = value ?? "";
    const form = h("form", { class: "capacity-row", onsubmit: async (e) => {
      e.preventDefault();
      if (!form.reportValidity()) return;
      const n = input.value === "" ? null : input.valueAsNumber;
      if (!(optional && n === null) && (!Number.isSafeInteger(n) || n < 1)) return toast("上限必须是正整数", "err");
      const b = form.querySelector("button"); b.disabled = true;
      try {
        // runtimes 按底座覆盖：先取最新配置，保留同一底座下的启动模板和其他厂商。
        const latest = (await api("/api/state")).settings;
        await act("settings.patch", patch(latest, n));
        toast(`${name}：${n === null ? "已取消单独限额" : `上限已保存为 ${n}`}`, "ok");
        if (viewActive("settings") && sg.tab === "capacity") renderSettings();
      } catch (err) { fail(err); } finally { b.disabled = false; }
    } }, h("div", {}, h("b", {}, name), h("div", { class: "muted" }, hint)), input, h("button", { type: "submit", "aria-label": "保存" + name }, "保存"));
    return form;
  };
  const activity = (s) => `占用 ${s?.running ?? 0} · 排队 ${s?.waiting ?? 0}`;
  const group = (title, hint, rows) => h("section", { class: "center-block" }, h("div", { class: "bh" }, title), h("p", { class: "muted" }, hint), h("div", { class: "panel-box" }, rows));
  const runtimeRows = Object.entries(cfg.runtimes).map(([rt, c]) => {
    return row(rtDef(rt).short, c.max, activity(usage.cli?.[rt]), (s, n) => ({ runtimes: { [rt]: { ...s.runtimes[rt], max: n } } }));
  });
  return h("div", { id: "capacityPanel" },
    group("工作项与内置模型", "工作项数不是模型调用数。一张工作项在执行、检查和评审时可能使用不同底座。", [
      cfg.concurrency.total ? row("模型总并发", cfg.concurrency.total, `内置 API 和 CLI 共用 · ${activity(usage.total)}`, (_s, n) => ({ concurrency: { total: n } })) : null,
      usage.total?.stages ? row("每环节预留", cfg.concurrency.reservePerStage ?? 2, `开发、负责人/规划、测试、评审各预留；总并发至少为四倍。平台已准入（含等待下层配额）：${Object.entries({execute:'开发',coordinate:'协调',test:'测试',review:'评审'}).map(([s,n])=>`${n} ${usage.total.stages[s]?.running ?? 0}`).join(' · ')}`, (_s,n)=>({concurrency:{reservePerStage:n}})) : null,
      row("并行工作项", cfg.concurrency.issues, `有运行的工作项 ${S.issues.filter((i) => i.activeRuns > 0).length} 张`, (_s, n) => ({ concurrency: { issues: n } }), false, "", 50),
      row("内置 API", cfg.concurrency.model, activity(usage.model), (_s, n) => ({ concurrency: { model: n } }), false, "", 64)]),
    usage.total ? group("内置 API 模型配额", "各模型共享平台总并发；留空不再单独限制。", [...new Set([...(cfg.models ?? []).filter(m => m.enabled).map(m => m.id), ...Object.keys(cfg.concurrency.builtinModels ?? {}), ...S.agents.filter(a => a.runtime === 'builtin').map(a => a.model)].filter(Boolean))].map(id => row(id, cfg.concurrency.builtinModels?.[id], "内置 API", (s,n) => { const map={...s.concurrency.builtinModels}; if(n===null) delete map[id]; else map[id]=n; return {concurrency:{builtinModels:map}}; },true,"共享"))) : null,
    group("CLI 底座共享上限", "同一底座上的所有角色和模型共用这些槽位，不是每个角色各有一份。", runtimeRows),
    group("按智能体选择供应商和模型", "各层限额同时生效，不预留独占槽位，也不修改供应商账户配额。内置 API 使用上方的统一限额。", capacityPicker(cfg, row)));
}
