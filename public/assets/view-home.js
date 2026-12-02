// ======================= 首页：管家 =======================
const butler = { get msgs() { return S.butler; } };
/** 卡片（拆分计划等）的编辑会延迟同步到服务端 */
let butlerSaveT = null;
function saveButler() {
  clearTimeout(butlerSaveT);
  butlerSaveT = setTimeout(() => S.butler.forEach((m, i) => { if (m.card) rpc("assistant.updateCard", i, m.card).catch(() => {}); }), 300);
}
let butlerBusy = false;
const BUTLER_SUGGESTS = ["汇总一下各项目进展", "官网要加一个博客模块，支持 Markdown 和标签", "把 WEB-3 优先级调成紧急", "开启官网改版的持续迭代"];
/** 按项目前缀匹配的关键词（示例项目）；其他项目按名称或前缀匹配 */
const PROJ_HINTS = { WEB: /官网|网站|首页|页面|博客|seo|定价|移动端|web/i, HUB: /调度|智能体|平台|hub|任务中心|重试|队列|看板/i, KB: /知识库|内部文档|kb/i };

function detectProject(text) {
  const ps = issuesApi.projects();
  for (const p of ps) if (text.includes(p.name) || new RegExp(`\\b${p.key}\\b`, "i").test(text)) return p;
  for (const p of ps) if (PROJ_HINTS[p.key]?.test(text)) return p;
  return null;
}
const PRIO_WORDS = [[/紧急/, 1], [/高/, 2], [/中/, 3], [/低/, 4]];

/** 本地规则回复：演示模式或没有可用模型时使用（正常情况下由服务端的 Claude 回答） */
async function butlerReply(text) {
  const all = await issuesApi.list();
  const lastPlan = [...butler.msgs].reverse().find((m) => m.card?.type === "plan");

  // 1. 确认上一份计划
  if (lastPlan && !lastPlan.card.created && /^(确认|可以|好的?|没问题|创建|就这样|ok)/i.test(text.trim())) {
    const keys = await createPlan(lastPlan.card);
    return { text: `已创建 ${keys.join("、")}。${lastPlan.card.startNow ? "有负责人的已进入待办并开始执行，" : "都放在「待规划」，"}可以在任务中心看执行进度。` };
  }

  // 2. 进展汇总
  if (/进展|状态|汇总|怎么样|情况|概况/.test(text) && !/[A-Za-z]{2,6}-\d+/.test(text)) {
    const att = issuesApi.attention();
    const lines = issuesApi.projects().map((p) => {
      const its = all.filter((i) => i.projectId === p.id);
      const run = its.filter((i) => i.status === "in_progress");
      const phaseTxt = run.map((i) => `${i.key} ${phaseLabel(i.phase) ?? ""}`).join("、");
      return `【${p.name}】进行中 ${run.length}${phaseTxt ? `（${phaseTxt}）` : ""}，待验收 ${p.counts.review}，负责人：${{ off: "关闭", on_demand: "按需", autopilot: "持续迭代" }[p.lead?.mode ?? "off"]}`;
    });
    return { text: `${lines.join("\n")}\n\n${att.length ? `需要你处理 ${att.length} 件：\n${att.slice(0, 5).map((a) => `· ${a.issue.key} ${a.issue.title}：${a.text}`).join("\n")}` : "目前没有需要你处理的事项。"}` };
  }

  // 2.5 Hotfix
  if (/hotfix|紧急修复|线上.*(问题|故障|bug|挂了|报错)|马上修/i.test(text) && !/[A-Za-z]{2,6}-\d+/.test(text)) {
    const p = detectProject(text) ?? curProject();
    const title = text.replace(/hotfix|请?(帮我)?(紧急修复|马上修)一下?/gi, "").replace(/[\s，,。！!、]+$/, "").trim().slice(0, 40) || "紧急修复";
    return { text: `收到，这是紧急问题。我会在「${p.name}」创建 Hotfix，指派给 developer，创建后直接进入「进行中」开始处理，照常走完测试和评审。确认吗？`,
      card: { type: "action", label: `⚡ Hotfix · ${p.key}：${title}`, op: "hotfix", args: { projectId: p.id, title, description: `来源：与管家的对话\n${text}` } } };
  }

  // 3. 负责人模式
  const leadOn = /(开启|打开|启动|恢复).*(持续|自动|迭代)/.test(text);
  const leadOff = /(关闭|停止|暂停).*(持续|自动|迭代|负责人)/.test(text);
  if (leadOn || leadOff) {
    const p = detectProject(text) ?? curProject();
    const mode = leadOn ? "autopilot" : "off";
    return { text: `${leadOn ? "开启后，负责人会持续巡检「" + p.name + "」：分诊新 issue、修 bug、提出并推进改进项，每天最多 " + p.lead.dailyRuns + " 次运行。" : "关闭后，负责人不再主动处理「" + p.name + "」。"}确认执行吗？`,
      card: { type: "action", label: `${p.name}：负责人${leadOn ? "开启持续迭代" : "关闭"}`, op: "lead", args: { projectId: p.id, mode } } };
  }

  // 4. 调整某个工作项
  const ref = /([A-Za-z]{2,6})-(\d+)/.exec(text);
  if (ref) {
    const k = `${ref[1].toUpperCase()}-${ref[2]}`;
    const it = all.find((i) => i.key === k);
    if (!it) return { text: `没找到 ${k}，确认一下编号？` };
    const agent = agentNames().find((n) => text.includes(n));
    const pw = PRIO_WORDS.find(([re]) => re.test(text.replace(/优先级/g, "")));
    if (/优先级|紧急/.test(text) && pw) return { text: `把 ${k}「${it.title}」的优先级改为「${IS.priorities[pw[1]]}」？`, card: { type: "action", label: `${k} 优先级 → ${IS.priorities[pw[1]]}`, op: "update", args: { key: k, patch: { priority: pw[1] } } } };
    if (agent) return { text: `把 ${k} 交给 ${agent}，并放入待办立即开始执行？`, card: { type: "action", label: `${k} 指派给 ${agent} 并开始`, op: "update", args: { key: k, patch: { assignee: agent, status: "todo" } } } };
    if (/取消/.test(text)) return { text: `取消 ${k}「${it.title}」？`, card: { type: "action", label: `取消 ${k}`, op: "update", args: { key: k, patch: { status: "canceled" } } } };
    if (/暂停|停止|先停/.test(text)) return { text: `停止 ${k} 当前的运行，放回待规划？`, card: { type: "action", label: `停止 ${k}`, op: "update", args: { key: k, patch: { status: "backlog" } } } };
    if (/开始|运行|执行|重跑|重试/.test(text)) return { text: `让 ${it.assignee ?? "（未指派）"} 开始执行 ${k}？`, card: { type: "action", label: `运行 ${k}`, op: "run", args: { key: k } } };
    return { text: `${k}「${it.title}」\n状态：${statusOf(it.status).label}${it.phase ? `（${phaseLabel(it.phase)}阶段，第 ${it.cycle} 轮）` : ""}\n负责人：${it.assignee ?? "未指派"}　优先级：${IS.priorities[it.priority]}${it.pr ? `\nPR #${it.pr.number}：${it.pr.state === "merged" ? "已合并" : "待合并"}` : ""}\n\n要怎么调整？比如「优先级调高」「交给 developer」「先暂停」。` };
  }

  // 5. 上一份计划还没确认时，默认把消息当作补充；明确说「另外 / 新需求 / 再加一个」才算新需求
  if (lastPlan && !lastPlan.card.created && !/另外|新需求|再加一个|另一个需求|还有一个需求/.test(text)) {
    lastPlan.card.items.forEach((x) => (x.description += `\n补充：${text}`));
    lastPlan.card.note = (lastPlan.card.note ? lastPlan.card.note + "；" : "") + text;
    return { text: "已把这条补充写进上面计划里每个工作项的描述。还有要调整的吗？确认的话说「确认」或点卡片上的创建按钮。" };
  }

  // 6. 新需求 → 拆分计划
  if (text.length >= 8) {
    const p = detectProject(text) ?? curProject();
    const feat = (/(?:加|做|新增|增加|支持|实现|开发|写)(?:一个|一套|个)?([^，。,.！!？?\n]{2,18})/.exec(text)?.[1] ?? text.slice(0, 14)).trim();
    let items;
    if (/调研|分析|对比|竞品|研究/.test(text)) items = [
      { title: `${feat}：调研与资料收集`, assignee: "researcher", priority: 2, labels: ["调研"] },
      { title: `${feat}：撰写分析报告`, assignee: "writer", priority: 3, labels: ["文档"] },
      { title: `${feat}：报告评审`, assignee: "reviewer", priority: 3, labels: [] },
    ];
    else if (/文案|文章|翻译|周报|介绍/.test(text) && !/页面|功能|模块/.test(text)) items = [
      { title: `${feat}：初稿`, assignee: "writer", priority: 2, labels: ["文案"] },
      { title: `${feat}：审稿`, assignee: "reviewer", priority: 3, labels: ["文案"] },
    ];
    else items = [
      { title: `${feat}：方案设计`, assignee: hasAgent("architect") ? "architect" : "developer", priority: 2, labels: ["设计"] },
      { title: `${feat}：功能实现`, assignee: hasAgent("frontend-dev") && /页面|前端|展示|样式|博客|首页/.test(text) ? "frontend-dev" : hasAgent("backend-dev") && /接口|后端|数据|调度|同步/.test(text) ? "backend-dev" : "developer", priority: 2, labels: ["开发"] },
      { title: `${feat}：测试用例与验证`, assignee: "tester", priority: 3, labels: ["测试"] },
      ...(p?.id === "p_web" || /页面|展示|文案/.test(text) ? [{ title: `${feat}：页面文案`, assignee: "writer", priority: 3, labels: ["文案"] }] : []),
    ];
    items.forEach((x) => { x.description = `来源：与管家的需求讨论\n需求：${text}`; x.on = true; });
    return {
      text: `我理解的需求是：${feat}。\n建议放在「${p?.name ?? "当前项目"}」，先拆成 ${items.length} 个工作项（见下方卡片，标题、负责人、优先级都可以直接改）。\n\n还想确认两点：\n1. 有没有必须满足的验收标准，比如性能、兼容的浏览器或设备？\n2. 这次要不要一起上线，还是先做方案评审？\n\n直接回答即可，我会补进工作项描述；没问题就说「确认」。`,
      card: { type: "plan", projectId: p?.id, items, startNow: false, created: false },
    };
  }
  return { text: "可以多说一点吗？比如要做什么、属于哪个项目、希望什么时候完成。\n也可以让我：汇总各项目进展、调整某个工作项（如「把 WEB-3 优先级调成紧急」）、开启或关闭某个项目的持续迭代。" };
}

/** 按依赖分批（计划内序号从 1 开始）：同一批的单会同时开始 */
function planLayersOf(items) {
  const depth = [];
  items.forEach((x, k) => { depth[k] = Math.max(0, ...(x.dependsOn ?? []).filter((d) => d >= 1 && d <= k).map((d) => depth[d - 1] + 1)); });
  const out = [];
  depth.forEach((d, k) => (out[d] ??= []).push(k + 1));
  return out.filter(Boolean);
}
async function createPlan(card) {
  const keys = [];
  // 一次计划建一个目标：首页和目标页按它汇总进度、花费、用时
  const on = card.items.filter((x) => x.on && x.title.trim());
  const goal = on.length ? await rpc("work.createGoal", {
    projectId: card.projectId, text: card.breakdown?.goal ?? "",
    title: card.breakdown ? "" : on.length > 1 ? `${on[0].title} 等 ${on.length} 项` : on[0].title,
    planLayers: card.layers?.length ? card.layers : planLayersOf(card.items), planCost: card.breakdown?.cost ?? 0,
  }) : null;
  // 计划内序号（从 1 开始）→ 已创建的工作项编号；没勾选的项不创建，依赖它的项也就不再依赖它
  const byIndex = new Map();
  for (const [n, x] of card.items.entries()) {
    if (!x.on || !x.title.trim()) continue;
    const dependsOn = (x.dependsOn ?? []).map((d) => byIndex.get(d)).filter(Boolean);
    const i = await issuesApi.create({ projectId: card.projectId, title: x.title.trim(), description: x.description, priority: Number(x.priority), assignee: x.assignee || null, labels: x.labels, dependsOn, ...(x.scope ? { scope: x.scope } : {}), ...(x.checks?.length ? { checks: x.checks } : {}), ...(x.size ? { size: x.size } : {}), ...(goal ? { goal: { id: goal.id, index: n + 1 } } : {}), status: card.startNow ? undefined : "backlog", github: !!issuesApi.project(card.projectId)?.repo && issuesApi.project(card.projectId).sync.pushNew, linear: linearPushable(issuesApi.project(card.projectId)) && issuesApi.project(card.projectId).linear.pushNew });
    keys.push(i.key);
    byIndex.set(n + 1, i.key);
  }
  card.created = keys;
  if (goal) card.goalId = goal.id;
  saveButler();
  return keys;
}
/** 执行一张卡片，不负责提示与重绘，供单张和批量共用 */
async function execCard(card) {
  if (card.op === "update") await issuesApi.update(card.args.key, card.args.patch);
  if (card.op === "run") await issuesApi.run(card.args.key);
  if (card.op === "lead") await issuesApi.setLead(card.args.projectId, { mode: card.args.mode });
  if (card.op === "hotfix") {
    const p = issuesApi.project(card.args.projectId);
    const i = await issuesApi.create({ ...card.args, assignee: null, hotfix: true, github: !!p?.repo && ["two_way", "push"].includes(p.sync.mode), linear: linearPushable(p) });
    card.label += `（${i.key}）`;
  }
  card.done = true;
}
async function runAction(card) {
  try {
    await execCard(card);
    saveButler();
    renderHome();
    toast(`已执行：${card.label}`, "ok");
  } catch (e) { fail(e); }
}
/** 待确认的卡片 */
const pendingActions = () => butler.msgs.map((m) => m.card).filter((c) => c?.type === "action" && !c.done && !c.dismissed);
/** 一次执行全部待确认卡片：批量改状态不该让人点十几下 */
async function runAllActions() {
  const cards = pendingActions();
  if (!cards.length) return;
  let ok = 0;
  const errs = [];
  for (const c of cards) {
    try { await execCard(c); ok++; } catch (e) { errs.push(`${c.label}：${e.message}`); }
  }
  saveButler();
  await refreshState();
  renderHome();
  if (errs.length) toast(`完成 ${ok} 项，失败 ${errs.length} 项：${errs[0]}`, "err");
  else toast(`已执行 ${ok} 项`, "ok");
}

const CHECK_TEXT = { cmd: "命令", test: "测试", page: "页面操作", judge: "评审判断" };
/** 拆单计划里一张单的详情：目标、范围、验收标准与检查方式、校验提示 */
/** 计划卡片里展开过的详情：管家对话会随事件重绘，展开状态记在这里，不然一刷新就收起 */
const planOpen = new Set();
function planItemDetail(x, id) {
  const files = (label, xs) => (xs?.length ? h("div", { class: "pc-scope" }, h("span", { class: "muted" }, label), xs.map((f) => h("code", {}, f))) : null);
  const el = h("details", { class: "pc-detail", ontoggle: (e) => { if (e.target.open) planOpen.add(id); else planOpen.delete(id); } },
    h("summary", {}, x.goal || "范围与验收标准"),
    files("会改", x.scope?.modify), files("新增", x.scope?.add),
    x.scope?.keep?.length ? h("div", { class: "pc-scope" }, h("span", { class: "muted" }, "不动"), x.scope.keep.join("；")) : null,
    h("ol", { class: "pc-checks" }, (x.checks ?? []).map((c) => h("li", {}, c.text, " ",
      h("span", { class: "tag check-" + c.check, title: c.how }, CHECK_TEXT[c.check] ?? c.check), c.how ? h("span", { class: "muted pc-how" }, c.how) : null))));
  el.open = planOpen.has(id);
  return el;
}
function planCard(m) {
  const c = m.card;
  if (c.created) return h("div", { class: "pcard done" }, h("div", { class: "pc-head" }, "✓ 已创建 ", c.created.map((k, n) => [n ? "、" : "", h("a", { class: "link", href: "#issue=" + k }, k)])));
  const projSel = select(issuesApi.projects().map((p) => [p.id, `${p.key} · ${p.name}`]), c.projectId, (v) => { c.projectId = v; saveButler(); }, { style: "width:auto" });
  const start = h("input", { type: "checkbox", onchange: (e) => { c.startNow = e.target.checked; saveButler(); } });
  start.checked = c.startNow;
  const rowOf = (x) => {
    const on = h("input", { type: "checkbox", onchange: (e) => { x.on = e.target.checked; saveButler(); } });
    on.checked = x.on;
    const t = h("input", { class: "pc-title", oninput: (e) => { x.title = e.target.value; saveButler(); } });
    t.value = x.title;
    const n = c.items.indexOf(x) + 1;
    return h("div", { class: "pc-item" + (x.warnings?.length ? " warn" : "") },
      h("div", { class: "pc-row" }, on, h("span", { class: "muted", style: "font-size:12px;min-width:22px" }, `#${n}`), t),
      h("div", { class: "pc-meta" },
        x.size ? h("span", { class: "tag", title: "预计改动行数（不含测试和生成文件）" }, `约 ${x.size} 行`) : null,
        x.dependsOn?.length ? h("span", { class: "tag", title: "依赖这些项完成后才开始" }, `依赖 ${x.dependsOn.map((d) => "#" + d).join(" ")}`) : null,
        select(assigneeOptions(), x.assignee ?? "", (v) => { x.assignee = v; saveButler(); }, { style: "width:auto" }),
        select(prioOptions(), x.priority, (v) => { x.priority = Number(v); saveButler(); }, { style: "width:auto" })),
      x.checks?.length || x.scope ? planItemDetail(x, `${m.at ?? ""}#${n}`) : null,
      x.warnings?.length ? h("div", { class: "pc-warn" }, x.warnings.map((w) => h("div", {}, "⚠ " + w))) : null);
  };
  // 读代码拆出来的计划按依赖分批显示：同一批的单会同时开始
  const layers = c.layers?.length ? c.layers : [c.items.map((_, k) => k + 1)];
  const bd = c.breakdown;
  return h("div", { class: "pcard" },
    h("div", { class: "pc-head" }, h("b", {}, bd ? "拆分计划 · 读代码拆单" : "拆分计划"), h("span", { class: "muted" }, "创建到"), projSel,
      bd ? h("span", { class: "muted", style: "margin-left:auto;font-size:12px" }, `${bd.agent} · ${bd.attempts > 1 ? `重拆 ${bd.attempts - 1} 次 · ` : ""}${usd(bd.cost ?? 0)}`) : null),
    c.errors?.length ? h("div", { class: "pc-errors" }, h("b", {}, "校验没通过，请看过再决定："), c.errors.map((e) => h("div", {}, "· " + e))) : null,
    layers.map((l, n) => [
      layers.length > 1 ? h("div", { class: "pc-layer" }, `第 ${n + 1} 批`, h("span", { class: "muted" }, n === 0 ? " · 同时开始" : ` · 等第 ${n} 批里依赖的单合并后开始`)) : null,
      l.map((k) => c.items[k - 1]).filter(Boolean).map(rowOf),
    ]),
    c.note ? h("div", { class: "muted", style: "font-size:12.5px" }, `已补充：${c.note}`) : null,
    h("div", { class: "pc-foot" }, h("label", { class: "chk" }, start, c.items.some((x) => x.dependsOn?.length) ? "创建后立即开始（有依赖的项等依赖完成后自动开始）" : "创建后立即开始执行"), h("span", { style: "margin-left:auto" }),
      h("button", { class: "primary", onclick: async () => {
        const keys = await createPlan(c);
        await rpc("assistant.append", { role: "ai", text: `已创建 ${keys.join("、")}。` });
        await refreshState();
        renderHome();
        toast(`已创建 ${keys.length} 个工作项`, "ok");
      } }, `创建 ${c.items.filter((x) => x.on).length} 个工作项`)));
}
function actionCard(m) {
  const c = m.card;
  return h("div", { class: "pcard" + (c.done || c.dismissed ? " done" : "") },
    h("div", { class: "pc-head" }, h("b", {}, c.label)),
    c.done ? h("div", { class: "ok-text", style: "font-size:13px" }, "✓ 已执行") : c.dismissed ? h("div", { class: "muted", style: "font-size:13px" }, "已取消") :
      h("div", { class: "pc-foot" }, h("span", { style: "margin-left:auto" }),
        h("button", { onclick: () => { c.dismissed = true; saveButler(); renderHome(); } }, "取消"),
        h("button", { class: "primary", onclick: () => runAction(c) }, "执行")));
}

// ======================= 管家对话：附件（截图 / 文件） =======================
const homeAtt = { pending: [] };
async function uploadFiles(files) {
  const list = [...(files ?? [])].filter(Boolean);
  if (!list.length) return;
  const fd = new FormData();
  for (const f of list.slice(0, 10)) fd.append("file", f, f.name || "截图.png");
  const res = await fetch("/api/upload", { method: "POST", body: fd });
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON */ }
  if (!res.ok) throw new Error(data?.error || `上传失败（HTTP ${res.status}）`);
  homeAtt.pending.push(...(data.attachments ?? []));
  renderHome();
}
/** 待发送的附件：图片显示缩略图，文件显示名称 */
// 登录改成了会话 Cookie：同源的图片请求会自动带上，不需要再拼令牌（旧的全局 token 已不存在，引用它会直接报错）
const attUrl = (u) => u;
function attachChips(list, onRemove) {
  if (!list?.length) return null;
  return h("div", { class: "att-chips" }, list.map((a, n) => h("span", { class: "att-chip", title: `${a.name} · ${Math.max(1, Math.round((a.size ?? 0) / 1024))} KB` },
    a.kind === "image" ? h("img", { src: attUrl(a.url), alt: a.name }) : h("span", { style: "max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" }, `📄 ${a.name}`),
    onRemove ? h("button", { title: "移除", onclick: (e) => { e.stopPropagation(); onRemove(n); } }, "×") : null)));
}

let butlerDraft = "";
/**
 * 管家输入框只创建一次、每次重绘复用同一个节点：首页会随运行进度频繁重绘，
 * 每次新建输入框会清掉正在打的字、打断中文输入法组字、丢掉光标。
 */
let homeInputNode = null;
let homeInputWrap = null, homeAttachBtn = null, homeSendBtn = null;
/**
 * 按顺序更新子节点，但已经在位的常驻节点原地不动：只删除不再需要的、在常驻节点前后插入新的。
 * 与 fill 不同，它不会把常驻节点摘下再放回（摘下会失去焦点、打断输入法）。
 */
function patchChildren(parent, ...nodes) {
  const list = nodes.flat(Infinity).filter((c) => c != null && c !== false).map((c) => (c instanceof Node ? c : document.createTextNode(String(c))));
  const keep = new Set(list);
  for (const c of [...parent.childNodes]) if (!keep.has(c)) c.remove();
  let ref = parent.firstChild;
  for (const n of list) {
    if (n === ref) { ref = ref.nextSibling; continue; }
    parent.insertBefore(n, ref);
  }
  return parent;
}
function homeInputEl() {
  if (homeInputNode) return homeInputNode;
  homeInputNode = h("textarea", { id: "homeInput", placeholder: "和管家说说你的想法…（Enter 发送，Shift+Enter 换行；可以直接粘贴截图或文件）",
    oninput: (e) => (butlerDraft = e.target.value),
    onpaste: (e) => { const fs = [...(e.clipboardData?.files ?? [])]; if (fs.length) { e.preventDefault(); uploadFiles(fs).catch(fail); } },
    ondragover: (e) => { e.preventDefault(); e.currentTarget.classList.add("drop"); },
    ondragleave: (e) => e.currentTarget.classList.remove("drop"),
    ondrop: (e) => { e.preventDefault(); e.currentTarget.classList.remove("drop"); const fs = [...(e.dataTransfer?.files ?? [])]; if (fs.length) uploadFiles(fs).catch(fail); },
    onkeydown: (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendButler(e.target.value); } } });
  homeInputNode.value = butlerDraft;
  return homeInputNode;
}
/** 管家对话默认只渲染最近 20 条，更早的折叠在顶部，滚到顶或点按钮再往前加载 */
let butlerShown = 20;
/** 上次渲染时的消息总数：用来判断「有没有新消息」和「对话是否被清空」 */
let butlerSeen = 0;
/** 加载更早消息后要恢复的滚动锚点，避免一加载就跳走 */
let butlerRestore = null;
async function sendButler(text) {
  text = (text ?? "").trim();
  const atts = homeAtt.pending.slice();
  if ((!text && !atts.length) || butlerBusy) return;
  const ids = atts.map((a) => a.id);
  homeAtt.pending = [];
  butlerDraft = "";
  S.butler.push({ role: "me", text: text || "（发送了附件）", attachments: atts.length ? atts : undefined });
  butlerBusy = true;
  const inp = $("#homeInput");
  if (inp) inp.value = "";
  renderHome();
  try {
    const r = await rpc("assistant.butler", text, ids);
    if (r?.fallback) {
      S.butler.pop();
      const reply = await butlerReply(text || "我发了附件，你看一下");
      // 明确告诉用户这不是 AI 回复，以及怎么接上模型
      const note = `> 当前没有可用的模型${r.reason ? `（${r.reason}）` : ""}，下面是按关键词匹配的规则回复。到「设置 → 模型接入」配置模型 API，或在本机安装并登录 Claude Code 后，管家会用 AI 回答。\n\n`;
      await rpc("assistant.append", { role: "me", text: text || "（发送了附件）", attachments: atts.length ? atts : undefined });
      await rpc("assistant.append", { role: "ai", ...reply, text: note + reply.text, via: "rules" });
    }
  } catch (e) { fail(e); }
  butlerBusy = false;
  await refreshState();
  renderHome();
}

/** 打开首页时预热管家的 Claude Code 进程（服务端判断是否需要；不发消息、不消耗额度）。一分钟最多一次 */
let butlerWarmAt = 0;
function warmButler() {
  if (Date.now() - butlerWarmAt < 60_000) return;
  butlerWarmAt = Date.now();
  rpc("assistant.warm").catch(() => {});
}

let homeInboxAll = false;
async function renderHome() {
  if (!viewActive("home")) return;
  if (document.activeElement === openSelect && holdWhileEditing("#homeChat", renderHome)) return;
  warmButler();
  // 注意：这里拿到的还是上一轮的节点。fill 之后会换成新节点，
  // 所以「是否贴底」必须现在算，不能等替换完成后再读新节点的 scrollTop（永远是 0）
  const prevBox = $("#homeMsgs");
  const nearBottom = !prevBox || prevBox.scrollHeight - prevBox.scrollTop - prevBox.clientHeight < 40;
  const prevH = prevBox?.scrollHeight ?? 0;
  const prevTop = prevBox?.scrollTop ?? 0;
  const total = butler.msgs.length;
  if (total < butlerSeen) butlerShown = 20; // 清空或回滚时回到默认窗口
  const shown = Math.min(butlerShown, total);
  const visible = butler.msgs.slice(total - shown);
  const hasOlder = total > shown;
  const grew = total > butlerSeen;
  const all = await issuesApi.list();
  const att = issuesApi.attention();
  const projects = issuesApi.projects();
  // 旧数据里的「经验又一次被印证」只是知识计数，不算负责人的动作
  const leadFeed = projects.flatMap((p) => issuesApi.leadActivity(p.id).filter((a) => !/^经验又一次被印证/.test(a.text)).slice(0, 6).map((a) => ({ ...a, p }))).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 8);
  const MODE = { off: ["关闭", ""], on_demand: ["按需", "s-running"], autopilot: ["持续迭代", "s-completed"] };

  const hr = new Date().getHours();
  const welcome = butler.msgs.length ? null : h("div", { class: "hero" },
    h("h1", {}, `${hr < 6 ? "夜深了" : hr < 12 ? "早上好" : hr < 18 ? "下午好" : "晚上好"}，今天想推进什么？`),
    h("p", {}, projects.length
      ? `我是管家，能看到全部 ${projects.length} 个项目的工作项和执行情况。和我说说需求，我来拆成工作项放进对应项目；也可以让我调整任务、汇总进展，或开关项目负责人的持续迭代。`
      : "我是管家。现在还没有项目——先创建一个项目（工作项、看板和仓库绑定都在项目下面），然后把想法告诉我，我来拆成工作项。",
      projects.length ? null : h("div", { style: "margin-top:12px" }, h("button", { class: "primary", onclick: () => openNewProject() }, "创建第一个项目"))));
  const fileInput = h("input", { id: "homeFile", type: "file", multiple: "true", style: "display:none", onchange: (e) => { uploadFiles(e.target.files).catch(fail); e.target.value = ""; } });
  const msgs = visible.map((m) => m.role === "me"
    ? h("div", { class: "bubble me" }, m.text, attachChips(m.attachments))
    : h("div", { class: "ai-row" }, h("span", { class: "ai-mark" }, "✦"), h("div", { class: "ai-col" },
        m.thinking ? h("details", { class: "think" },
          h("summary", {}, "思考过程", h("span", { class: "muted" }, ` ${m.thinking.length} 字`)),
          h("div", { class: "think-body" }, m.thinking)) : null,
        mdEl(m.text),
        m.card?.type === "plan" ? planCard(m) : m.card?.type === "action" ? actionCard(m) : null,
        // 标注回复来自哪个通道：规则回复不能让人误以为是 AI
        m.via ? h("div", { class: "muted", style: "font-size:11.5px;margin-top:4px" }, { api: "模型 API", "claude-code": "本机 Claude Code", rules: "规则回复（未连接模型）" }[m.via] ?? "") : null)));

  patchChildren($("#homeChat"),
    h("div", { class: "home-chat-head" }, h("span", { class: "ai-mark" }, "✦"), h("b", {}, "管家"), h("span", { class: "muted" }, "讨论需求 · 拆分任务 · 调整计划"),
      h("span", { style: "margin-left:auto" }),
      (() => {
        // 设置还没取到（刚登录、状态接口还在路上）时先不显示模型选择，取到后会重绘
        if (!S.settings) return null;
        const cur = S.settings.assistantModel || "";
        const opts = [["", `模型：跟随默认（${modelLabel(S.settings.defaultModel)}）`], ...(S.settings.models ?? []).filter((m) => m.enabled).map((m) => [m.id, `模型：${m.label}`])];
        return select(opts, cur, (v) => {
          S.settings.assistantModel = v;
          act("settings.setAssistantModel", v).then(() => toast(v ? `管家已切换到 ${modelLabel(v)}` : "管家已跟随默认模型", "ok")).catch(fail);
        }, { style: "width:auto;max-width:260px", title: "管家对话使用的模型" });
      })(),
      demoFlag(),
      butler.msgs.length ? h("button", { style: S.simulate ? "" : "margin-left:auto", onclick: () => { if (confirm("清空与管家的对话？")) act("assistant.clear").then(renderHome); } }, "清空") : null),
    h("div", { class: "b-msgs", id: "homeMsgs" },
      hasOlder ? h("button", { class: "load-older", onclick: () => { butlerShown += 20; butlerRestore = { h: prevH, top: prevTop }; renderHome(); } },
        `加载更早的对话（还有 ${total - shown} 条）`) : null,
      welcome, msgs,
      // 管家在处理（本页发的，或别处发起、服务端还在跑）：显示它此刻在做什么
      butlerBusy || S.butlerProgress ? h("div", { class: "ai-row" }, h("span", { class: "ai-mark" }, "✦"), h("div", { class: "ai-col" },
        S.butlerProgress?.steps?.length ? h("div", { class: "muted", style: "font-size:12.5px;display:flex;flex-direction:column;gap:3px;margin-bottom:6px" },
          S.butlerProgress.steps.map((s) => h("div", {}, s))) : null,
        h("div", { class: "bubble ai typing" }, S.butlerProgress ? `正在处理 · ${Math.max(1, Math.round((Date.now() - Date.parse(S.butlerProgress.since)) / 1000))} 秒` : "正在思考"))) : null),
    (() => {
      const pend = pendingActions();
      if (pend.length < 2) return null;
      return h("div", { class: "bulk-bar" },
        h("span", {}, `有 ${pend.length} 项等你确认`),
        h("span", { style: "margin-left:auto" }),
        h("button", { onclick: () => { pend.forEach((c) => (c.dismissed = true)); saveButler(); renderHome(); } }, "全部取消"),
        h("button", { class: "primary", onclick: runAllActions }, `全部执行（${pend.length}）`));
    })(),
    (() => {
      // 输入区是常驻节点：只替换附件条，输入框与按钮原地不动（不会丢焦点、不会打断输入法）
      homeInputWrap ??= h("div", { class: "b-input" });
      patchChildren(homeInputWrap, [
        fileInput,
        attachChips(homeAtt.pending, (n) => { homeAtt.pending.splice(n, 1); renderHome(); }),
        homeInputEl(),
        homeAttachBtn ??= h("button", { title: "添加图片或文件（也可以直接粘贴、拖进来）", onclick: () => $("#homeFile")?.click(), style: "padding:0 12px" }, "📎"),
        homeSendBtn ??= h("button", { class: "primary", onclick: () => sendButler($("#homeInput").value) }, "发送"),
      ]);
      return homeInputWrap;
    })());

  const box = $("#homeMsgs");
  if (butlerRestore) {
    // 往前加载：新内容的增量高度要补回去，视口停在原来那句话上
    box.scrollTop = box.scrollHeight - butlerRestore.h + butlerRestore.top;
    butlerRestore = null;
  } else if (nearBottom || grew || !prevBox) box.scrollTop = box.scrollHeight;
  else box.scrollTop = prevTop;
  butlerSeen = total;
  // 滚到顶自动往前加载一段
  box.addEventListener("scroll", () => {
    if (!hasOlder || box.scrollTop > 24) return;
    butlerShown += 20;
    butlerRestore = { h: box.scrollHeight, top: box.scrollTop };
    renderHome();
  });

  // 首页右栏：先看要你做的事，再看目标的进度（docs/frontend-redesign.md 第 4 节）
  const inbox = inboxItems();
  // 有人在等、还在做的目标排前面；首页只放 4 个，其余去目标页看
  const goals = (S.goals ?? []).filter((g) => g.status === "active" || g.status === "paused")
    .sort((a, b) => (b.needYou?.length ?? 0) - (a.needYou?.length ?? 0) || (b.running ?? 0) - (a.running ?? 0));
  // 全程无人值守：球在负责人手里的单不进「要你处理」，但要让人看得到负责人在管几件
  const leadNames = new Set(projects.map((p) => p.lead?.agent).filter(Boolean));
  const leadHandling = all.filter((i) => i.wait?.to === "agent" && leadNames.has(i.wait.owner)).length;
  const doneGoals = (S.goals ?? []).filter((g) => g.status === "done");
  const running = all.filter((i) => i.status === "in_progress" && i.activeRuns).length;
  const queued = all.filter((i) => i.hold?.kind === "slot" || i.hold?.kind === "memory").length;
  const today = new Date().toDateString();
  const spent = (S.costs ?? []).filter((c) => new Date(c.startedAt).toDateString() === today).reduce((a, c) => a + (c.cost ?? 0), 0);
  const paused = !!S.settings?.paused;
  const setPaused = (on) => (on && !confirm("暂停流转？不再开始任何运行、不自动恢复、不交负责人决定；正在跑的这一轮跑完就停住。") ? null
    : rpc("settings.patch", { paused: on }).then(() => { S.settings.paused = on; toast(on ? "已暂停流转" : "已继续，卡住的单会按交接记录接着推", "ok"); renderHome(); }).catch(fail));
  fill($("#homeSide"),
    paused ? h("div", { class: "pause-banner" }, h("b", {}, "⏸ 已暂停流转"), h("span", { class: "muted" }, "不开始新运行，也不自动推进"), h("button", { class: "primary", onclick: () => setPaused(false) }, "继续")) : null,
    h("div", { class: "home-strip" },
      h("span", { onclick: () => showView("center"), title: "看正在跑的单" }, h("b", {}, running), " 张在跑"), queued ? h("span", {}, h("b", {}, queued), " 张排队") : null, h("span", {}, "今日花费 ", h("b", {}, usd(spent))),
      paused ? null : h("a", { class: "link", style: "margin-left:auto;font-size:12.5px", onclick: () => setPaused(true) }, "暂停流转")),
    h("div", { class: "center-block" }, h("div", { class: "bh" }, "要你处理", h("span", { class: "muted" }, inbox.length ? `${inbox.length} 件，等得最久的在前` : "")),
      h("div", { class: "panel-box" }, inbox.length ? [(homeInboxAll ? inbox : inbox.slice(0, 8)).map((x) => h("div", { class: "feed-row", onclick: () => { location.hash = "#issue=" + x.key; } },
          h("span", { class: "ikey" }, x.key), h("span", { class: "b", title: `${x.title}：${x.text}` }, `${x.title} · ${x.text}`),
          x.since ? h("span", { class: "time" }, ago(x.since)) : null,
          h("button", { onclick: (e) => { e.stopPropagation(); location.hash = "#issue=" + x.key; } }, inboxAction(x)))),
        inbox.length > 8 ? h("div", { class: "feed-row", style: "cursor:pointer", onclick: () => { homeInboxAll = !homeInboxAll; renderHome(); } }, h("a", { class: "link" }, homeInboxAll ? "收起" : `还有 ${inbox.length - 8} 件，全部展开`)) : null]
        : h("div", { class: "empty", style: "padding:20px" }, "没有要你处理的事"),
        leadHandling && !paused ? h("div", { class: "feed-row muted", style: "font-size:12.5px;cursor:pointer", onclick: () => showView("center") }, `负责人正在代为决定 ${leadHandling} 件（合并、退回、重试或再给一轮），不用你操作`) : null)),
    h("div", { class: "center-block" }, h("div", { class: "bh" }, "进行中的目标", h("span", { class: "muted" }, goals.length ? `${goals.length} 个` : ""),
        h("a", { class: "link", style: "margin-left:auto;font-weight:400;font-size:12.5px", onclick: () => { gv.id = null; showView("goals"); } }, "全部目标 →")),
      goals.length ? h("div", { class: "goal-list" }, goals.slice(0, 4).map(goalCard), goals.length > 4 ? h("a", { class: "link", style: "font-size:12.5px", onclick: () => { gv.id = null; showView("goals"); } }, `还有 ${goals.length - 4} 个，去目标页看`) : null)
        : h("div", { class: "panel-box" }, h("div", { class: "empty", style: "padding:20px" }, doneGoals.length ? `没有进行中的目标（最近完成 ${doneGoals.length} 个）` : "和左边的管家说一个目标，或在目标页直接写，它会读代码拆成能并行的单"))),
    h("div", { class: "center-block" }, h("div", { class: "bh" }, "项目", h("span", { class: "muted" }, `${projects.length} 个`),
        h("a", { class: "link", style: "margin-left:auto;font-weight:400;font-size:12.5px", onclick: openNewProject }, "+ 新建")),
      h("div", { class: "panel-box" }, projects.map((p) => {
        const its = all.filter((i) => i.projectId === p.id);
        const prs = its.filter((i) => i.pr?.state === "open").length;
        const m = MODE[p.lead?.mode ?? "off"];
        return h("div", { class: "proj-row", onclick: () => { setProject(p.id); showView("issues"); } },
          pbadge(p),
          h("div", { class: "meta" },
            h("div", { class: "t" }, p.name, p.repo ? h("span", { class: "gh" }, ghIcon(), p.repo.fullName) : h("span", { class: "muted", style: "font-size:12px" }, "未绑定仓库")),
            (() => { const flow = its.filter((i) => centerStage(i)); const mine = its.filter(myReview).length; const qa = its.filter((i) => i.status === "in_review" && !workStage(i)).length - mine;
              return [h("div", { class: "s" }, `流水线上 ${flow.filter((i) => !qaQueued(i)).length}${flow.some(qaQueued) ? ` · 排队验收 ${flow.filter(qaQueued).length}` : ""} · 等你验收 ${mine}${qa ? ` · 等提测 ${qa}` : ""}${prs ? ` · 待合并 PR ${prs}` : ""} · 未完成 ${p.counts.open}`),
                flow.length ? h("div", { class: "phase-dots" }, CENTER_PHASES.map((ph) => { const n = flow.filter((i) => centerStage(i) === ph.id).length; return n ? h("span", { class: "tag" }, `${ph.label} ${n}`) : null; })) : null]; })()),
          h("span", { class: "badge " + m[1], title: "项目负责人" }, `负责人 · ${m[0]}`));
      }))),
    h("div", { class: "center-block" }, h("div", { class: "bh" }, "项目负责人动态"),
      h("div", { class: "panel-box" }, leadFeed.length ? leadFeed.map((a) => h("div", { class: "feed-row", onclick: () => { setProject(a.p.id); showView("project"); } },
        h("span", { class: "ikey" }, a.p.key), h("span", { class: "b", title: a.text }, a.text), h("span", { class: "time" }, ago(a.at))))
        : h("div", { class: "empty", style: "padding:20px" }, "负责人还没有动作"))));
}
