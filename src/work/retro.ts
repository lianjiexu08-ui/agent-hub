/**
 * 每周复盘：返工原因归类，起草技能修改，人批准后生效
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */
import { byPriority } from "../priority.ts";
import { pickDevRole } from "../roles.ts";
import { parseRetro, retroPrompt, SKILL_MAX, type Retro, type ReworkEvent } from "../retro.ts";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { WorkRecycle } from "./recycle.ts";

import { type Issue, type Lead, ME, STATUS_LABEL, TERMINAL, modelLabel, now, WorkError } from "./core.ts";
export abstract class WorkRetro extends WorkRecycle {
  /**
   * 从一次失败的经历里学习（参考 Hindsight 的 retain → observation）：
   * 不把这次的原文塞进项目知识（只对这张单有用，还会让之后每个任务的提示越来越长），
   * 而是让负责人归纳成「下次同类工作该怎么做」的一条经验：与已有经验同一类就合并、记下证据；
   * 只和这张单的具体需求有关、没有可推广的做法时不记。
   */
  // ======================= 每周复盘：返工原因 → 技能修改（人批准后生效） =======================
  retros(projectId?: string): Retro[] { return this.store.docList<Retro>("retros").filter((r) => !projectId || r.projectId === projectId).sort((a, b) => b.at.localeCompare(a.at)); }
  /** since 以来这个项目的返工记录：测试 / 评审未通过、资深评审退回、视觉评审退回、CI 或本地验证未通过 */
  reworkEvents(projectId: string, since: string): ReworkEvent[] {
    const out: ReworkEvent[] = [];
    for (const i of this.issues().filter((x) => x.projectId === projectId)) {
      const key = this.key(i);
      const runs = this.runsOf(i.id);
      const modelAt = (at: string) => { const t = runs.filter((r) => r.createdAt <= at).at(-1); return t ? modelLabel(t) : null; };
      const agentAt = (at: string) => runs.filter((r) => r.createdAt <= at).at(-1)?.agent ?? i.assignee;
      for (const r of i.phases) {
        if (r.result !== "fail" || !r.endedAt || r.endedAt < since || (r.phase !== "test" && r.phase !== "review")) continue;
        if (r.note === "验收前的本地验证未通过") continue; // 由下面的留言计入，留言里有失败输出
        const tf = r.qaRun ? this.qa?.failureReport?.(r.qaRun) : "";
        out.push({ key, kind: r.phase === "test" ? "检查未通过" : "评审未通过", agent: agentAt(r.endedAt), model: modelAt(r.endedAt), at: r.endedAt, reason: (tf || r.note).slice(0, 1500) });
      }
      for (const c of this.comments(i.id)) {
        if (c.createdAt < since) continue;
        const kind = /^🔍 资深评审：需要修改/.test(c.body) ? "资深评审退回" : /^🎨 视觉评审：需要修改/.test(c.body) ? "视觉评审退回"
          : /❌ 本地验证未通过/.test(c.body) ? "本地验证未通过" : /❌ CI 未通过/.test(c.body) ? "CI 未通过" : null;
        if (kind) out.push({ key, kind, agent: agentAt(c.createdAt), model: modelAt(c.createdAt), at: c.createdAt, reason: c.body.slice(0, 1500) });
      }
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  }
  /** 对一个项目做一次复盘：没有返工就跳过（不调模型）；否则交给负责人归类并起草技能修改 */
  async runRetro(projectId: string, opts: { days?: number } = {}): Promise<Retro> {
    const p = this.proj(projectId);
    if (!p) throw new WorkError("项目不存在");
    const L = p.lead.mode !== "off" ? p.lead : null;
    const last = this.retros(projectId).find((r) => r.status === "done" || r.status === "skipped");
    const since = opts.days ? new Date(Date.now() - opts.days * 86400_000).toISOString() : last?.at ?? new Date(Date.now() - 7 * 86400_000).toISOString();
    const events = this.reworkEvents(projectId, since);
    const r: Retro = { id: "rt_" + this.store.nextSeq("retro"), projectId, at: now(), since, events: events.length, status: "running", summary: "", categories: [], proposals: [], followUp: [] };
    const put = () => { this.store.docPut("retros", r.id, r); this.emit("retro"); };
    if (!events.length) { r.status = "skipped"; r.summary = `${since.slice(0, 10)} 以来没有返工，跳过`; put(); return r; }
    if (!L || !this.store.getAgent(L.agent)) { r.status = "failed"; r.error = "项目没有启用负责人，无法复盘"; put(); return r; }
    put();
    const agents = [...new Set(events.map((e) => e.agent).filter((x): x is string => !!x))];
    const skillIds = [...new Set(agents.flatMap((a) => this.store.getAgent(a)?.skills ?? []))];
    const skills = skillIds.map((id) => this.settings.skill(id)).filter((s): s is NonNullable<typeof s> => !!s)
      .map((s) => ({ id: s.id, name: s.name, instructions: s.instructions, agents: agents.filter((a) => this.store.getAgent(a)?.skills?.includes(s.id)) }));
    const previous = this.retros(projectId).filter((x) => x.id !== r.id).flatMap((x) => x.proposals.filter((pp) => pp.status === "approved").map((pp) => ({ category: pp.category, skill: pp.skill, at: pp.decidedAt ?? x.at }))).slice(0, 10);
    const input = retroPrompt({ project: p.name, since, events, skills, previous });
    const res = await this.runtime.callAgent(L.agent, input, { timeoutMs: 30 * 60_000, priority: 4 }).catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message }));
    const parsed = res.status === "completed" ? parseRetro(res.result ?? "") : null;
    if (!parsed) { r.status = "failed"; r.error = res.status !== "completed" ? `负责人运行失败：${(res as { error?: string }).error ?? res.status}` : "负责人的回复里没有可解析的 json 结果"; put(); return r; }
    Object.assign(r, parsed, { status: "done" });
    // 改动前的原文以当前技能为准（模型抄的可能不完整）；不存在的技能只能是新建
    for (const pp of r.proposals) {
      const cur = this.settings.skill(pp.skill);
      if (!cur) pp.isNew = true;
      if (cur && !pp.isNew) pp.before = cur.instructions;
    }
    put();
    if (r.proposals.length) this.notify.push("review", `${p.name} 复盘：${r.proposals.length} 条技能修改待你批准`, r.summary.slice(0, 200), null);
    this.leadLog(p, `复盘：${events.length} 条返工，归为 ${r.categories.length} 类，起草了 ${r.proposals.length} 条技能修改`);
    return r;
  }
  /** 批准或驳回一条技能修改；批准时可以带上人改过的正文 */
  decideProposal(retroId: string, proposalId: string, approve: boolean, edited?: string) {
    const r = this.store.docGet<Retro>("retros", retroId);
    const pp = r?.proposals.find((x) => x.id === proposalId);
    if (!r || !pp) throw new WorkError("找不到这条修改");
    if (pp.status !== "pending") throw new WorkError("这条修改已经处理过了");
    if (approve) {
      const text = (edited ?? pp.after).trim();
      if (!text) throw new WorkError("技能正文不能为空");
      if (text.length > SKILL_MAX + 1000) throw new WorkError(`技能正文 ${text.length} 字，超过上限，请先精简`);
      const cur = this.settings.skill(pp.skill);
      const by = `复盘 ${r.at.slice(0, 10)}（${pp.category}）`;
      // 不再标记为「内置」：之后内置技能升级时不会覆盖复盘改过的内容
      this.settings.saveSkill(cur ? { ...cur, instructions: text, createdBy: by } : { id: pp.skill, name: pp.name || pp.skill, description: pp.category, instructions: text, createdBy: by, updatedAt: now() }, cur ? pp.skill : null);
      if (edited) pp.after = text;
    }
    pp.status = approve ? "approved" : "rejected";
    pp.decidedAt = now();
    pp.decidedBy = ME;
    this.store.docPut("retros", r.id, r);
    const p = this.proj(r.projectId);
    if (p) this.leadLog(p, `${approve ? "批准" : "驳回"}复盘修改：技能 ${pp.skill}（${pp.category}）`);
    this.emit("retro");
    return r;
  }

}
