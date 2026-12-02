// ======================= 详情：代码变更 =======================
function prSection(d) {
  if (!d.pr) return null;
  const pr = d.pr;
  const state = pr.state === "reverted" ? h("span", { class: "badge s-cancelled" }, `已回滚（#${pr.revert}）`) : pr.state === "merged" ? h("span", { class: "badge s-completed" }, "已合并") : pr.state === "closed" ? h("span", { class: "badge s-cancelled" }, "已关闭") : h("span", { class: "badge s-running" }, "待合并");
  const checks = pr.checks === "passing" ? h("span", { class: "ok-text", style: "font-size:12.5px" }, `✓ 检查通过${pr.tests ? `（测试 ${pr.tests}）` : ""}`) : pr.checks === "failing" ? h("span", { class: "err-text", style: "font-size:12.5px" }, "✕ 检查未通过") : h("span", { class: "muted", style: "font-size:12.5px" }, "检查进行中…");
  // GitHub 上真实的 CI（PR 最新提交）：和 Hub 自己的验收分开显示
  const ci = !pr.ci || pr.ci.state === "none" ? null
    : pr.ci.state === "passing" ? h("span", { class: "ok-text", style: "font-size:12.5px", title: `提交 ${pr.ci.sha.slice(0, 7)}` }, "✓ CI 通过")
    : pr.ci.state === "failing" ? h("span", { class: "err-text", style: "font-size:12.5px", title: `提交 ${pr.ci.sha.slice(0, 7)}` }, `✕ CI 未通过：${pr.ci.failed.join("、")}`)
    : pr.ci.state === "unknown" ? h("span", { class: "warn", style: "font-size:12.5px", title: pr.ci.error }, "⚠ 无法读取 CI")
    : h("span", { class: "muted", style: "font-size:12.5px" }, `CI 进行中：${pr.ci.pending.join("、")}`);
  return [h("div", { class: "section-title" }, "代码变更"),
    h("div", { class: "callout" }, ghIcon(), h("b", {}, prName(pr)), state, h("code", { class: "muted" }, pr.branch),
      h("span", { class: "muted", style: "font-size:12.5px" }, h("span", { class: "ok-text" }, `+${pr.additions}`), " ", h("span", { class: "err-text" }, `−${pr.deletions}`), ` · ${pr.files} 个文件`),
      checks, ci, h("span", { style: "margin-left:auto" }),
      pr.url ? h("a", { class: "link", style: "font-size:12.5px", href: pr.url, target: "_blank", rel: "noopener" }, "在 GitHub 查看") : null,
      pr.state === "open" ? h("button", { class: "primary", disabled: pr.checks === "passing" ? null : "", onclick: () => issuesApi.mergePR(d.key).then(() => toast(`已合并 PR #${pr.number}，${d.key} 完成`, "ok")).catch(fail) }, "合并 PR") : null)];
}

// ======================= 测试（浏览器验收） =======================
/** 需求质量评估（服务端返回的 quality 优先；新建草稿等没有 quality 时在本地计算，规则与服务端一致） */
function assessRequirement(i) {
  if (i.quality) return i.quality;
  const d = `${i.title}\n${i.description ?? ""}`;
  const lines = (i.description ?? "").split("\n").map((l) => l.trim());
  const bullets = lines.filter((l) => /^[-*·]|^\d+[.、]/.test(l)).map((l) => l.replace(/^[-*·]\s*|^\d+[.、]\s*/, ""));
  const hasCriteria = /验收|标准|应当|必须|需要满足/.test(d) && bullets.length >= 2;
  const dims = [
    { name: "目标清晰", ok: i.title.length >= 4, tip: "一句话说明要达成什么" },
    { name: "验收标准", ok: hasCriteria, tip: "列出可逐条验证的标准" },
    { name: "边界与异常", ok: /异常|失败|错误|超时|边界|为空|最多|最少|兼容/.test(d), tip: "失败、为空、超时等情况怎么处理" },
    { name: "范围", ok: /范围|不包括|仅|只|页面|模块|接口/.test(d), tip: "改哪些地方、不改哪些地方" },
    { name: "可测性", ok: /\d/.test(i.description ?? "") || hasCriteria, tip: "有具体数值或可观察的结果" },
  ];
  const w = [15, 35, 20, 15, 15];
  const score = Math.round(dims.reduce((s, x, n) => s + (x.ok ? w[n] : 0), 0) + Math.min(10, (i.description ?? "").length / 20));
  const criteria = hasCriteria ? bullets.slice(0, 6) : [
    `${i.title.replace(/[：:].*$/, "")}的主流程可以正常完成`,
    "异常输入或失败时有明确提示",
    "页面无控制台报错，关键接口无 5xx",
  ];
  const questions = dims.filter((x) => !x.ok).map((x) => ({ 目标清晰: "这项工作最终要达成什么效果？", 验收标准: "做到什么程度算完成？请列出 2–5 条可验证的标准", 边界与异常: "失败、为空、超时等情况应该怎么处理？", 范围: "涉及哪些页面或模块？有没有明确不做的部分？", 可测性: "有没有具体数值，比如性能、数量、兼容的设备？" }[x.name]));
  return { score: Math.min(100, score), dims, criteria, aiCriteria: !hasCriteria, questions };
}

/** 取回过的完整验收记录（id → 记录） */
const qaFull = new Map();
const qa = {
  onChange: (fn) => dataListeners.add(fn),
  get: () => ({ ...S.qa, envs: Object.fromEntries(S.projects.map((p) => [p.id, p.env])) }),
  settings: () => S.qa.settings,
  runs: (pid) => S.qa.runs.filter((r) => !pid || r.projectId === pid),
  // 状态里结束了的验收不带每步的命令（lite）：打开过的用取回来的完整版，状态变了再取
  run: (id) => { const r = S.qa.runs.find((x) => x.id === id); const f = qaFull.get(id); return f && r && f.status === r.status && f.endedAt === r.endedAt ? f : r; },
  /** 取完整的验收记录（详情抽屉打开时用）；取回后重绘回调 */
  loadFull: (id, then) => { const r = S.qa.runs.find((x) => x.id === id); if (!r?.lite) return; const f = qaFull.get(id); if (f && f.status === r.status && f.endedAt === r.endedAt) return;
    rpc("qa.run", id).then((full) => { if (full) { qaFull.set(id, full); then?.(); } }).catch(() => {}); },
  // 验收记录按 Hub 内部编号（hubKey）存；调用方传的是显示编号，先换算
  runsFor: (key) => { const hk = (S.issues ?? []).find((i) => i.key === key)?.hubKey ?? key; return S.qa.runs.filter((r) => r.issueKey === hk).slice().reverse(); },
  enqueue: (issue) => act("qa.enqueue", issue.key),
  rerun: (id) => act("qa.rerun", id),
  cancel: (id) => act("qa.cancel", id),
  setSettings: (p) => { Object.assign(S.qa.settings, p); return act("qa.setSettings", p).catch(fail); },
  setEnv: (pid, p) => act("qa.setEnv", pid, p).catch(fail),
};

// ---------- 模拟截图（SVG 线框图，标出定位到的元素） ----------
function shotSvg(run, c, s, n) {
  const fail = s.status === "failed";
  const page = run.env?.startsWith("http") ? run.env.replace(/^https?:\/\//, "") : "localhost";
  const y = 150 + (n % 3) * 46;
  const color = fail ? "#dc2626" : "#16a34a";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 300"><rect width="480" height="300" fill="#f8fafc"/><rect width="480" height="28" fill="#e2e8f0"/><circle cx="14" cy="14" r="4" fill="#f87171"/><circle cx="28" cy="14" r="4" fill="#fbbf24"/><circle cx="42" cy="14" r="4" fill="#4ade80"/><rect x="60" y="7" width="360" height="14" rx="7" fill="#fff"/><text x="70" y="18" font-size="9" fill="#64748b" font-family="sans-serif">${page}</text><rect x="0" y="28" width="480" height="34" fill="#1e293b"/><rect x="16" y="40" width="60" height="10" rx="2" fill="#94a3b8"/><rect x="300" y="40" width="40" height="10" rx="2" fill="#64748b"/><rect x="350" y="40" width="40" height="10" rx="2" fill="#64748b"/><rect x="400" y="38" width="60" height="14" rx="3" fill="#6366f1"/><text x="24" y="92" font-size="15" font-weight="bold" fill="#0f172a" font-family="sans-serif">${run.title.slice(0, 22).replace(/[<&]/g, "")}</text><rect x="24" y="104" width="300" height="8" rx="2" fill="#cbd5e1"/><rect x="24" y="118" width="250" height="8" rx="2" fill="#cbd5e1"/><rect x="24" y="150" width="200" height="30" rx="4" fill="#fff" stroke="#cbd5e1"/><rect x="24" y="196" width="200" height="30" rx="4" fill="#fff" stroke="#cbd5e1"/><rect x="24" y="242" width="96" height="30" rx="4" fill="#6366f1"/><text x="48" y="261" font-size="11" fill="#fff" font-family="sans-serif">提交</text><rect x="260" y="150" width="196" height="122" rx="6" fill="#e2e8f0"/>${fail ? `<rect x="260" y="230" width="196" height="26" rx="4" fill="#fee2e2" stroke="#dc2626"/><text x="270" y="247" font-size="10" fill="#b91c1c" font-family="sans-serif">网络错误，请重试</text>` : ""}<rect x="${n % 2 ? 22 : 22}" y="${n % 3 === 2 ? 240 : y - 2}" width="${n % 3 === 2 ? 100 : 204}" height="34" rx="5" fill="none" stroke="${color}" stroke-width="2.5"/><rect x="${n % 3 === 2 ? 22 : 22}" y="${(n % 3 === 2 ? 240 : y - 2) - 16}" width="62" height="14" rx="3" fill="${color}"/><text x="${n % 3 === 2 ? 27 : 27}" y="${(n % 3 === 2 ? 240 : y - 2) - 5}" font-size="9" fill="#fff" font-family="monospace">${(s.found ?? `e${12 + n}`).split(" ")[0]} ${fail ? "✕" : "✓"}</text></svg>`;
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}
