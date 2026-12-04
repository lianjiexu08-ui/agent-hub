// ======================= 任务中心：流水线 =======================
/**
 * 三个页面的分工（每条信息只在一处显示）：
 * - 首页收件箱：要你处理的事（需求确认、失败要你拍板、最终验收）
 * - 工作项看板：按「谁在推进」分列——进行中 = 还在 Hub 手里，待你验收 = 轮到你
 * - 任务中心：流水线 执行 → 检查 → 交付，以及每段占用的资源
 * - 验收板块：验收运行和结论
 * 「交付」段 = 检查之后、交给人之前：独立评审、交付收尾（CI、护栏、合并进 dev）、合并后的页面验收
 */
const CENTER_PHASES = [
  { id: "do", label: "执行" },
  { id: "test", label: "检查" },
  { id: "accept", label: "交付" },
];
/** 任务中心的三段：「检查」单独一段（验证命令，没配命令时用模型验收） */
const centerStage = (i) => (workStage(i) === "accept" && i.status === "in_progress" && i.phase === "test" ? "test" : workStage(i));
/** 工作项是否还在 Hub 手里、在哪一段：do / accept（含检查）；轮到人或没在推进返回 null */
/** 在验收段、但只是排队等验收（还没开始跑，多半在等共用的 8100 浏览器）：单独数，不算「进行中」 */
const qaQueued = (i) => i.status === "in_review" && i.wait?.to === "qa" && /排队/.test(i.wait.reason ?? "");
function workStage(i) {
  // 旧流程留下的需求理解 / 计划阶段：智能体在会话里做，都算「执行」
  if (i.status === "in_progress") return i.phase === "test" || i.phase === "review" ? "accept" : "do";
  // 待审核：Hub 或验收还在处理（交付收尾、合并、页面验收……）就还在验收段；
  // 其余是人的事：等你在 Hub 里验收（myReview），或等测试同学在 Linear 上提测
  if (i.status === "in_review" && i.wait && (i.wait.to === "qa" || i.wait.to === "hub" || i.wait.to === "agent" || i.wait.code==='stage-review' || i.wait.code?.startsWith("orphan"))) return "accept";
  return null;
}
/**
 * 待审核的工作项是否轮到你了。以服务端的「需要你处理」为准（work.attention：等 CI、页面验收、资深评审时不算），
 * 首页收件箱、看板「待你验收」列、任务中心都用这一个口径
 */
const myReview = (i) => i.status === "in_review" && deliveryState(i).human;

/** 所有入口先看同一条服务端交接；运行和合并不是交付完成的同义词。 */
function deliveryState(i) {
  const w = i.wait;
  if (["done", "canceled"].includes(i.status)) return { human: false, text: statusOf(i.status).label };
  if (i.humanBlock) return { human: true, text: `阻塞 · ${i.humanBlock.reason}` };
  const attention = !w && S.attention?.find((a) => a.issue.key === i.key);
  const human = w ? w.to === "human" : !!attention;
  let text = w?.reason || attention?.text || i.live?.text || statusOf(i.status).label;
  if (i.status==='in_review' && i.pr?.state==='open' && (i.staged?.rejectedKey || i.localReview?.rejectedKey) && i.pr.guard && !i.leadAccepted) text=`评审退回 · ${text}`;
  if (i.status==='in_review' && i.pr?.state==='merged' && (w?.code==='lead-accepted' || i.leadAccepted)) text=`已合并 · 等人工提测${i.linear?'（Linear）':i.multica?'（Multica）':''}`;
  if (w?.to === "qa" && i.pr?.state === "merged") text = /排队/.test(w.reason) ? "已合并，页面验收排队中" : "已合并，正在做页面验收";
  if (w?.code === "phase-do" && !/排队/.test(text) && i.phases?.some((p) => p.cycle === i.cycle && p.phase === "test" && p.result === "fail")) text = "检查未通过，已交回执行会话修改";
  return { human, text };
}
function deliveryLine(i) {
  const { human, text } = deliveryState(i);
  // 「待规划 / 待办」这种还没开始的状态，列头已经写明了，卡片上不再占一行（有依赖、等名额等具体原因的照常显示）
  // 没开始的状态只留真正有用的原因（依赖、名额、预算…）；「待规划，还没有开始」「待办，还没有指派」这种和列头重复
  if (!human && ["backlog", "todo"].includes(i.status) && (text === statusOf(i.status).label || (/^(待规划|待办)/.test(text) && /还没有(开始|指派)/.test(text)))) return null;
  // 已完成 / 已取消：列头已经写了，卡片上再写一遍没信息量
  if (!human && ["done", "canceled"].includes(i.status) && text === statusOf(i.status).label) return null;
  return h("div", { class: "iwait delivery-state" + (human ? " human" : "") }, h("b", {}, human ? "需要你处理" : "当前进展"), h("span", {}, text));
}
/** 验收段里的哪一步（给卡片和验收板块看） */
function acceptStep(i) {
  if (i.status === "in_progress") return i.phase === "review" ? "评审" : "检查";
  const w = i.wait ?? {};
  if (w.to === "qa") return "页面验收";
  if (w.owner === "merge") return "合并进 dev";
  if (w.owner === "ci") return "等 CI / 本地验证";
  if (w.owner === "senior-review" || w.owner === "senior-review-wait") return "独立评审";
  return "交付收尾";
}
/** 待审核、没在跑的单此刻在等什么：以交接记录为准（原来一律写「等你验收」，负责人在处理、排队的也这么写） */
function reviewText(i) {
  const w = i.wait;
  if (i.leadAccepted) return "负责人已验收 · 等提测";
  if (!w) return "待审核";
  if (w.to === "human") return w.code === "merge" ? "等你合并" : w.code === "accept" ? "等你验收" : "等你处理";
  if (w.to === "agent") return `${w.owner} 在处理`;
  if (w.code === "paused") return "已暂停";
  if (w.to === "timer") return w.code === "slot" ? "排队等名额" : w.code === "memory" ? "等内存" : w.reason;
  if (w.code === "lead-accepted") return "负责人已验收 · 等提测";
  if (w.to === "none" && w.code.startsWith("orphan")) return "没人负责";
  return "待审核";
}
/** 「检查」跑的是什么：配了验证命令就跑命令；没配时由测试智能体验收 */
const testName = (i) => (issuesApi.project(i.projectId)?.delivery?.testCmd?.trim() ? "验证命令" : "模型验收");
/** 进行中的工作项在哪：执行 / 检查 · 验证命令 / 交付 · 独立评审 … */
function stageText(i) {
  const st = centerStage(i);
  if (!st) return i.status === "in_review" ? reviewText(i) : statusOf(i.status).label;
  if (st === "test") return `检查 · ${testName(i)}`;
  return st === "accept" ? `交付 · ${acceptStep(i)}` : CENTER_PHASES.find((p) => p.id === st).label;
}
/**
 * 验收队列的并发槽位（见 qa.ts）：测试阶段的合并前检查 / 代码层验收占「不开浏览器」的槽位，
 * 合并后的页面验收占浏览器槽位。在任务中心对应的列头显示占用，点开去改上限
 */
function slotChip(kind) {
  const S = qa.settings();
  const live = qa.runs().filter((r) => r.status === "running");
  const queued = qa.runs().filter((r) => r.status === "queued");
  const isB = (r) => (r.status === "running" ? !!r.browser : r.web !== false && r.env !== "CI" && !isCheck(r));
  const mine = (r) => (kind === "browser" ? isB(r) : !isB(r));
  const used = live.filter(mine).length;
  const cap = kind === "browser" ? (S.browser === "local" ? 1 : S.maxParallel) : S.schedule === "serial" ? 1 : (S.ciParallel ?? S.maxParallel);
  const wait = queued.filter(mine).length;
  const name = kind === "browser" ? "浏览器槽位" : "测试槽位";
  return h("a", { class: "slot-chip" + (used >= cap ? " full" : ""), style: "margin-left:auto",
      title: `${name}：占用 ${used} / 上限 ${cap}${wait ? `，${wait} 个在排队` : ""}\n${kind === "browser" ? "合并后的页面验收要开浏览器，占这个槽位" : "合并前检查、不开浏览器的代码层验收占这个槽位"}\n点击修改上限`,
      onclick: (e) => { e.stopPropagation(); tq.view = "settings"; showView("testing"); } },
    h("span", { class: "muted" }, kind === "browser" ? "浏览器" : "槽位"), h("b", {}, `${used}/${cap}`), wait ? h("span", { class: "muted" }, `· 排队 ${wait}`) : null);
}
function phaseBoard(all, res = {}) {
  const order = (p) => (p === 0 ? 5 : p);
  return h("div", { class: "qboard" }, CENTER_PHASES.map((ph) => {
    const hot = (i) => (i.labels.includes("hotfix") ? 0 : 1);
    const items = all.filter((i) => centerStage(i) === ph.id).sort((a, b) => prioOrder(a.priority) - prioOrder(b.priority) || hot(a) - hot(b) || b.updatedAt.localeCompare(a.updatedAt));
    return h("div", { class: "bcol qcol" },
      h("div", { class: "bcol-head", title: ph.id === "test" ? "本地交付：合并前检查（只看代码）；走 PR：交付验收。没通过退回执行修复" : ph.id === "accept" ? "评审 → 合并进 dev → 页面验收，详见「验收」板块" : "" }, h("span", { class: "qdot q-" + (ph.id === "accept" ? "review" : ph.id) }), h("span", {}, ph.label), h("span", { class: "count" }, items.length),
        ph.id === "test" || ph.id === "accept" ? slotChip(ph.id === "test" ? "code" : "browser")
          : ph.id === "do" && res.cap ? h("a", { class: "slot-chip" + (res.busyIssues >= res.cap ? " full" : ""), style: "margin-left:auto",
              title: `工作项槽位：同时有运行在跑的工作项 ${res.busyIssues} / 上限 ${res.cap}${res.waitSlot ? `，${res.waitSlot} 个在待办里等名额` : ""}\n点击修改上限`,
              onclick: (e) => { e.stopPropagation(); sg.tab = "capacity"; showView("settings"); } },
              h("span", { class: "muted" }, "槽位"), h("b", {}, `${res.busyIssues}/${res.cap}`), res.waitSlot ? h("span", { class: "muted" }, `等 ${res.waitSlot}`) : null) : null),
      h("div", { class: "bcol-body" }, items.length ? items.map((i) => {
        const cur = i.phases.filter((r) => r.result === "active").at(-1);
        const fixes = i.phases.filter((r) => r.cycle === i.cycle && r.phase === "test" && r.result === "fail").length;
        const prevFail = i.phases.filter((r) => r.cycle === i.cycle - 1 && r.result === "fail").at(-1);
        return h("div", { class: "icard running", onclick: () => { location.hash = "#issue=" + i.key; } },
          h("div", { class: "icard-top" }, pbadge({ key: i.projectKey }), h("span", { class: "ikey" }, i.key),
            prio(i.priority), i.labels.includes("hotfix") ? h("span", { class: "label hot" }, "⚡ HOTFIX") : null,
            h("span", { style: "margin-left:auto" }, avatar(i.assignee))),
          h("div", { class: "ititle" }, i.title),
          h("div", { class: "imeta" },
            i.cycle > 1 ? h("span", { class: "cycle-tag warn", title: prevFail ? `上轮${phaseLabel(prevFail.phase)}未通过：${prevFail.note}` : "" }, `第 ${i.cycle} 轮`) : null,
            fixes ? h("span", { class: "cycle-tag warn", title: `本轮${testName(i)}未通过、退回执行修复的次数` }, `${testName(i)}退回 ${fixes} 次`) : null,
            typeof auto !== "undefined" && auto.stuck(i.key) ? h("span", { class: "cycle-tag warn", style: "color:var(--failed)" }, `⚠ 哨兵处理中（${auto.stuck(i.key).level} 次）`) : null,
            cur ? h("span", { class: "muted", style: "font-size:11.5px;margin-left:auto" }, `本阶段 ${ago(cur.startedAt).replace("前", "")}`) : null),
          miniSteps(i));
      }) : h("div", { class: "bcol-empty" }, "空闲")));
  }));
}
