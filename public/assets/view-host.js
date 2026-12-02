// 服务器状态：只在本页轮询轻量监控接口；更新读数不打断正在编辑的阈值。
// 走势按指标存在模块里：离开再回来曲线还在（同一台主机、5 分钟以内的读数）。
let hostTimer, hostGeneration = 0;
const hostHist = { host: "", mem: [], cpu: [], load: [] };
const HOST_WINDOW = 5 * 60_000;
function stopHostHealth() { clearTimeout(hostTimer); hostGeneration++; }

/** 读数的档位：正常 / 偏高 / 危险，决定颜色 */
const hostLevel = (v, warn, danger) => (v == null ? "" : v >= danger ? "danger" : v >= warn ? "warn" : "ok");

/** 迷你走势：固定纵轴 0–max，横轴按采样时间定位；断档超过 12 秒不连线；可选一条阈值虚线 */
function hostSpark(samples, { max = 100, limit = null, label = "" } = {}) {
  const svg = (tag, attrs) => { const el = document.createElementNS("http://www.w3.org/2000/svg", tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v)); return el; };
  const W = 300, H = 56;
  const plot = svg("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", class: "host-spark", role: "img", "aria-label": label });
  if (!samples.length) return plot;
  const end = samples.at(-1).t, x = (t) => W * (1 - (end - t) / HOST_WINDOW), y = (v) => 3 + (H - 6) * (1 - Math.min(v, max) / max);
  if (limit != null) plot.append(svg("line", { x1: 0, x2: W, y1: y(limit), y2: y(limit), class: "host-limit" }));
  const line = samples.map((p, i) => `${!i || p.t - samples[i - 1].t > 12000 ? "M" : "L"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  // 面积只画最后一段连续读数，避免断档处的面积跨过空白
  let s0 = samples.length - 1;
  while (s0 > 0 && samples[s0].t - samples[s0 - 1].t <= 12000) s0--;
  const seg = samples.slice(s0);
  if (seg.length > 1) plot.append(svg("path", { d: `M${x(seg[0].t)},${H} ${seg.map((p) => `L${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ")} L${x(end)},${H} Z`, class: "host-area" }));
  plot.append(svg("path", { d: line, class: "host-trace" }), svg("circle", { cx: x(end), cy: y(samples.at(-1).v), r: 2.5, class: "host-tip" }));
  return plot;
}

/** 一张指标卡：标题、读数、说明、进度条、走势 */
function hostTile({ title, value, unit = "", sub, pct, level, spark, hint }) {
  return h("section", { class: `host-tile ${level || ""}`, title: hint || "" },
    h("div", { class: "host-tile-head" }, h("span", {}, title), level === "danger" ? h("span", { class: "host-flag" }, "偏高") : null),
    h("div", { class: "host-value" }, value, unit ? h("span", {}, unit) : null),
    pct != null ? h("div", { class: "host-bar" }, h("i", { style: `width:${Math.max(0, Math.min(100, pct)).toFixed(1)}%` })) : null,
    h("div", { class: "host-sub" }, sub),
    spark || null);
}

/** 运行了多久 */
const hostAge = (iso) => { const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000)); return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`; };
const HOST_WHAT = { "开发": "run", "开发（续跑）": "run", "开发（返工）": "warn", "合并前评审": "review", "页面验收": "review", "负责人代为决定": "lead", "负责人验收": "lead", "负责人沉淀经验": "lead", "负责人巡检": "lead", "扫描待规划": "lead", "拆单": "lead" };

/** 并发通道：每条一块，标题行是占用格子 + 「跑了几个 / 上限」，下面逐个列出每个槽位在做什么 */
function hostLanes(s) {
  const lanes = s.lanes ?? [];
  const totalLimit = lanes.reduce((n, l) => n + (l.limit ?? 0), 0);
  const totalRunning = lanes.filter((l) => l.limit != null).reduce((n, l) => n + l.running, 0);
  const slot = (r, i, l) => h("div", { class: `host-slot${i >= (l.limit ?? Infinity) ? " queued" : ""}` },
    h("span", { class: "host-slot-n" }, i < (l.limit ?? Infinity) ? `#${i + 1}` : "排队"),
    h("span", { class: `host-what ${HOST_WHAT[r.what] ?? ""}` }, r.what),
    h("span", { class: "host-slot-agent" }, r.agent),
    h("span", { class: "host-slot-issue" }, r.issue ? h("a", { href: `#issue=${r.issue}` }, r.issue) : null, r.title ? h("span", { title: r.title }, ` ${r.title}`) : r.issue ? null : h("span", { class: "muted" }, "—")),
    h("span", { class: "host-slot-model" }, l.models > 1 && r.model ? r.model.split("/").at(-1) : ""),
    h("span", { class: "host-slot-age" }, hostAge(r.since)));
  const block = (l) => {
    const full = l.limit != null && l.running >= l.limit;
    l.models = new Set(l.runs.map((r) => r.model)).size;
    const cells = l.limit != null ? Array.from({ length: Math.min(l.limit, 24) }, (_, i) => h("i", { class: i < l.running ? "on" : "" })) : null;
    return h("div", { class: `host-lane-box${full ? " full" : ""}${l.running ? "" : " idle"}` },
      h("div", { class: "host-lane" },
        h("div", { class: "host-lane-name", title: l.key }, l.label),
        cells ? h("div", { class: "host-cells", "aria-label": `${l.running} / ${l.limit}` }, cells) : h("div", { class: "host-cells muted" }, "不限并发"),
        h("div", { class: "host-lane-n" }, l.limit != null ? `${l.running} / ${l.limit}` : `${l.running}`, l.waiting ? h("small", { class: "host-lane-q" }, `排队 ${l.waiting}`) : null),
        h("div", { class: "host-lane-who" }, full ? h("span", { class: "host-full" }, "已满：新运行排队，或溢出到兜底模型") : l.limit != null ? h("span", { class: "muted", style: "font-size:12px" }, `空 ${l.limit - l.running} 个`) : null)),
      l.runs.length ? h("div", { class: "host-slots" }, l.runs.map((r, i) => slot(r, i, l))) : null);
  };
  const queued = s.queued ?? [], pending = s.pending ?? [];
  return h("section", { class: "host-card" },
    h("div", { class: "host-card-head" },
      h("h3", {}, "智能体槽位"),
      h("span", { class: "muted" }, `模型位置 ${totalRunning} / ${totalLimit} · 有运行的工作项 ${s.activeIssues ?? 0} / ${s.issueLimit ?? "∞"}${s.memoryWaiting ? ` · 等内存 ${s.memoryWaiting}` : ""}`),
      h("a", { class: "link", href: "#view=settings&tab=run" }, "调整并发")),
    lanes.length ? h("div", { class: "host-lanes" }, lanes.map(block)) : h("p", { class: "muted" }, "还没有配置可用的运行底座"),
    queued.length || pending.length ? h("div", { class: "host-queue" },
      h("div", { class: "host-queue-t" }, `排队中 ${queued.length + pending.length}`),
      ...pending.map((q) => h("div", { class: "host-slot queued" }, h("span", { class: "host-slot-n" }, "等槽位"), h("span", { class: `host-what ${HOST_WHAT[q.what] ?? ""}` }, q.what), h("span", { class: "host-slot-agent" }, q.agent), h("span", { class: "host-slot-issue" }, q.issue ? h("a", { href: `#issue=${q.issue}` }, q.issue) : null))),
      ...queued.map((q) => h("div", { class: "host-slot queued" }, h("span", { class: "host-slot-n" }, q.why), h("span", { class: "host-what" }, "待开工"), h("span", { class: "host-slot-agent" }, ""), h("span", { class: "host-slot-issue" }, h("a", { href: `#issue=${q.issue}` }, q.issue), h("span", { title: q.title }, ` ${q.title}`)))))
      : null);
}

/** 智能体拉起的大进程：哪张单、哪个智能体、占多少内存 */
function hostProcs(s) {
  const list = s.procs ?? [];
  return h("section", { class: "host-card" },
    h("div", { class: "host-card-head" }, h("h3", {}, "占内存的智能体进程"), h("span", { class: "muted" }, "≥ 300 MB，按内存从高到低")),
    list.length ? h("table", { class: "host-procs" },
      h("thead", {}, h("tr", {}, h("th", {}, "工作项"), h("th", {}, "智能体"), h("th", { class: "num" }, "内存"), h("th", {}, "命令"))),
      h("tbody", {}, list.map((p) => h("tr", { class: p.rssMb >= 4096 ? "danger" : p.rssMb >= 2048 ? "warn" : "" },
        h("td", {}, p.issue ? h("a", { href: `#issue=${p.issue}` }, p.issue) : h("span", { class: "muted" }, "—")),
        h("td", {}, p.agent ?? "—"),
        h("td", { class: "num" }, p.rssMb >= 1024 ? `${(p.rssMb / 1024).toFixed(1)} GiB` : `${p.rssMb} MB`),
        h("td", { class: "host-cmd", title: p.cmd }, p.cmd)))))
      : h("p", { class: "muted host-empty" }, "没有超过 300 MB 的智能体进程"));
}

/** 启动保护：一行说清规则，改了才能保存 */
function hostPolicy(s, onSaved) {
  const num = (name, min, max, value, w) => h("input", { type: "number", required: true, step: 1, min, max, value, "aria-label": name, style: `width:${w}` });
  const pc = num("内存使用率阈值", 1, 100, s.policy.maxUsedPercent, "64px"), reserve = num("最低可用内存", 0, null, s.policy.minAvailableMb, "88px");
  const btn = h("button", { type: "submit", class: "primary", disabled: true }, "保存");
  const dirty = () => { btn.disabled = pc.valueAsNumber === s.policy.maxUsedPercent && reserve.valueAsNumber === s.policy.minAvailableMb; };
  pc.addEventListener("input", dirty); reserve.addEventListener("input", dirty);
  return h("section", { class: "host-card" },
    h("div", { class: "host-card-head" }, h("h3", {}, "启动保护")),
    h("form", { class: "host-policy", onsubmit: async (e) => {
      e.preventDefault(); btn.disabled = true;
      try { await rpc("settings.patch", { memoryPolicy: { maxUsedPercent: pc.valueAsNumber, minAvailableMb: reserve.valueAsNumber } }); s.policy = { maxUsedPercent: pc.valueAsNumber, minAvailableMb: reserve.valueAsNumber }; toast("启动保护已保存", "ok"); onSaved?.(); }
      catch (err) { fail(err); dirty(); }
    } }, h("span", {}, "内存使用率达到"), pc, h("span", {}, "% 或可用内存低于"), reserve, h("span", {}, "MiB 时，暂停启动新的智能体"), btn),
    h("p", { class: "muted", style: "margin:6px 0 0;font-size:12px" }, "只拦新启动，正在运行的不会被结束；内存回来后排队的自动开始。"));
}

function openHostHealth() {
  stopHostHealth();
  const generation = hostGeneration, page = $("#hostPage");
  const head = h("div", { class: "host-head" }, h("h2", {}, "服务器状态"));
  const body = h("div", { class: "host-body" }, h("p", { class: "muted" }, "正在连接执行节点…"));
  const policyBox = h("div"), foot = h("p", { class: "muted host-foot" });
  fill(page, head, body, policyBox, foot);
  let policyDrawn = false;
  const gib = (mb) => `${(mb / 1024).toFixed(1)} GiB`;
  const push = (arr, t, v) => { if (v == null) return; const i = arr.findIndex((p) => p.t >= t - HOST_WINDOW); arr.splice(0, i < 0 ? arr.length : i); if (arr.at(-1)?.t !== t) arr.push({ t, v }); };
  const refresh = async () => {
    try {
      if (document.hidden) return; // 标签页在后台时不采样
      const s = await rpc("system.hostHealth");
      if (generation !== hostGeneration) return;
      const m = s.memory, r = s.resources, t = Date.parse(s.at);
      if (hostHist.host !== s.host) Object.assign(hostHist, { host: s.host, mem: [], cpu: [], load: [] });
      push(hostHist.mem, t, m.usedPercent); push(hostHist.cpu, t, r?.cpuUsed ?? null); push(hostHist.load, t, s.load[0]);
      const loadPct = (100 * s.load[0]) / s.cores;
      // 系统盘和数据盘是同一块时只显示一张
      const vols = (r?.volumes ?? []).filter((v, i, all) => all.findIndex((x) => x.total === v.total && x.available === v.available) === i);
      const blocked = !!m.reason;
      fill(head, h("div", {}, h("h2", {}, "服务器状态"),
        h("div", { class: "muted host-meta" }, `${s.host} · ${s.platform} · ${s.cores} 核${r?.cpuModel ? ` · ${r.cpuModel}` : ""} · 已开机 ${(s.uptime / 86400).toFixed(1)} 天 · Hub 进程 ${gib(s.rssMb)}`)),
        h("div", { class: `host-status ${blocked ? "blocked" : "ok"}`, title: blocked ? m.reason : `内存使用率低于 ${s.policy.maxUsedPercent}%、可用高于 ${s.policy.minAvailableMb} MiB` },
          h("i"), h("div", {}, h("b", {}, blocked ? "暂停启动新智能体" : "可以启动新智能体"), h("small", {}, blocked ? m.reason : `${s.counts?.running ?? 0} 个运行中`))));
      fill(body,
        h("div", { class: "host-tiles" },
          hostTile({ title: `内存 · ${s.scope}`, value: m.usedPercent.toFixed(1), unit: "%", pct: m.usedPercent, level: hostLevel(m.usedPercent, s.policy.maxUsedPercent - 10, s.policy.maxUsedPercent),
            sub: `可用 ${gib(m.availableMb)} / ${gib(m.totalMb)}`, spark: hostSpark(hostHist.mem, { limit: s.policy.maxUsedPercent, label: "最近五分钟内存使用率" }), hint: `虚线：启动保护阈值 ${s.policy.maxUsedPercent}%` }),
          hostTile({ title: "CPU · 整机", value: r?.cpuUsed == null ? "…" : r.cpuUsed.toFixed(1), unit: r?.cpuUsed == null ? "" : "%", pct: r?.cpuUsed, level: hostLevel(r?.cpuUsed, 75, 92),
            sub: r?.cpuUsed == null ? "第二次采样后显示" : `空闲 ${r.cpuIdle.toFixed(1)}%`, spark: hostSpark(hostHist.cpu, { label: "最近五分钟 CPU 使用率" }) }),
          hostTile({ title: "负载 · 1 分钟", value: s.load[0].toFixed(2), pct: loadPct, level: hostLevel(loadPct, 85, 120),
            sub: `5 / 15 分钟 ${s.load[1].toFixed(2)} / ${s.load[2].toFixed(2)} · ${s.cores} 核`, spark: hostSpark(hostHist.load, { max: Math.max(s.cores * 1.5, ...hostHist.load.map((p) => p.v)), limit: s.cores, label: "最近五分钟负载" }), hint: `虚线：核数 ${s.cores}，负载持续高于它说明在排队` }),
          ...vols.map((v) => hostTile({ title: vols.length === 1 ? "磁盘" : v.label, value: v.percent == null ? "—" : v.percent.toFixed(1), unit: v.percent == null ? "" : "%", pct: v.percent, level: hostLevel(v.percent, 80, 92),
            sub: v.available == null ? "不可用" : `可用 ${(v.available / 2 ** 30).toFixed(0)} GiB / ${(v.total / 2 ** 30).toFixed(0)} GiB`, hint: v.path,
            spark: r?.ioSupported ? h("div", { class: "host-io" }, `Hub 读 ${hostRate(r.readBps)} · 写 ${hostRate(r.writeBps)}`) : null }))),
        hostLanes(s),
        hostProcs(s));
      fill(foot, `每 5 秒采样一次，走势保留最近 5 分钟。更新于 ${new Date(t).toLocaleTimeString()}`);
      if (!policyDrawn) { policyDrawn = true; fill(policyBox, hostPolicy(s)); }
    } catch (e) {
      if (generation !== hostGeneration) return;
      if (/未知方法\s+system\.hostHealth/.test(e.message)) {
        policyDrawn = false; fill(policyBox);
        fill(body, h("div", { class: "callout warn" }, "当前 Hub 服务仍是旧版本，无法提供服务器读数。请在合适时段重启 Hub；只刷新网页不会升级服务。",
          h("a", { class: "link", href: "#view=settings&tab=run" }, "打开重启设置")));
      } else fill(body, h("p", { class: "err-text" }, `读取服务器状态失败：${e.message}`));
    } finally { if (generation === hostGeneration) hostTimer = setTimeout(refresh, 5000); }
  };
  refresh();
}
const hostRate = (v) => (v == null ? "—" : v >= 2 ** 20 ? `${(v / 2 ** 20).toFixed(1)} MiB/s` : `${(v / 1024).toFixed(0)} KiB/s`);
document.addEventListener("visibilitychange", () => { if (!document.hidden && $("#view-host")?.classList.contains("active")) openHostHealth(); });
