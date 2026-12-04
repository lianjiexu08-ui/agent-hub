/** Low water starts a replenishment pass; target and inspection budget independently stop it. */
export const SCAN_QUEUE_RETRY_MS = 60_000;
export const SCAN_ROUND_MAX = 10;
export const DEFAULT_FLOW_SCAN = Object.freeze({ on: true, runLow: 15, runTarget: 20, todoMax: 10, readyLow: 5, readyTarget: 8, backlogMax: 8 });
export type FlowScanPolicy = { on: boolean; runLow: number; runTarget: number; todoMax: number; readyLow: number; readyTarget: number; backlogMax: number };
/**
 * 纯人工运维动作：轮换 / 吊销密钥、浏览器授权、上线后再验证。
 * 这些智能体做不了（要本人点授权页、要动线上环境），进开发流水线只会空转——只标记，不改状态、不派单。
 */
const OPS_ONLY_PATTERNS: [RegExp, string][] = [
  [/轮换\s*(?:GitHub\s*)?token|token\s*轮换|吊销\s*(?:旧\s*)?token/i, "轮换 / 吊销密钥要本人在外部平台完成"],
  [/浏览器授权|重新授权|本人完成.*授权|点.*授权页/i, "需要本人完成第三方浏览器授权"],
  [/部署到线上(?:再|后)(?:测|验证)|上线后(?:再|重新)(?:测|验证)|发布到线上再验证/i, "要部署到线上后才能验证"],
];
export function opsOnlyReason(title: string, description = ""): string | null {
  const text = `${title}\n${String(description).slice(0, 3000)}`;
  for (const [re, why] of OPS_ONLY_PATTERNS) if (re.test(text)) return why;
  return null;
}
/**
 * 门禁命令只能变严：新命令必须按顺序完整保留旧的每一步检查（按 && / || / ; 拆分后逐段比对），只允许追加。
 * 返回 null 表示可以写；否则返回拒绝原因。这样智能体可以给门禁补类型检查，但不能把门禁改宽松。
 */
export function tightenTestCmd(oldCmd: string | undefined, nextCmd: string | undefined): string | null {
  const seq = (c?: string) => String(c ?? "").split(/&&|\|\||;/).map((x) => x.trim().replace(/\s+/g, " ")).filter(Boolean);
  const before = seq(oldCmd), after = seq(nextCmd);
  if (!before.length) return null;
  if (!after.length) return "新的验证命令为空，等于删掉现有门禁";
  let from = 0;
  for (const step of before) {
    const k = after.indexOf(step, from);
    if (k < 0) return `新的验证命令缺少现有的一步「${step}」，只能追加检查，不能删减或放宽`;
    from = k + 1;
  }
  return null;
}
/**
 * 护栏是不是「同一提交没有新修复」：这句话本身就等价于「退回也产不出新提交」，
 * 所以这种单不能再给「退回」，否则只是把同一份代码重新排一遍队列。
 */
export function guardNoNewFix(guard?: string | null): boolean {
  return /同一提交和需求没有新的修复可复核/.test(String(guard ?? ""));
}
export function scanPolicy(p?: Partial<FlowScanPolicy>): FlowScanPolicy {
  const v = { ...DEFAULT_FLOW_SCAN, ...p };
  if (typeof v.on !== 'boolean' || [v.runLow,v.runTarget,v.todoMax,v.readyLow,v.readyTarget,v.backlogMax].some(n=>!Number.isSafeInteger(n) || n < 1 || n > 100)) throw Error('自动扫描的数量必须是 1–100 的整数');
  if (v.runLow > v.runTarget || v.readyLow > v.readyTarget) throw Error('启动阈值不能高于停止目标');
  return v;
}
