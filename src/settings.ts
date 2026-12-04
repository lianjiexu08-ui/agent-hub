/**
 * 全局设置、技能库、项目知识、预算与安全护栏。
 * 密钥（Anthropic API Key、GitHub Token）单独存放，任何接口都只返回掩码。
 */
import Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";
import type { Store } from "./db.ts";
import { DEFAULT_MEMORY, validateMemory, type MemoryPolicy } from "./host-health.ts";
import { DEFAULT_NOTIFY, type NotifyConfig } from "./notify.ts";
import { GitHub } from "./github.ts";
import { Linear } from "./linear.ts";
import { normalizeBaseUrl, type ProviderType } from "./providers.ts";
import { probeProvider } from "./llm.ts";

export const MODELS = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", tag: "默认", desc: "综合能力强，适合大多数智能体和多步骤任务", price: "$4 / $20 每百万 tokens" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2", tag: "最强", desc: "最难的推理与长程任务；更慢、更贵", price: "$8 / $40 每百万 tokens" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", tag: "均衡", desc: "速度与能力兼顾，适合日常写作和编码", price: "$2 / $10 每百万 tokens" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", tag: "最快", desc: "简单、高频任务，成本最低", price: "$0.10 / $0.50 每百万 tokens" },
];
export const RUNTIME_TEMPLATES: Record<string, string> = {
  "claude-code": 'claude -p "{prompt}" --output-format stream-json --verbose --model {model} --append-system-prompt "{system}" --mcp-config {mcp_config} --permission-mode bypassPermissions',
  codex: 'codex exec --json -m {model} "{prompt}"',
  gemini: 'gemini -p "{prompt}" -o stream-json -m {model} --approval-mode yolo',
  pi: 'pi -p --mode json --model {model} --append-system-prompt "{system}" "{prompt}"',
  // agy 没有追加系统提示词的参数（同 codex）：{system} 不出现在模板里时由 promptWithSystem 并进 prompt
  antigravity: 'agy -p "{prompt}" --output-format stream-json --model {model} --dangerously-skip-permissions',
};

export interface Provider {
  id: string;
  /** anthropic = Anthropic Messages API（含兼容端点）；openai = OpenAI Chat Completions（含兼容端点） */
  type: ProviderType;
  name: string;
  /** 接口地址，如 https://api.deepseek.com/v1；Anthropic 官方留空或填 https://api.anthropic.com */
  baseUrl: string;
  method: "none" | "key" | "profile";
  keyHint: string | null;
  verifiedAt: string | null;
  /** 最近一次探测到的模型列表（只做参考，模型条目仍由用户选定） */
  models?: string[];
}
export interface ModelEntry { id: string; label: string; modelId: string; providerId: string; enabled: boolean; builtin?: boolean; desc?: string; price?: string; tag?: string; /** 每百万 tokens 的输入价格（美元） */ inputPrice?: number; /** 每百万 tokens 的输出价格（美元） */ outputPrice?: number }
export interface GuardConfig { /** worktree = 独立工作目录（不限制写入）；sandbox = 独立工作目录 + 只能写所属工作项的目录（macOS 沙箱）。container 是旧值，按 sandbox 处理 */ isolation: "worktree" | "sandbox" | "container"; /** 写入隔离时额外允许写的目录 */ writeAllow?: string[]; network: "allowlist" | "open"; protectedBranches: string[]; protectedPaths: string[]; maxDiff: number; requireTests: boolean;
  /**
   * 资深评审代替人放行：只因「改动超过行数上限」或「涉及这些受保护路径」被拦时，交给 agent 对整个 PR 做一次评审，
   * 结论通过就照常自动合并，否则带着意见交回开发。测试 / CI 不过、涉及其余受保护路径仍然要人。
   */
  reviewer?: { agent: string; size: boolean; paths: string[] } | null; access: "token" | "password" | "sso"; secrets: { name: string; scope: string }[] }
export interface BudgetConfig { daily: number; perIssue: number; perProject: Record<string, number> }
export interface QASettings { schedule: "auto" | "serial"; /** 同时跑的浏览器验收数（页面验收，要开浏览器） */ maxParallel: number; /** 同时跑的 CI 验收数（不开浏览器：合并前检查、代码层验收）。不填沿用 maxParallel */ ciParallel?: number; /** 一次验收最长多少分钟（超时停掉，没汇报的用例记为没验完）。默认 40 */ timeoutMin?: number; browser: "pool" | "local"; headless: boolean;
  /** 浏览器验收用哪个驱动：builtin = Hub 内置（playwright-core + 本机 Chrome，默认）；deveye = 外部 DevEye（需单独安装） */
  engine?: "builtin" | "deveye";
  /** 内置驱动用的 Chrome / Chromium 路径；不填则自动查找常见安装位置 */
  chromePath?: string;
  /** DevEye Chrome 扩展的 dist 目录（engine = deveye 时需要） */
  deveyeExtension?: string;
}
export interface LinearConfig {
  connected: boolean;
  viewer?: string;
  email?: string;
  keyHint?: string;
  teams?: { id: string; key: string; name: string }[];
  connectedAt?: string;
}
export interface GlobalSettings {
  providers: Provider[];
  models: ModelEntry[];
  defaultModel: string;
  assistantModel: string;
  defaultEffort: string;
  memoryPolicy: MemoryPolicy;
  /** max：这个底座同时运行的进程数；providers：按模型厂商（模型名「/」前的部分，如 kimi-coding）单独限制并发 */
  runtimes: Record<string, { template: string; max: number; providers?: Record<string, number>; modelLimits?: Record<string, number> }>;
  /** 内置运行底座同时在途的模型请求数 */
  concurrency: { reservePerStage?: number; builtinModels?: Record<string,number>; total?: number; model: number; /** 同时进行中的工作项上限：每张单都会拉起开发服务与测试，开太多会把机器拖垮 */ issues: number };
  /**
   * CLI 底座的兜底：智能体配置的模型用不了（额度用完、并发超限、鉴权失败、厂商故障）时，按顺序换成下一个能用的底座和模型重跑这一步。
   * model 为空表示用该 CLI 的默认模型。
   */
  fallback: { on: boolean; chain: { runtime: string; model: string }[]; /** 智能体自己的模型前面排队达到几个时，溢出到有空位的兜底模型；0 = 不溢出 */ overflow?: number };
  /**
   * 按质量信号升级：工作项返工达到 reworks 次、连续没跑完、或在理解 / 计划阶段拖了两倍时限，
   * 之后这张单改用这里的底座和模型（角色、提示词、技能不变）。平时用便宜的模型，难啃的单才动用强模型。
   * model 为空表示用该 CLI 的默认模型。
   */
  escalation: { on: boolean; runtime: string; model: string; reworks: number };
  /** 小单分流：拆单建的、全部标准都能用命令 / 测试检查、预计行数不超过 maxLines、不是前端的单，开发改用这个（便宜的）模型 */
  smallTickets: { on: boolean; runtime: string; model: string; maxLines: number };
  /** 暂停流转：不开始任何运行（包括续跑）、不自动恢复、不交负责人决定。正在跑的那一轮跑完就停住。重启后仍然有效 */
  paused: boolean;
  budget: BudgetConfig;
  /** CLI 底座模型的价格（每百万 tokens，单位同预算），键为 provider/model 或模型名。没配的按 $4 / $20 估 */
  cliPrices?: Record<string, { input: number; output: number; cacheRead?: number; cacheWrite?: number }>;
  guard: GuardConfig;
  notify: NotifyConfig;
  qa: QASettings;
  github: { connected: boolean; method?: string; login?: string; scopes?: string[]; repos?: string[]; tokenHint?: string; connectedAt?: string; /** 「待审核」在 GitHub 上用哪个标签表示 */ reviewLabel?: string };
  linear: LinearConfig;
}
export interface Skill { id: string; name: string; description: string; instructions: string; createdBy: string; updatedAt: string; /** 常驻：挂载它的智能体每次都直接拿到正文，不靠它自己想起来 load_skill */ always?: boolean }
export interface Knowledge { id: number; projectId: string; kind: string; text: string; source: string; at: string; on: boolean; /** 由哪些工作项的经历归纳出来（证据） */ evidence?: string[]; /** 被多少次经历印证 */ hits?: number; updatedAt?: string }

const defaults = (): GlobalSettings => ({
  memoryPolicy: { ...DEFAULT_MEMORY },
  providers: [{ id: "anthropic", type: "anthropic", name: "Anthropic（官方）", baseUrl: "https://api.anthropic.com", method: "none", keyHint: null, verifiedAt: null }],
  models: MODELS.map((m) => ({ id: m.id, label: m.label, modelId: m.id, providerId: "anthropic", enabled: true, builtin: true, desc: m.desc, price: m.price, tag: m.tag })),
  defaultModel: "claude-opus-5-5",
  /** 管家对话使用的模型条目；留空表示跟随默认模型 */
  assistantModel: "",
  defaultEffort: "medium",
  runtimes: Object.fromEntries(Object.entries(RUNTIME_TEMPLATES).map(([k, v]) => [k, { template: v, max: 4 }])),
  concurrency: { model: Number(process.env.HUB_MAX_CONCURRENCY) || 8, issues: Number(process.env.HUB_MAX_ISSUES) || 10 },
  // 默认只兜底到 Claude Code（用它自己的默认模型）；pi 的供应商因机器而异，不写死，在设置里按本机检测到的模型添加
  fallback: { on: true, chain: [{ runtime: "claude-code", model: "" }] },
  escalation: { on: true, runtime: "claude-code", model: "", reworks: 2 },
  smallTickets: { on: false, runtime: "pi", model: "cloudrouter-deepseek/deepseek-v4-pro", maxLines: 300 },
  paused: false,
  budget: { daily: 50, perIssue: 10, perProject: {} },
  guard: { isolation: "worktree", network: "allowlist", protectedBranches: ["main", "release/*"], protectedPaths: [".github/**", "**/migrations/**", "infra/**", "**/auth/**", "**/payment/**"], maxDiff: 800, requireTests: true, access: "token", secrets: [] },
  notify: DEFAULT_NOTIFY,
  qa: { schedule: "auto", maxParallel: 1, ciParallel: 4, browser: "pool", headless: true, engine: "builtin" },
  github: { connected: false, reviewLabel: "in-review" },
  linear: { connected: false },
});

export { DEFAULT_SKILLS } from "./skills-seed.ts";
import { DEFAULT_SKILLS } from "./skills-seed.ts";
/** 内置技能历次版本正文的 sha256：数据库里的正文和其中某一版一致，说明用户没改过，可以升级到新版 */
const PREV_SEED_HASHES: Record<string, string[]> = {
  "frontend-dev": ["45df1f76f362a3fdbcd4c59ef1675ab473555685fef347f4ba2e10654b83094e"],
  // 第 3 版：按多角色流程写的（PR 由智能体开、测试派给别人、评审结论没有固定格式）
  "single-session-delivery": ["0ee831a237a28178742488420bc94084ca464b54b64cf1f08c6b7dc29ef2bce3"],
  "task-decomposition": ["b220db3cd62d8fb8425c83ca6d6ca76e6c3ffb9f9a4110f7f640c6b6885fc62c"],
  "code-review": ["db9c81e9b0afc663065920012ceb247dfcdd6533fef0db0eb1743f3a3a40a3b9"],
  "git-pr-workflow": ["53434d6b9b611f55e8d988b95aea9120a4a04c552ceacaacab2f2acc2aaf8a5e"],
  "issue-triage": ["75e14ded6a091cdaded48f74a367c39703a88c8d41ad8b459501c3be6638293a"],
  "test-dispatch": ["5bea9eeb29d522ee5199d093e5fb76f88cb9d575cf47d577494e3aebf6c2732f"],
};
const hint = (k: string) => (k.length > 12 ? `${k.slice(0, 7)}…${k.slice(-4)}` : "••••");

export class Settings {
  private store: Store;
  constructor(store: Store) {
    this.store = store;
    if (!this.store.docGet("settings", "global")) this.store.docPut("settings", "global", { id: "global", ...defaults() });
    const meta = this.store.docGet<{ id: string; skills: string[] }>("meta", "seed-skills");
    const seeded = new Set(meta?.skills ?? (this.store.docList("skills").length ? this.store.docList<{ id: string }>("skills").map((s) => s.id) : []));
    for (const s of DEFAULT_SKILLS) {
      if (seeded.has(s.id) || this.store.docGet("skills", s.id)) { seeded.add(s.id); continue; }
      this.store.docPut("skills", s.id, { ...s, createdBy: "内置", updatedAt: new Date().toISOString() });
      seeded.add(s.id);
    }
    this.store.docPut("meta", "seed-skills", { id: "seed-skills", skills: [...seeded] });
    // 内置技能正文升级过一次（从几条要点扩成完整作业规范）。
    // 只覆盖「仍是旧模板」的行：旧模板最长不到 400 字，被用户改写过的一律保留。
    const SEED_VERSION = 4;
    for (const s of DEFAULT_SKILLS) {
      const cur = this.store.docGet<Skill & { seedVersion?: number }>("skills", s.id);
      if (!cur || cur.seedVersion === SEED_VERSION) continue;
      // 没被改过 = 最早的短模板，或者正文和之前某一版内置正文完全一致（按哈希比对）
      const untouched = cur.createdBy === "内置" && ((cur.instructions ?? "").length < 400 || (PREV_SEED_HASHES[s.id] ?? []).includes(createHash("sha256").update(cur.instructions ?? "").digest("hex")));
      if (untouched) this.store.docPut("skills", s.id, { ...s, createdBy: "内置", seedVersion: SEED_VERSION, updatedAt: new Date().toISOString() });
      else this.store.docPut("skills", s.id, { ...cur, seedVersion: SEED_VERSION });
    }
  }
  get(): GlobalSettings {
    const d = defaults();
    const s = this.store.docGet<GlobalSettings>("settings", "global") ?? d;
    return { ...d, ...s, notify: { ...d.notify, ...s.notify }, guard: { ...d.guard, ...s.guard }, budget: { ...d.budget, ...s.budget }, qa: { ...d.qa, ...s.qa }, runtimes: { ...d.runtimes, ...s.runtimes }, concurrency: { reservePerStage: 2, total: (s.concurrency?.model ?? d.concurrency.model) + Object.values({ ...d.runtimes, ...s.runtimes }).reduce((n,r) => n + r.max, 0), ...d.concurrency, ...s.concurrency }, fallback: { ...d.fallback, ...s.fallback }, escalation: { ...d.escalation, ...s.escalation }, smallTickets: { ...d.smallTickets, ...s.smallTickets } };
  }
  private put(s: GlobalSettings) { this.store.docPut("settings", "global", { id: "global", ...s }); }
  /** 允许前端修改的部分（不含密钥） */
  patch(p: Partial<Pick<GlobalSettings, "defaultModel" | "defaultEffort" | "runtimes" | "budget" | "cliPrices" | "guard" | "notify" | "qa" | "models" | "concurrency" | "assistantModel" | "fallback" | "escalation" | "smallTickets" | "paused" | "memoryPolicy">>) {
    const s = this.get();
    if (p.concurrency?.builtinModels && Object.values(p.concurrency.builtinModels).some(n => !Number.isSafeInteger(n) || n < 1)) throw new Error("模型并发必须为正整数");
    if (p.concurrency && (p.concurrency.total !== undefined || p.concurrency.reservePerStage !== undefined)) {
      const r = p.concurrency.reservePerStage ?? s.concurrency.reservePerStage ?? 2;
      const total = p.concurrency.total ?? s.concurrency.total!;
      if (!Number.isSafeInteger(r) || r < 0 || total < r * 4) throw new Error("模型总并发必须能容纳四个环节的预留数（每环节 2 个时至少 8）");
    }
    if (p.concurrency?.total !== undefined && (!Number.isSafeInteger(p.concurrency.total) || p.concurrency.total < 1)) throw new Error("模型总并发必须为正整数");
    if (p.memoryPolicy !== undefined) s.memoryPolicy = validateMemory(p.memoryPolicy);
    for (const k of ["defaultModel", "defaultEffort", "models", "assistantModel", "paused"] as const) if (p[k] !== undefined) (s as any)[k] = p[k];
    for (const k of ["runtimes", "budget", "guard", "notify", "qa", "concurrency", "fallback", "escalation", "smallTickets", "cliPrices"] as const) if (p[k]) (s as any)[k] = { ...(s as any)[k], ...p[k] };
    this.put(s);
  }
  private secrets(): Record<string, string> { return this.store.docGet("secrets", "global") ?? {}; }
  private setSecret(k: string, v: string | null) {
    const s = this.secrets();
    if (v) s[k] = v; else delete s[k];
    this.store.docPut("secrets", "global", s);
  }
  multicaConnection = (): import("./multica.ts").MulticaConnection | null => {
    const stored = this.secrets().multicaConnection;
    return stored ? JSON.parse(stored) : null;
  };
  async connectMultica(input: string, token: string) {
    const { Multica, multicaOrigin } = await import("./multica.ts");
    if (!token?.trim()) throw new Error("请填写 Multica Token");
    const connection = { origin: multicaOrigin(input), token: token.trim() };
    const spaces = await new Multica(() => connection).directory();
    this.setSecret("multicaConnection", JSON.stringify(connection));
    return spaces.length;
  }
  disconnectMultica() { this.setSecret("multicaConnection", null); }
  githubToken = (): string | null => this.secrets().githubToken ?? process.env.GITHUB_TOKEN ?? null;
  linearToken = (): string | null => this.secrets().linearToken ?? process.env.LINEAR_API_KEY ?? null;
  providerKey(providerId: string): string | null {
    const s = this.secrets();
    return s[`provider:${providerId}`] ?? s[`anthropic:${providerId}`] ?? null;
  }

  /** 内置运行底座使用的客户端：优先使用设置里验证过的 Key，否则读取环境变量或 ant 登录凭据 */
  anthropicClient(providerId?: string): Anthropic {
    const p = this.get().providers.find((x) => (providerId ? x.id === providerId : x.type === "anthropic" && x.method === "key" && x.verifiedAt));
    const key = p ? this.providerKey(p.id) : null;
    const baseURL = p?.baseUrl && p.baseUrl !== "https://api.anthropic.com" ? p.baseUrl : undefined;
    return key ? new Anthropic({ apiKey: key, ...(baseURL ? { baseURL } : {}) }) : new Anthropic({ ...(baseURL ? { baseURL } : {}) });
  }
  async verifyProvider(id: string | null, f: { name?: string; type?: ProviderType; baseUrl?: string; method: "key" | "profile"; key?: string }) {
    const s = this.get();
    let p = s.providers.find((x) => x.id === id);
    if (!p) {
      p = { id: "conn_" + Math.random().toString(36).slice(2, 7), type: "anthropic", name: "新连接", baseUrl: "https://api.anthropic.com", method: "none", keyHint: null, verifiedAt: null };
      s.providers.push(p);
    }
    if (f.type) p.type = f.type;
    if (f.baseUrl !== undefined) p.baseUrl = normalizeBaseUrl(f.baseUrl);
    if (f.method === "key") {
      const key = f.key?.trim() || this.providerKey(p.id);
      if (!key) throw new Error("请填写 API Key");
      p.models = await probeProvider(p, key);
      this.setSecret(`provider:${p.id}`, key);
      Object.assign(p, { method: "key", keyHint: hint(key), verifiedAt: new Date().toISOString() });
    } else {
      p.models = await probeProvider(p, null);
      Object.assign(p, { method: "profile", keyHint: null, verifiedAt: new Date().toISOString() });
    }
    if (f.name?.trim()) p.name = f.name.trim();
    this.put(s);
    return p;
  }

  /** 重新探测连接的模型列表（用已保存的 Key） */
  async listProviderModels(id: string): Promise<string[]> {
    const s = this.get();
    const p = s.providers.find((x) => x.id === id);
    if (!p) throw new Error("连接不存在");
    const models = await probeProvider(p, this.providerKey(p.id));
    p.models = models;
    p.verifiedAt = new Date().toISOString();
    this.put(s);
    return models;
  }
  removeProvider(id: string) {
    const s = this.get();
    if (s.models.some((m) => m.providerId === id)) throw new Error("还有模型使用这个连接，先移除或改用其他连接");
    s.providers = s.providers.filter((p) => p.id !== id);
    this.setSecret(`provider:${id}`, null);
    this.setSecret(`anthropic:${id}`, null);
    this.put(s);
  }
  saveModel(m: ModelEntry) {
    const s = this.get();
    if (!m.label?.trim() || !m.modelId?.trim()) throw new Error("显示名称和模型 ID 都不能为空");
    const i = s.models.findIndex((x) => x.id === m.id);
    if (i >= 0) s.models[i] = { ...s.models[i], ...m };
    else s.models.push({ ...m, id: m.id || "m_" + Math.random().toString(36).slice(2, 7), enabled: true, providerId: m.providerId || s.providers[0]?.id });
    this.put(s);
  }
  removeModel(id: string) {
    const s = this.get();
    s.models = s.models.filter((m) => m.id !== id || m.builtin);
    this.put(s);
  }
  /** 模型条目 id → 实际调用的模型 ID */
  modelId(entryId: string) { return this.get().models.find((m) => m.id === entryId)?.modelId ?? entryId; }
  modelEntry(entryId: string): ModelEntry | undefined { return this.get().models.find((m) => m.id === entryId); }
  /** 管家使用的模型条目：单独的设置优先，否则用默认模型 */
  assistantModelId() { const s = this.get(); return s.assistantModel && s.models.some((m) => m.id === s.assistantModel) ? s.assistantModel : s.defaultModel; }

  async connectGithub(token: string) {
    const gh = new GitHub(() => token);
    const viewer = await gh.viewer();
    const repos = await gh.repos();
    this.setSecret("githubToken", token);
    const s = this.get();
    // classic token 显示真实 scope；细粒度令牌没有 scope 头，标成按仓库授权
    const scopes = viewer.scopes && viewer.scopes.length ? viewer.scopes : ["细粒度令牌：权限由选中的仓库决定"];
    s.github = { connected: true, method: "pat", login: viewer.login, scopes, repos, tokenHint: hint(token), connectedAt: new Date().toISOString() };
    this.put(s);
  }
  async refreshGithubRepos() {
    const t = this.githubToken();
    if (!t) return;
    const s = this.get();
    s.github.repos = await new GitHub(() => t).repos();
    this.put(s);
  }
  /** 新建仓库后加进可选列表，不必等手动刷新 */
  addGithubRepo(full: string) {
    const s = this.get();
    if (!s.github?.connected) return;
    s.github.repos = [full, ...(s.github.repos ?? []).filter((r: string) => r !== full)];
    this.put(s);
  }
  disconnectGithub() {
    this.setSecret("githubToken", null);
    const s = this.get();
    s.github = { connected: false };
    this.put(s);
  }

  // ---------- Linear ----------
  /** 用 Personal API Key 验证并保存；同时拉取可见团队，供项目绑定 */
  async connectLinear(key: string) {
    const trimmed = key.trim();
    if (!trimmed) throw new Error("请填写 Linear API Key");
    const l = new Linear(() => trimmed);
    const viewer = await l.viewer();
    const teams = await l.teams();
    this.setSecret("linearToken", trimmed);
    const s = this.get();
    s.linear = {
      connected: true,
      viewer: viewer.name || viewer.email,
      email: viewer.email,
      keyHint: hint(trimmed),
      teams: teams.map((t) => ({ id: t.id, key: t.key, name: t.name })),
      connectedAt: new Date().toISOString(),
    };
    this.put(s);
  }
  async refreshLinearTeams() {
    const token = this.linearToken();
    if (!token) throw new Error("请先连接 Linear");
    const teams = await new Linear(() => token).teams();
    const s = this.get();
    s.linear = { ...s.linear, teams: teams.map((t) => ({ id: t.id, key: t.key, name: t.name })) };
    this.put(s);
  }
  disconnectLinear() {
    this.setSecret("linearToken", null);
    const s = this.get();
    s.linear = { connected: false };
    this.put(s);
  }
  guard() { return this.get().guard; }
  addSecret(name: string, value: string, scope = "全部项目") {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error("名称用大写字母、数字和下划线");
    this.setSecret(`env:${name}`, value);
    const s = this.get();
    s.guard.secrets = [...s.guard.secrets.filter((x) => x.name !== name), { name, scope }];
    this.put(s);
  }
  removeSecret(name: string) {
    this.setSecret(`env:${name}`, null);
    const s = this.get();
    s.guard.secrets = s.guard.secrets.filter((x) => x.name !== name);
    this.put(s);
  }
  /** 注入给 CLI 底座的环境变量（按名称引用的密钥） */
  secretEnv(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.secrets()).filter(([k]) => k.startsWith("env:")).map(([k, v]) => [k.slice(4), v]));
  }

  // ---------- 预算 ----------
  spent(costs: { cost: number; startedAt: string; projectId: string | null }[], projectId?: string) {
    const day = new Date().toDateString();
    return costs.filter((c) => new Date(c.startedAt).toDateString() === day && (!projectId || c.projectId === projectId)).reduce((s, c) => s + c.cost, 0);
  }
  budgetBlocked(projectId: string, issueCost: number, costs: { cost: number; startedAt: string; projectId: string | null }[]): string | null {
    const b = this.get().budget;
    if (b.daily && this.spent(costs) >= b.daily) return `今日总预算 $${b.daily} 已用完`;
    if (b.perProject[projectId] && this.spent(costs, projectId) >= b.perProject[projectId]) return `项目今日预算 $${b.perProject[projectId]} 已用完`;
    if (b.perIssue && issueCost >= b.perIssue) return `该工作项已花费 $${issueCost.toFixed(2)}，超过单项上限 $${b.perIssue}`;
    return null;
  }

  // ---------- 技能 ----------
  skills(): Skill[] { return this.store.docList<Skill>("skills"); }
  skill(id: string): Skill | undefined { return this.store.docGet<Skill>("skills", id); }
  saveSkill(s: Skill, orig?: string | null) {
    if (!s.name?.trim()) throw new Error("技能名称不能为空");
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(s.id)) throw new Error("技能标识只能包含字母、数字、- 和 _");
    if (s.id !== orig && this.skill(s.id)) throw new Error(`已存在标识为 ${s.id} 的技能`);
    if (orig && orig !== s.id) this.store.docDelete("skills", orig);
    const v = { ...s, name: s.name.trim(), updatedAt: new Date().toISOString() };
    this.store.docPut("skills", s.id, v);
    return v;
  }
  deleteSkill(id: string) { this.store.docDelete("skills", id); }

  // ---------- 项目知识 ----------
  knowledge(projectId: string): Knowledge[] { return this.store.docList<Knowledge>("knowledge").filter((k) => k.projectId === projectId).reverse(); }
  addKnowledge(projectId: string, kind: string, text: string, source = "手动") {
    if (!text.trim() || this.knowledge(projectId).some((k) => k.text === text)) return;
    const id = this.store.nextSeq("knowledge");
    this.store.docPut("knowledge", id, { id, projectId, kind, text: text.trim(), source, at: new Date().toISOString(), on: true });
  }
  /** 新经历印证了已有经验：记下证据、计数，必要时改写成更准确的表述 */
  reinforceKnowledge(id: number, key: string, text?: string) {
    const k = this.store.docGet<Knowledge>("knowledge", id);
    if (!k) return null;
    const evidence = [...new Set([...(k.evidence ?? []), key])].slice(-20);
    const v = { ...k, evidence, hits: (k.hits ?? 1) + 1, text: text?.trim() || k.text, updatedAt: new Date().toISOString() };
    this.store.docPut("knowledge", id, v);
    return v;
  }
  addLearned(projectId: string, kind: string, text: string, key: string) {
    if (!text.trim() || this.knowledge(projectId).some((k) => k.text === text.trim())) return null;
    const id = this.store.nextSeq("knowledge");
    const v = { id, projectId, kind, text: text.trim(), source: "自动沉淀", at: new Date().toISOString(), on: true, evidence: [key], hits: 1 };
    this.store.docPut("knowledge", id, v);
    return v;
  }
  toggleKnowledge(id: number, on: boolean) { const k = this.store.docGet<Knowledge>("knowledge", id); if (k) this.store.docPut("knowledge", id, { ...k, on }); }
  removeKnowledge(id: number) { this.store.docDelete("knowledge", id); }
}
