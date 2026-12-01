// ======================= 工作项 =======================
const IS = {
  statuses: [
    { id: "backlog", label: "待规划", icon: "◌" },
    { id: "todo", label: "待办", icon: "○" },
    { id: "in_progress", label: "进行中", icon: "◐" },
    { id: "in_review", label: "待审核", icon: "◉" },
    { id: "done", label: "完成", icon: "●" },
    { id: "canceled", label: "已取消", icon: "⊘" },
  ],
  priorities: ["无优先级", "紧急", "高", "中", "低"],
};
/**
 * 单会话流程：需求理解、计划、执行、测试、自查都在智能体的一个会话里完成，Hub 这边只有「执行」和「检查」两段。
 * 检查不通过回到执行修复；连续 3 次不过开新一轮，最多 3 轮。需求理解 / 计划 / 评审只出现在旧流程留下的记录里
 */
const PHASES = [
  { id: "understand", label: "需求理解" },
  { id: "plan", label: "计划" },
  { id: "do", label: "执行" },
  { id: "test", label: "检查" },
  { id: "review", label: "评审" },
];
const MAX_CYCLES = 3;
const MAX_FIXES = 3; // 同一轮内检查不通过最多修复次数，超过则开新一轮
const phaseLabel = (id) => PHASES.find((p) => p.id === id)?.label ?? id;
const statusOf = (id) => IS.statuses.find((s) => s.id === id) ?? { id, label: id, icon: "?" };
const ME = "我";
/** 0 无 · 1 紧急 · 2 高 · 3 中 · 4 低；调度与展示统一按 rank 升序 */
const prioOrder = (p) => (p >= 1 && p <= 4 ? p : 5);

/**
 * 模拟后端：规则与后端设计一致——
 * 有负责人且进入「待办」即自动执行 → 进行中；完成后结果写成评论 → 待审核；失败/停止 → 退回待办。
 * 接入真实后端时，把 issuesApi 换成调用 /issues 接口的实现即可（方法签名保持一致）。
 */
