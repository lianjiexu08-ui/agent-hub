// ======================= 洞察：度量与复盘 / 成本 =======================
/** 每周复盘：返工归类 + 待批准的技能修改 */
function retroView(list) {
  const p = curProject();
  const run = async (e) => {
    const b = e.currentTarget; b.disabled = true; b.textContent = "复盘中…（负责人在归纳，可能要几分钟）";
    try { const r = await rpc("work.runRetro", p.id, 7); toast(r.status === "skipped" ? "最近 7 天没有返工" : r.status === "done" ? `复盘完成：${r.proposals.length} 条修改待批准` : `复盘失败：${r.error}`, r.status === "failed" ? "err" : "ok"); }
    catch (err) { fail(err); }
    renderInsights();
  };
  const decide = async (r, pp, ok, edited) => {
    try { await rpc("work.decideProposal", r.id, pp.id, ok, edited ?? ""); toast(ok ? `已更新技能 ${pp.skill}` : "已驳回", "ok"); renderInsights(); } catch (err) { fail(err); }
  };
  const proposal = (r, pp) => {
    const ta = h("textarea", { rows: 14, style: "width:100%;font-family:var(--mono, monospace);font-size:12px" });
    ta.value = pp.after;
    return h("div", { class: "panel-box", style: "padding:12px 14px;margin-top:8px" },
      h("div", { class: "row", style: "gap:8px;flex-wrap:wrap;align-items:baseline" },
        h("b", {}, pp.isNew ? `新建技能 ${pp.name || pp.skill}` : `修改技能 ${pp.skill}`), h("span", { class: "tag" }, pp.category),
        pp.status !== "pending" ? h("span", { class: "badge " + (pp.status === "approved" ? "s-completed" : "s-cancelled") }, pp.status === "approved" ? "已批准" : "已驳回") : null,
        h("span", { class: "muted", style: "font-size:12px;margin-left:auto" }, `${pp.after.length} 字`)),
      h("div", { style: "font-size:13px;margin:6px 0" }, pp.reason),
      pp.before && pp.status === "pending" ? h("details", {}, h("summary", { class: "muted", style: "cursor:pointer;font-size:12.5px" }, "改动前的全文"), h("pre", { style: "white-space:pre-wrap;font-size:12px;max-height:260px;overflow:auto" }, pp.before)) : null,
      pp.status === "pending" ? [h("div", { class: "muted", style: "font-size:12.5px;margin:6px 0 4px" }, "改后的全文（可以直接修改后再批准）："), ta,
        h("div", { class: "row", style: "justify-content:flex-end;gap:8px;margin-top:8px" },
          h("button", { onclick: () => decide(r, pp, false) }, "驳回"),
          h("button", { class: "primary", onclick: () => decide(r, pp, true, ta.value !== pp.after ? ta.value : undefined) }, "批准并更新技能"))]
        : null,
      pp.isNew && pp.status === "approved" ? h("div", { class: "muted", style: "font-size:12.5px" }, "新技能还没有挂到任何智能体上，去「智能体与工具」里挂载。") : null);
  };
  const card = (r) => h("div", { class: "center-block" },
    h("div", { class: "bh" }, `复盘 ${r.at.slice(0, 16).replace("T", " ")}`, h("span", { class: "muted" }, `${r.since.slice(0, 10)} 以来 ${r.events} 条返工`),
      h("span", { class: "badge " + ({ done: "s-completed", skipped: "s-cancelled", failed: "s-failed", running: "s-running" }[r.status]), style: "margin-left:auto" }, { done: "完成", skipped: "跳过", failed: "失败", running: "进行中" }[r.status])),
    h("div", { class: "panel-box", style: "padding:12px 14px" },
      r.summary ? h("div", { style: "font-size:13.5px" }, r.summary) : null,
      r.error ? h("div", { class: "err-text", style: "font-size:13px" }, r.error) : null,
      r.categories.length ? h("table", { class: "lc-table", style: "border:none;width:100%;margin-top:8px" },
        h("thead", {}, h("tr", {}, ["类别", "次数", "工作项", "角色 / 模型", "用技能解决", "说明"].map((x) => h("th", {}, x)))),
        h("tbody", {}, r.categories.map((c) => h("tr", {}, h("td", {}, c.name), h("td", {}, c.count), h("td", { class: "muted" }, c.keys.join("、")),
          h("td", { class: "muted" }, [...c.agents, ...c.models].join("、")), h("td", {}, c.skillFit ? "适合" : h("span", { class: "muted" }, "不适合")), h("td", { class: "muted", style: "max-width:320px" }, c.note))))) : null,
      r.followUp?.length ? h("div", { style: "font-size:12.5px;margin-top:8px" }, h("b", {}, "上次修改的效果："), r.followUp.map((f) => `「${f.category}」这次又出现 ${f.count} 次`).join("；")) : null,
      r.proposals.map((pp) => proposal(r, pp))));
  return [
    h("div", { class: "row", style: "margin-bottom:14px;gap:10px;align-items:center" },
      h("button", { class: "primary", disabled: p ? null : "", onclick: run }, "立即复盘最近 7 天"),
      h("span", { class: "muted", style: "font-size:12.5px" }, `每周一 9:00 自动复盘（自动化页可以调整）。没有返工的项目跳过，不调模型。只对出现 2 次以上、适合用技能解决的问题起草修改，批准后才生效。`)),
    list.length ? list.slice(0, 10).map(card) : h("div", { class: "panel-box" }, h("div", { class: "empty" }, "还没有复盘记录")),
  ];
}
const ins = { tab: "metrics" };
async function renderInsights() {
  if (holdWhileEditing("#insightsPage", renderInsights)) return;
  if (!viewActive("insights")) return;
  const all = await issuesApi.list();
  const tile = (cls, k, v, d) => h("div", { class: "tile " + cls }, h("div", { class: "k" }, k), h("div", { class: "v" }, v), d ? h("div", { class: "d" }, d) : null);
  const bar = (ratio, color = "var(--accent)") => h("span", { class: "covbar", style: "width:110px" }, h("i", { style: `width:${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%;background:${color}` }));
  const pct = (a, b) => (b ? Math.round((a / b) * 100) + "%" : "—");
  const table = (heads, rows) => h("div", { class: "panel-box" }, h("table", { class: "lc-table", style: "border:none" }, h("thead", {}, h("tr", {}, heads.map((x) => h("th", {}, x)))), h("tbody", {}, rows.length ? rows : h("tr", {}, h("td", { colspan: heads.length, class: "muted" }, "暂无数据")))));
  const row = (cells, key) => h("tr", { style: key ? "" : "cursor:default", onclick: key ? () => { location.hash = "#issue=" + key; } : null }, cells.map((c) => h("td", {}, c)));

  const disk = ins.tab === "disk" ? await rpc("work.diskUsage") : null;
  const retros = ins.tab === "retro" ? await rpc("work.retros", curProject()?.id ?? "") : null;
  const goalStats = ins.tab === "metrics" ? await rpc("work.goals", "", { all: true }).catch(() => []) : null;
  let body;
  if (ins.tab === "metrics") {
    const fin = all.filter((i) => i.phases.length && ["in_review", "done"].includes(i.status));
    const clean = (i) => i.cycle === 1 && !i.phases.some((p) => p.result === "fail") && !i.seniorReviews && !i.ciFixes;
    const mins = (i) => { const a = i.phases[0]?.startedAt, b = i.phases.at(-1)?.endedAt; return a && b ? (new Date(b) - new Date(a)) / 60000 : 0; };
    const avg = (arr, f) => (arr.length ? arr.reduce((s, x) => s + f(x), 0) / arr.length : 0);
    const fails = all.flatMap((i) => i.phases.filter((p) => p.result === "fail").map((p) => ({ i, p })));
    const agents = [...new Set(fin.map((i) => i.assignee).filter(Boolean))].map((a) => { const its = fin.filter((i) => i.assignee === a); return { a, n: its.length, first: its.filter(clean).length, cyc: avg(its, (i) => i.cycle), cost: avg(its, (i) => i.cost) }; }).sort((x, y) => y.n - x.n);
    const models = [...new Set(fin.flatMap((i) => i.models ?? []))].map((m) => { const its = fin.filter((i) => (i.models ?? []).includes(m)); return { m, n: its.length, first: its.filter(clean).length, cyc: avg(its, (i) => i.cycle), cost: avg(its, (i) => i.cost), boosted: its.filter((i) => i.boost).length }; }).sort((x, y) => y.n - x.n);
    // 单会话流程与旧的多阶段流程对比：每张单成本、总耗时（开始执行到合并，没合并的算到检查通过）、一次通过率
    const isSingle = (i) => !i.phases.some((p) => p.phase === "understand" || p.phase === "plan" || p.phase === "review");
    const total = (i) => { const a = i.phases[0]?.startedAt, b = i.pr?.mergedAt ?? i.phases.at(-1)?.endedAt; return a && b ? (new Date(b) - new Date(a)) / 60000 : 0; };
    const flows = [["单会话", fin.filter(isSingle)], ["旧流程（多阶段）", fin.filter((i) => !isSingle(i))]].map(([label, its]) => ({ label, n: its.length, cost: avg(its, (i) => i.cost), mins: avg(its, total), first: its.filter(clean).length }));
    const hm = (m) => (m >= 90 ? `${(m / 60).toFixed(1)} 小时` : `${Math.round(m)} 分钟`);
    const buckets = [["低于 60", (s) => s < 60], ["60 – 79", (s) => s >= 60 && s < 80], ["80 以上", (s) => s >= 80]].map(([label, f]) => { const its = fin.filter((i) => f(assessRequirement(i).score)); return { label, n: its.length, first: its.filter(clean).length, cyc: avg(its, (i) => i.cycle) }; });
    body = [
      h("div", { class: "center-block" }, h("div", { class: "bh" }, "单会话 vs 旧流程", h("span", { class: "muted" }, "同一批项目里两种流程交付的单；总耗时从开始执行算到合并（没合并的算到检查通过）。一次通过 = 一轮完成、检查和评审都没打回")),
        table(["流程", "交付", "每张单成本", "平均总耗时", "一次通过率"], flows.map((f) => row([h("b", {}, f.label), f.n, f.n ? usd(f.cost) : "—", f.n ? hm(f.mins) : "—",
          f.n ? h("span", { class: "row", style: "gap:8px" }, bar(f.first / f.n, "var(--completed)"), pct(f.first, f.n)) : "—"])))),
      // 按目标：一次拆分计划从开始到全部合并花了多少、用了多久、撞车几次（docs/goal-breakdown-design.md 第 2 节的衡量）
      goalStats?.length ? h("div", { class: "center-block" }, h("div", { class: "bh" }, "按目标", h("span", { class: "muted" }, "总时长从第一张单开始执行算到最后一张合并（没做完的算到现在）；冲突是和主干冲突、要返工合并的次数")),
        table(["目标", "状态", "张数", "总花费", "总时长", "一次通过率", "冲突"], goalStats.filter((g) => g.status !== "canceled").map((g) => h("tr", { onclick: () => openGoal(g.id) },
          h("td", {}, h("span", { class: "ikey" }, issuesApi.project(g.projectId)?.key ?? ""), " ", g.title),
          h("td", {}, (GOAL_STATUS[g.status] ?? [g.status])[0]),
          h("td", {}, `${g.done}/${g.total}`),
          h("td", {}, usd(g.cost)),
          h("td", {}, g.minutes ? fmtMins(g.minutes) : "—"),
          h("td", {}, g.firstPass == null ? "—" : `${Math.round(g.firstPass * 100)}%`),
          h("td", { class: g.conflicts ? "err-text" : "" }, g.conflicts))))) : null,
      h("div", { class: "tiles" },
        tile("", "一次通过率", pct(fin.filter(clean).length, fin.length), `${fin.length} 个已交付的工作项中，${fin.filter(clean).length} 个没有任何返工`),
        tile("", "平均返工轮数", avg(fin, (i) => i.cycle).toFixed(1), "1.0 表示全部一轮完成"),
        tile("", "平均交付时长", `${Math.round(avg(fin, mins))} 分钟`, "从开始执行到检查通过（不含合并和等待）"),
        tile(fails.length ? "bad" : "", "未通过次数", fails.length, `检查 ${fails.filter((f) => f.p.phase === "test").length}${fails.some((f) => f.p.phase === "review") ? ` · 评审（旧流程） ${fails.filter((f) => f.p.phase === "review").length}` : ""}`)),
      h("div", { class: "center-grid" },
        h("div", { class: "center-block" }, h("div", { class: "bh" }, "需求质量与返工", h("span", { class: "muted" }, "需求越具体，返工越少")),
          table(["需求评分", "工作项", "一次通过率", "平均轮数"], buckets.map((b) => row([b.label, b.n, h("span", { class: "row", style: "gap:8px" }, bar(b.n ? b.first / b.n : 0, "var(--completed)"), pct(b.first, b.n)), b.n ? b.cyc.toFixed(1) : "—"])))),
        h("div", { class: "center-block" }, h("div", { class: "bh" }, "智能体表现"),
          table(["智能体", "交付", "一次通过率", "平均轮数", "平均花费"], agents.map((x) => row([h("span", { class: "who" }, avatar(x.a), x.a), x.n, h("span", { class: "row", style: "gap:8px" }, bar(x.first / x.n, "var(--completed)"), pct(x.first, x.n)), x.cyc.toFixed(1), usd(x.cost)]))))),
      h("div", { class: "center-block" }, h("div", { class: "bh" }, "进行中 / 待办的需求评分", h("span", { class: "muted" }, "评分低的需求，智能体会按最保守的理解去做并把假设写进评论，需要拍板的当场问负责人；写清楚验收标准能减少返工")),
        qualityView(all.filter((i) => ["in_progress", "in_review", "todo"].includes(i.status)).map((i) => [i, assessRequirement(i)]))),
      h("div", { class: "center-block" }, h("div", { class: "bh" }, "模型表现", h("span", { class: "muted" }, "按工作项实际用过的模型统计；一张单用过多个模型（兜底、升级）时每个都计入")),
        table(["模型", "交付", "一次通过率", "平均轮数", "平均花费", "升级过"], models.map((x) => row([x.m, x.n, h("span", { class: "row", style: "gap:8px" }, bar(x.first / x.n, "var(--completed)"), pct(x.first, x.n)), x.cyc.toFixed(1), usd(x.cost), x.boosted || "—"])))),
      h("div", { class: "center-block" }, h("div", { class: "bh" }, "复盘：未通过的原因", h("span", { class: "muted" }, "评审未通过的原因会自动沉淀到项目知识")),
        table(["工作项", "阶段", "原因", "轮次"], fails.slice(-12).reverse().map(({ i, p }) => row([h("span", {}, h("span", { class: "ikey" }, i.key), " ", i.title), phaseLabel(p.phase), h("span", { class: "err-text" }, p.note), `第 ${p.cycle} 轮`], i.key)))),
    ];
  } else if (ins.tab === "cost") {
    const costs = issuesApi.costs();
    const sum = (arr) => arr.reduce((s, c) => s + c.cost, 0);
    const total = sum(costs);
    const byProj = issuesApi.projects().map((p) => ({ p, v: sum(costs.filter((c) => c.projectId === p.id)), cap: budget.db.perProject[p.id] ?? 0, today: budget.spent(p.id) }));
    const byAgent = [...new Set(costs.map((c) => c.agent))].map((a) => ({ a, v: sum(costs.filter((c) => c.agent === a)), n: costs.filter((c) => c.agent === a).length })).sort((x, y) => y.v - x.v);
    const byModel = [...new Set(costs.map((c) => c.model ?? "未记录"))].map((m) => { const cs = costs.filter((c) => (c.model ?? "未记录") === m); return { m, v: sum(cs), n: cs.length, failed: cs.filter((c) => c.status === "failed").length }; }).sort((x, y) => y.v - x.v);
    const top = all.slice().sort((a, b) => b.cost - a.cost).slice(0, 8);
    const today = budget.spent();
    body = [
      h("div", { class: "tiles" },
        tile(budget.db.daily && today / budget.db.daily > 0.85 ? "bad" : "", "今日花费", usd(today), budget.db.daily ? `每日预算 ${usd(budget.db.daily)}，已用 ${pct(today, budget.db.daily)}` : "未设置每日预算"),
        tile("", "累计花费", usd(total), `${costs.length} 次运行`),
        tile("", "平均每个工作项", usd(all.length ? total / all.filter((i) => i.cost > 0).length : 0), `单项上限 ${usd(budget.db.perIssue)}`),
        tile("", "预算设置", h("a", { class: "link", style: "font-size:15px", onclick: () => { showView("settings"); sg.tab = "safety"; renderSettings(); } }, "去调整 →"), "超过预算会暂停新的运行并通知你")),
      h("div", { class: "center-grid" },
        h("div", { class: "center-block" }, h("div", { class: "bh" }, "按项目"),
          table(["项目", "累计", "今日 / 预算"], byProj.map((x) => row([x.p.name, usd(x.v), h("span", { class: "row", style: "gap:8px" }, bar(x.cap ? x.today / x.cap : 0, x.cap && x.today / x.cap > 0.85 ? "var(--failed)" : "var(--accent)"), `${usd(x.today)}${x.cap ? ` / ${usd(x.cap)}` : ""}`)])))),
        h("div", { class: "center-block" }, h("div", { class: "bh" }, "按智能体"),
          table(["智能体", "运行次数", "花费", "占比"], byAgent.map((x) => row([h("span", { class: "who" }, avatar(x.a), x.a), x.n, usd(x.v), h("span", { class: "row", style: "gap:8px" }, bar(total ? x.v / total : 0), pct(x.v, total))]))))),
      (() => {
        const ws = S.waitStats ?? [];
        const by = ["agent", "qa", "hub", "deps", "timer", "human"].map((to) => ({ to, m: ws.filter((x) => x.to === to).reduce((n, x) => n + x.minutes, 0) })).filter((x) => x.m > 0);
        const tot = by.reduce((n, x) => n + x.m, 0);
        const fmt = (m) => (m >= 120 ? `${(m / 60).toFixed(1)} 小时` : `${m} 分钟`);
        return h("div", { class: "center-block" }, h("div", { class: "bh" }, "时间花在哪", h("span", { class: "muted" }, "最近 7 天，所有工作项在各环节等待的时间合计（来自交接记录）")),
          table(["在等谁", "累计", "占比"], by.sort((a, b) => b.m - a.m).map((x) => row([WAIT_TO[x.to] || x.to, fmt(x.m), h("span", { class: "row", style: "gap:8px" }, bar(tot ? x.m / tot : 0, x.to === "human" ? "var(--failed)" : "var(--accent)"), pct(x.m, tot))]))));
      })(),
      h("div", { class: "center-block" }, h("div", { class: "bh" }, "按模型", h("span", { class: "muted" }, "每次运行实际用的模型（含兜底和升级后的）")),
        table(["模型", "运行次数", "失败", "花费", "平均每次", "占比"], byModel.map((x) => row([x.m, x.n, x.failed ? `${x.failed}（${pct(x.failed, x.n)}）` : "0", usd(x.v), usd(x.n ? x.v / x.n : 0), h("span", { class: "row", style: "gap:8px" }, bar(total ? x.v / total : 0), pct(x.v, total))])))),
      h("div", { class: "center-block" }, h("div", { class: "bh" }, "花费最高的工作项"),
        table(["工作项", "状态", "轮次", "运行", "花费"], top.filter((i) => i.cost > 0).map((i) => row([h("span", {}, h("span", { class: "ikey" }, i.key), " ", i.title), statusOf(i.status).label, i.cycle || "—", i.runs, usd(i.cost)], i.key)))),
    ];
  } else if (ins.tab === "retro") {
    body = retroView(retros ?? []);
  } else {
    const size = (n) => (!n ? "0" : n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GB` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
    const items = (disk?.projects ?? []).flatMap((p) => p.items.map((x) => ({ ...x, p })));
    const total = items.reduce((n, x) => n + x.bytes, 0);
    const reclaimable = items.filter((x) => x.reclaimable).reduce((n, x) => n + x.bytes, 0);
    const clean = async (e) => {
      e.target.disabled = true; e.target.textContent = "清理中…";
      try {
        const r = await rpc("work.cleanWorkspaces");
        toast(`回收 ${r.removed} 个工作目录，释放 ${size(r.freed)}`, "ok");
        renderInsights();
      } catch (err) { fail(err); e.target.disabled = false; e.target.textContent = "清理可回收项"; }
    };
    body = [
      h("div", { class: "tiles" },
        tile("", "工作目录占用", size(total), `${items.length} 个 worktree`),
        tile(reclaimable > 0 ? "bad" : "", "可回收", size(reclaimable), "工作项已完成 / 已取消 / 已删除的目录"),
        tile("", "已结束但未回收", items.filter((x) => x.reclaimable).length, "自动清扫每小时一次，也可以立即清理"),
        tile("", "上次清扫", disk?.lastSweep ? ago(disk.lastSweep.at) : "还没有", disk?.lastSweep ? `回收了 ${disk.lastSweep.removed} 个` : "启用后每小时自动清扫")),
      h("div", { class: "row", style: "margin-bottom:14px" },
        h("button", { class: "primary", disabled: reclaimable ? null : "", onclick: clean }, "清理可回收项"),
        h("span", { class: "muted", style: "font-size:12.5px" }, "只删除 Hub 自己建的 worktree 与本地分支，远端分支和 PR 不受影响")),
      ...(disk?.projects ?? []).map((p) => {
        const rowOf = (x) => h("tr", { style: "cursor:default" },
          h("td", {}, h("span", { class: "ikey" }, x.key)),
          h("td", {}, x.status ? statusOf(x.status).label : h("span", { class: "muted" }, "工作项已删除")),
          h("td", {}, size(x.bytes)),
          h("td", { class: "muted", style: "font-size:12px" }, x.mtime ? ago(x.mtime) : "—"),
          h("td", {}, x.reclaimable ? h("span", { class: "tag" }, "可回收") : h("span", { class: "muted", style: "font-size:12px" }, "使用中")));
        return h("div", { class: "center-block" },
          h("div", { class: "bh" }, p.name, h("span", { class: "muted" }, `${p.items.length} 个目录 · ${size(p.total)}${p.reclaimable ? ` · 可回收 ${size(p.reclaimable)}` : ""}`)),
          table(["工作项", "状态", "占用", "最后修改", ""], p.items.map(rowOf)));
      }),
    ];
  }
  fill($("#insightsPage"),
    h("div", { class: "center-head" }, h("h2", {}, "洞察"),
      h("div", { class: "seg" }, [["metrics", "度量"], ["retro", "复盘"], ["cost", "成本"], ["disk", "磁盘"]].map(([v, l]) => h("button", { class: ins.tab === v ? "on" : "", onclick: () => { ins.tab = v; renderInsights(); } }, l))),
      demoFlag()),
    body);
}
issuesApi.onChange(() => { if (viewActive("insights")) debounce("insights", renderInsights, 400); });
