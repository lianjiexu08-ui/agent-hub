import { opsOnlyReason } from "./scan-policy.ts";
import type { HumanBlockKind, Issue } from "./model.ts";

export interface HumanBlockPresentation {
  kind: HumanBlockKind;
  summary: string;
}

const compact = (text: string, max = 160) => {
  const clean = text.replace(/[`*_#>]/g, "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/**
 * 人工事项的展示分类。新记录可显式保存 kind；旧记录只做只读推断，不批量改库。
 * 这是展示投影，不改变工作项的真实生命周期，也不写回远端状态。
 */
export function presentHumanBlock(i: Pick<Issue, "title" | "description" | "humanBlock">): HumanBlockPresentation | null {
  const block = i.humanBlock;
  if (!block) return null;
  const ops = opsOnlyReason(`${i.title}\n${block.reason}`, i.description);
  if (block.kind === "ops" || ops) return { kind: "ops", summary: ops ?? "需要本人在外部平台完成操作" };
  if (block.kind === "clarify") return { kind: "clarify", summary: block.summary?.trim() || compact(block.reason) };
  if (block.kind === "platform") return { kind: "platform", summary: block.summary?.trim() || compact(block.reason) };
  if (block.kind === "authorize") return { kind: "authorize", summary: block.summary?.trim() || compact(block.reason) };
  if (block.kind === "action") return { kind: "action", summary: block.summary?.trim() || "评审或交付未收口；打开查看具体修改项与可用动作" };

  // 兼容旧数据：优先识别明确的平台故障，再识别授权和需求问题，顺序避免把“授权修复平台”误当需求。
  if (/spawn\s+E2BIG|MAX_ARG_STRLEN|Hub\s*维护者|测试\s*Runner|运行诊断|cache_control/i.test(block.reason))
    return { kind: "platform", summary: /E2BIG|MAX_ARG_STRLEN/i.test(block.reason) ? "平台故障：CLI 参数超过系统上限，修复 Hub 后重试" : "平台或验证环境需要处理；打开查看运行诊断与证据" };
  if (/授权|批准|本人|数据方|迁移.*(?:批准|确认)|预算/i.test(block.reason))
    return { kind: "authorize", summary: compact(block.reason) };
  if (/请选择|请提供|请确认|需要确认|产品决策|需求.*(?:不清|补充)|补充.*(?:需求|设计)|口径.*(?:未定|确认)/i.test(block.reason))
    return { kind: "clarify", summary: compact(block.reason) };
  return { kind: "action", summary: "评审或交付未收口；打开查看具体修改项与可用动作" };
}
