/**
 * 新项目自动接入：检查仓库、试跑命令、起草项目知识、逐项采纳
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */
import { type GitHub } from "../github.ts";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { inspectDir, type Onboard, type OnboardItem } from "../onboard.ts";
import { sandboxAvailable, sandboxProfile, writablePaths } from "../sandbox.ts";
import { WorkGoals } from "./goals.ts";

import { baseOf, deliveryOf, now, WorkError } from "./core.ts";
export abstract class WorkOnboard extends WorkGoals {
  // ======================= 新项目自动接入：检查仓库，给出配置初稿 =======================
  onboardOf(projectId: string) { return this.store.docGet<Onboard>("onboard", projectId) ?? null; }
  protected putOnboard(o: Onboard) { this.store.docPut("onboard", o.projectId, o); this.emit("project"); }
  /** 静态检查：识别技术栈、候选命令、受保护路径、CI 情况（不调模型、不执行仓库里的命令） */
  async inspectRepo(projectId: string): Promise<Onboard> {
    const p = this.proj(projectId);
    if (!p?.repo) throw new WorkError("项目还没有绑定仓库");
    const dir = await this.workspace.prepare(p, "ONBOARD");
    const r = inspectDir(dir);
    let ci: Onboard["ci"] = null;
    if (this.github.available()) ci = { workflows: await this.github.hasWorkflows(p.repo.fullName).catch(() => false), lastConclusion: await this.github.lastRunConclusion(p.repo.fullName, baseOf(p)).catch(() => null) };
    const old = this.onboardOf(projectId);
    const keep = (it: OnboardItem) => old?.items.find((x) => x.kind === it.kind && x.value === it.value && x.status !== "pending")?.status ?? "pending";
    const items: OnboardItem[] = [];
    const guard = this.settings.guard();
    for (const pp of r.paths) if (!guard.protectedPaths.includes(pp.glob)) items.push({ id: `path:${pp.glob}`, kind: "path", label: `受保护路径 ${pp.glob}`, value: pp.glob, why: pp.why, status: "pending" });
    if (r.files.includes("scripts/preview.sh") && !p.env?.previewCmd) items.push({ id: "previewCmd", kind: "previewCmd", label: "本地预览命令 scripts/preview.sh", value: "scripts/preview.sh", why: "仓库里有 scripts/preview.sh", status: "pending" });
    const o: Onboard = { id: projectId, projectId, at: now(), status: "inspected", stack: r.stack, parts: r.parts, commands: r.commands, items: items.map((x) => ({ ...x, status: keep(x) })), problems: r.problems, ci };
    if (ci && !ci.workflows) o.problems.push("仓库没有配置 GitHub Actions：合并门禁只能用本地验证");
    else if (ci?.lastConclusion && ci.lastConclusion !== "success") o.problems.push(`基线分支上最近一次 CI 的结论是 ${ci.lastConclusion}`);
    this.putOnboard(o);
    return o;
  }
  /** 试跑候选命令：在接入用的工作目录里依次执行（写入隔离下），记录成败和耗时，总时长 15 分钟 */
  async trialOnboard(projectId: string, opts: { budgetMs?: number } = {}): Promise<Onboard> {
    return this.withDir(projectId, "ONBOARD", () => this.trialOnboardIn(projectId, opts));
  }
  protected async trialOnboardIn(projectId: string, opts: { budgetMs?: number } = {}): Promise<Onboard> {
    const p = this.proj(projectId);
    const o = this.onboardOf(projectId) ?? await this.inspectRepo(projectId);
    if (!p?.repo) throw new WorkError("项目还没有绑定仓库");
    if (o.status === "trying") throw new WorkError("正在试跑");
    const dir = await this.workspace.prepare(p, "ONBOARD");
    o.status = "trying"; this.putOnboard(o);
    // 仓库里的安装脚本可能执行任意代码：能用沙箱就在写入隔离下跑
    let wrap = (c: string) => c;
    if (sandboxAvailable()) {
      const f = join(this.workspace.root, "tmp", `onboard-${projectId}.sb`);
      mkdirSync(join(f, ".."), { recursive: true });
      writeFileSync(f, sandboxProfile(writablePaths({ cwd: dir, extra: this.settings.guard().writeAllow ?? [] })));
      wrap = (c) => `/usr/bin/sandbox-exec -f ${JSON.stringify(f)} /bin/sh -c ${JSON.stringify(c)}`;
    }
    const budget = opts.budgetMs ?? 15 * 60_000;
    const t0 = Date.now();
    let installFailed = false;
    for (const c of o.commands) {
      const left = budget - (Date.now() - t0);
      if (left < 5000) { c.skipped = "试跑总时长用完"; continue; }
      if (installFailed && c.kind === "check") { c.skipped = "安装依赖失败，没有继续"; continue; }
      const s = Date.now();
      const r = await this.workspace.runIn(dir, wrap(c.cmd), Math.min(left, 10 * 60_000), { CI: "true" });
      Object.assign(c, { ok: r.ok, secs: Math.round((Date.now() - s) / 1000), tail: r.ok ? "" : r.output.slice(-1500), skipped: undefined });
      if (!r.ok && c.kind === "install") installFailed = true;
      this.putOnboard(o);
    }
    const okCmds = o.commands.filter((c) => c.ok).map((c) => c.cmd);
    const hasCheck = o.commands.some((c) => c.ok && c.kind === "check");
    o.items = o.items.filter((x) => x.kind !== "testCmd" && x.kind !== "ci");
    if (hasCheck) {
      const testCmd = okCmds.join(" && ");
      const secs = o.commands.filter((c) => c.ok).reduce((n, c) => n + (c.secs ?? 0), 0);
      o.items.unshift({ id: "testCmd", kind: "testCmd", label: `本地验证命令：${testCmd}`, value: testCmd, why: `试跑全部通过，合计约 ${secs} 秒`, status: deliveryOf(p).testCmd === testCmd ? "applied" : "pending" });
      const ci = o.ci?.workflows && o.ci.lastConclusion === "success" ? "github" : "local";
      o.items.splice(1, 0, { id: "ci", kind: "ci", label: ci === "github" ? "测试门禁：GitHub CI" : "测试门禁：只用本地验证", value: ci, why: ci === "github" ? "仓库有 GitHub Actions，且基线分支最近一次通过" : o.ci?.workflows ? "仓库有 GitHub Actions，但最近一次没有通过（或查不到）" : "仓库没有配置 GitHub Actions", status: (deliveryOf(p).ci ?? "github") === ci && !!deliveryOf(p).testCmd ? "applied" : "pending" });
    }
    const bad = o.commands.filter((c) => c.ok === false);
    o.problems = o.problems.filter((x) => !/^试跑失败/.test(x));
    for (const c of bad) o.problems.push(`试跑失败：\`${c.cmd}\`（${c.secs} 秒）`);
    o.status = "tried";
    this.putOnboard(o);
    return o;
  }
  /** 项目知识初稿：交给负责人（没有就用 architect）读仓库后写 3 到 8 条 */
  async draftKnowledge(projectId: string): Promise<Onboard> {
    return this.withDir(projectId, "ONBOARD", () => this.draftKnowledgeIn(projectId));
  }
  protected async draftKnowledgeIn(projectId: string): Promise<Onboard> {
    const p = this.proj(projectId);
    const o = this.onboardOf(projectId) ?? await this.inspectRepo(projectId);
    if (!p?.repo) throw new WorkError("项目还没有绑定仓库");
    const who = p.lead.mode !== "off" && this.store.getAgent(p.lead.agent) ? p.lead.agent : this.store.getAgent("architect") ? "architect" : null;
    if (!who) throw new WorkError("没有可以撰写项目知识的智能体（需要项目负责人或 architect）");
    const dir = this.workspace.dir(p, "ONBOARD");
    const readme = (() => { for (const f of ["README.md", "readme.md", "README"]) { try { return readFileSync(join(dir, f), "utf8").slice(0, 4000); } catch { /* 没有 */ } } return ""; })();
    const existing = this.settings.knowledge(projectId).map((k) => `- [${k.kind}] ${k.text}`).join("\n");
    const input = [
      `你在帮项目「${p.name}」（仓库 ${p.repo.fullName}）写项目知识：之后每个智能体做这个项目的工作项时都会读到。代码在 ${dir}，可以读文件、列目录，**不要修改任何文件，不要运行安装或构建命令**。`,
      `已识别的技术栈：${o.stack.join("、") || "（未识别）"}`,
      `候选的验证命令：${o.commands.map((c) => c.cmd).join("；") || "（无）"}`,
      readme ? `README 开头：\n${readme}` : "仓库没有 README。",
      existing ? `已有的项目知识（不要重复）：\n${existing}` : "",
      "写 3 到 8 条，每条一两句话，只写读代码能确认的事实和约定：技术栈与版本、目录结构（什么东西放在哪）、命名和代码风格、测试怎么写放在哪怎么跑、本地怎么启动、容易踩的坑。不要写空话（如「代码要清晰」）。",
      '最后输出一个 ```json 代码块：{"items":[{"kind":"约定|架构|测试|坑","text":"……"}]}',
    ].filter(Boolean).join("\n\n");
    const r = await this.runtime.callAgent(who, input, { timeoutMs: 20 * 60_000, priority: 3 }).catch((e) => ({ status: "failed", result: null as string | null, error: (e as Error).message }));
    const raw = [...(r.result ?? "").matchAll(/```json\s*([\s\S]*?)```/g)].at(-1)?.[1];
    let got: { kind: string; text: string }[] = [];
    try { got = (JSON.parse(raw ?? "{}").items ?? []).filter((x: { text?: string }) => typeof x?.text === "string" && x.text.trim()).slice(0, 8); } catch { /* 解析失败 */ }
    if (!got.length) throw new WorkError(r.status === "completed" ? "没有拿到可用的项目知识初稿" : `撰写失败：${(r as { error?: string }).error ?? r.status}`);
    o.items = [...o.items.filter((x) => x.kind !== "knowledge" || x.status !== "pending"), ...got.map((k, n) => ({ id: `k${Date.now()}-${n}`, kind: "knowledge" as const, label: `项目知识 [${k.kind || "约定"}]`, value: `${k.kind || "约定"}|${k.text.trim()}`, why: `由 ${who} 读仓库后撰写`, status: "pending" as const }))];
    this.putOnboard(o);
    return o;
  }
  /** 采纳或忽略一项建议；采纳时可以带上人改过的值 */
  applyOnboard(projectId: string, itemId: string, apply: boolean, edited?: string) {
    const o = this.onboardOf(projectId);
    const it = o?.items.find((x) => x.id === itemId);
    const p = this.proj(projectId);
    if (!o || !it || !p) throw new WorkError("找不到这项建议");
    if (apply) {
      const v = (edited ?? it.value).trim();
      if (it.kind === "testCmd") { p.delivery = { ...deliveryOf(p), testCmd: v }; this.saveProj(p); }
      if (it.kind === "ci") { p.delivery = { ...deliveryOf(p), ci: v === "local" ? "local" : "github" }; this.saveProj(p); }
      if (it.kind === "previewCmd") { p.env = { ...(p.env ?? { baseUrl: "", preview: "", accounts: [] }), previewCmd: v }; this.saveProj(p); }
      if (it.kind === "path") { const g = this.settings.guard(); if (!g.protectedPaths.includes(v)) this.settings.patch({ guard: { ...g, protectedPaths: [...g.protectedPaths, v] } }); }
      if (it.kind === "knowledge") { const [kind, ...t] = v.split("|"); this.settings.addKnowledge(projectId, kind || "约定", t.join("|") || v, "自动接入"); }
      if (edited) it.value = v;
    }
    it.status = apply ? "applied" : "ignored";
    this.putOnboard(o);
    return o;
  }
}
