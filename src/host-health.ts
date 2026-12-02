import { availableParallelism, freemem, hostname, loadavg, platform, totalmem, uptime } from "node:os";
import { memAvailableMb } from "./reaper.ts";

export interface MemoryPolicy { maxUsedPercent: number; minAvailableMb: number }
export const DEFAULT_MEMORY: MemoryPolicy = { maxUsedPercent: 90, minAvailableMb: 4096 };
export function validateMemory(p: MemoryPolicy) {
  if (!p || !Number.isInteger(p.maxUsedPercent) || p.maxUsedPercent < 1 || p.maxUsedPercent > 100 || !Number.isSafeInteger(p.minAvailableMb) || p.minAvailableMb < 0) throw new Error("内存使用率阈值须为 1–100 的整数，最低可用 MiB 须为非负整数");
  return { maxUsedPercent: p.maxUsedPercent, minAvailableMb: p.minAvailableMb };
}
export function memoryState(totalMb: number, availableMb: number, policy: MemoryPolicy) {
  const usedPercent = 100 * (1 - Math.min(totalMb, availableMb) / totalMb);
  const reason = availableMb < policy.minAvailableMb ? `可用内存不足：${availableMb} MiB，最低保留 ${policy.minAvailableMb} MiB` : usedPercent >= policy.maxUsedPercent ? `内存使用率 ${usedPercent.toFixed(1)}%，达到 ${policy.maxUsedPercent}% 阈值` : null;
  return { totalMb, availableMb, usedPercent, reason };
}
export function machineMemory() {
  const mb = (n: number) => Math.floor(n / 2 ** 20);
  const hostTotal = mb(totalmem()), hostAvailable = memAvailableMb() ?? mb(freemem());
  const limit = mb(process.constrainedMemory() || 0);
  return limit > 0 && limit < hostTotal ? { totalMb: limit, availableMb: Math.min(limit, hostAvailable, mb(process.availableMemory())), scope: "容器限额" } : { totalMb: hostTotal, availableMb: hostAvailable, scope: "主机" };
}
export function hostHealth(policy: MemoryPolicy) {
  const m = machineMemory();
  return { at: new Date().toISOString(), host: hostname(), platform: platform(), cores: availableParallelism(), uptime: uptime(), load: loadavg(), rssMb: Math.round(process.memoryUsage.rss() / 2 ** 20), scope: m.scope, memory: memoryState(m.totalMb, m.availableMb, policy), policy };
}

/** 占着槽位的一次运行：谁、在做什么、为哪张单、从什么时候开始 */
export interface LaneRun { id: string; agent: string; model: string | null; what: string; issue: string | null; title: string | null; since: string }
/** 一条并发通道：某个底座（或底座下的某个厂商）同时能跑几个、现在跑了几个 */
export interface Lane { key: string; label: string; limit: number | null; /** 占着位置在跑的 */ running: number; /** 已开始但在等这条通道的位置 */ waiting: number; agents: Record<string, number>; runs: LaneRun[] }
/**
 * 智能体的并发占用：按设置里的上限分通道（pi 按厂商分、其余按底座），只列用得到的通道和此刻有运行的通道。
 * runs：正在运行的任务（底座、模型、智能体）；used：设置里引用到的底座 / 模型（智能体、兜底、小单、升级）
 */
export function agentLanes(runtimes: Record<string, { template?: string; max?: number; providers?: Record<string, number> }>, runs: (LaneRun & { runtime: string | null })[], used: { runtime?: string | null; model?: string | null }[]): Lane[] {
  const provider = (m: string | null | undefined) => (m?.includes("/") ? m.split("/")[0] : "");
  const lanes = new Map<string, Lane>();
  const lane = (key: string, label: string, limit: number | null) => lanes.get(key) ?? (lanes.set(key, { key, label, limit, running: 0, waiting: 0, agents: {}, runs: [] }), lanes.get(key)!);
  const keyOf = (rt: string, m: string | null | undefined) => {
    const cfg = runtimes[rt];
    const p = provider(m);
    if (cfg?.providers && p && cfg.providers[p]) return { key: `${rt}:${p}`, label: `${rt} · ${p}`, limit: cfg.providers[p] };
    return { key: rt, label: rt === "builtin" ? "内置（直连模型 API）" : rt, limit: rt === "builtin" ? null : cfg?.max ?? null };
  };
  for (const u of used) if (u.runtime && (u.runtime === "builtin" || runtimes[u.runtime]?.template)) { const k = keyOf(u.runtime, u.model); lane(k.key, k.label, k.limit); }
  for (const r of runs) {
    const k = keyOf(r.runtime || "builtin", r.model);
    const l = lane(k.key, k.label, k.limit);
    l.running++;
    l.agents[r.agent] = (l.agents[r.agent] ?? 0) + 1;
    l.runs.push({ id: r.id, agent: r.agent, model: r.model, what: r.what, issue: r.issue, title: r.title, since: r.since });
  }
  for (const l of lanes.values()) l.runs.sort((a, b) => a.since.localeCompare(b.since));
  // 任务状态是「运行中」但超出上限的，其实在排队等这条通道的位置
  for (const l of lanes.values()) if (l.limit != null && l.running > l.limit) { l.waiting = l.running - l.limit; l.running = l.limit; }
  return [...lanes.values()].sort((a, b) => Number(a.key === "builtin") - Number(b.key === "builtin") || (b.limit ?? 0) - (a.limit ?? 0));
}

/** 从运行的来源和输入看它在做什么（给人看的一个词） */
export function runPurpose(source: string, input: string): string {
  if (source === "issue") return /^（运行被中断了|接着上次|请接着做/.test(input) ? "开发（续跑）" : /开始第 \d+ 轮|上一轮/.test(input) ? "开发（返工）" : "开发";
  if (source === "qa") return "页面验收";
  if (/资深评审|做一次全面的|合并前唯一的独立检查/.test(input)) return "合并前评审";
  if (/停住了|由你决定下一步/.test(input)) return "负责人代为决定";
  if (/沉淀团队经验/.test(input)) return "负责人沉淀经验";
  if (/验收完成|最终验收/.test(input)) return "负责人验收";
  if (/待规划/.test(input)) return "扫描待规划";
  if (/例行巡检/.test(input)) return "负责人巡检";
  if (/拆单|拆成工作项/.test(input)) return "拆单";
  return "临时调用";
}
