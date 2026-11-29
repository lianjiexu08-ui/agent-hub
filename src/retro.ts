/**
 * 每周复盘（issue #10）：把一段时间内的返工原因归类，重复出现的起草成技能修改，交人批准后生效。
 * 这里只放纯函数（提示词、解析）；收集素材、调用负责人、保存与批准在 Work 里。
 */
export interface ReworkEvent {
  key: string;
  /** 测试未通过 / 评审未通过 / CI 未通过 / 资深评审退回 / 视觉评审退回 / 本地验证未通过 */
  kind: string;
  agent: string | null;
  model: string | null;
  at: string;
  reason: string;
}
export interface RetroProposal {
  id: string;
  /** 要修改的技能标识；新建技能时是建议的标识 */
  skill: string;
  isNew: boolean;
  name?: string;
  category: string;
  reason: string;
  before: string;
  after: string;
  status: "pending" | "approved" | "rejected";
  decidedAt?: string;
  decidedBy?: string;
}
export interface Retro {
  id: string;
  projectId: string;
  at: string;
  since: string;
  events: number;
  status: "running" | "done" | "failed" | "skipped";
  summary: string;
  categories: { name: string; count: number; keys: string[]; agents: string[]; models: string[]; skillFit: boolean; note: string }[];
  proposals: RetroProposal[];
  /** 上次批准的修改针对的类别，这次还出现了几次 */
  followUp: { category: string; count: number }[];
  error?: string;
}

/** 技能正文的长度上限：超过时复盘应当提出精简，而不是继续追加 */
export const SKILL_MAX = 6000;

export function retroPrompt(o: {
  project: string; since: string; events: ReworkEvent[];
  skills: { id: string; name: string; instructions: string; agents: string[] }[];
  previous: { category: string; skill: string; at: string }[];
}): string {
  const shown = o.events.slice(-80);
  const ev = shown.map((e, n) => `${n + 1}. [${e.kind}] ${e.key} · ${e.agent ?? "?"}${e.model ? ` · ${e.model}` : ""} · ${e.at.slice(0, 10)}\n   ${e.reason.replace(/\s+/g, " ").slice(0, 600)}`).join("\n");
  const sk = o.skills.map((s) => `### ${s.id}（${s.name}，挂在 ${s.agents.join("、") || "无"}，${s.instructions.length} 字）\n${s.instructions.slice(0, SKILL_MAX + 500)}`).join("\n\n");
  return [
    `你是项目「${o.project}」的负责人，在做每周复盘。下面是 ${o.since.slice(0, 10)} 以来所有的返工记录（共 ${o.events.length} 条），以及相关智能体当前挂载的技能全文。`,
    `## 返工记录${shown.length < o.events.length ? `（共 ${o.events.length} 条，以下是最近的 ${shown.length} 条）` : ""}\n${ev}`,
    `## 相关技能\n${sk || "（没有挂载技能）"}`,
    o.previous.length ? `## 上次复盘已批准的修改\n${o.previous.map((p) => `- 类别「${p.category}」→ 修改了技能 ${p.skill}（${p.at.slice(0, 10)}）`).join("\n")}\n请在 followUp 里写明这些类别这次又出现了几次。` : "",
    `## 要求
1. 把返工按原因归类。同一个根因算一类（例如「改了接口没改调用方」「没处理空数据」「没跑测试就汇报完成」）。每类写明次数、涉及的工作项、角色和模型。
2. 判断每一类适不适合用技能解决（skillFit）。需求本身不清楚、环境或额度问题、只在某个模型上出现的能力问题，不适合，在 note 里说明应该怎么处理（比如改需求模板、换模型）。
3. 只对出现 2 次及以上、且适合用技能解决的类别起草修改，最多 3 条。优先改写或合并已有条目，不要只往后追加；改后的技能正文不能超过 ${SKILL_MAX} 字，已经接近上限的要同时精简。
4. 每条修改给出：要改的技能标识 skill、是否新建 isNew（新建时给 name）、对应的类别 category、为什么这样改 reason、改动前的那一段原文 before（新建时留空）、**改后的完整技能正文** after。
5. 没有需要改的就让 proposals 为空数组，不要硬凑。`,
    "最后输出一个 ```json 代码块，格式：",
    '```json\n{"summary":"两三句话的结论","categories":[{"name":"","count":0,"keys":[],"agents":[],"models":[],"skillFit":true,"note":""}],"proposals":[{"skill":"","isNew":false,"name":"","category":"","reason":"","before":"","after":""}],"followUp":[{"category":"","count":0}]}\n```',
  ].filter(Boolean).join("\n\n");
}

/** 从负责人的回复里取出最后一个 json 代码块 */
export function parseRetro(text: string): Pick<Retro, "summary" | "categories" | "proposals" | "followUp"> | null {
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  const raw = blocks.at(-1)?.[1];
  if (!raw) return null;
  let j: any;
  try { j = JSON.parse(raw); } catch { return null; }
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const arr = (v: unknown) => (Array.isArray(v) ? v : []);
  return {
    summary: str(j.summary),
    categories: arr(j.categories).map((c: any) => ({ name: str(c.name), count: Number(c.count) || 0, keys: arr(c.keys).map(String), agents: arr(c.agents).map(String), models: arr(c.models).map(String), skillFit: c.skillFit !== false, note: str(c.note) })),
    proposals: arr(j.proposals).slice(0, 3).filter((p: any) => str(p.skill) && str(p.after).trim()).map((p: any, n: number) => ({
      id: `p${n + 1}`, skill: str(p.skill).trim(), isNew: !!p.isNew, name: str(p.name) || undefined, category: str(p.category), reason: str(p.reason),
      before: str(p.before), after: str(p.after).slice(0, SKILL_MAX + 1000), status: "pending" as const,
    })),
    followUp: arr(j.followUp).map((f: any) => ({ category: str(f.category), count: Number(f.count) || 0 })),
  };
}
