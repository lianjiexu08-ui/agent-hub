/**
 * 运行底座检测：智能体除了用内置的 Claude API 循环，也可以交给成熟的 CLI 智能体执行。
 * 这里检测 Hub 所在机器（部署后即服务器）上安装了哪些 CLI 及其版本。
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname, platform } from "node:os";
import { join } from "node:path";

const CONFIG_DIRS: Record<string, string> = {
  "claude-code": ".claude",
  codex: ".codex",
  gemini: ".gemini",
  pi: ".pi",
  // Antigravity CLI 把配置放在 ~/.gemini 下自己的子目录里（settings.json 在这儿，
  // MCP 全局配置在 ~/.gemini/config/mcp_config.json），和 Gemini CLI 共用 ~/.gemini 但互不干扰
  antigravity: ".gemini/antigravity-cli",
};

export interface RuntimeLogin {
  ok: boolean;
  /** 登录方式或状态说明，例如「OAuth 登录」「2 个供应商已配置 Key」 */
  method: string;
}

export interface RuntimeInfo {
  id: string;
  name: string;
  bin: string;
  installed: boolean;
  path: string | null;
  version: string | null;
  /** 是否已登录 / 已配置凭据（读的是各 CLI 自己的登录状态，不复制密钥） */
  login?: RuntimeLogin | null;
}

/** bin 来自固定列表，不接受外部输入 */
const CLIS = [
  { id: "claude-code", name: "Claude Code", bin: "claude" },
  { id: "codex", name: "Codex CLI", bin: "codex" },
  { id: "gemini", name: "Gemini CLI", bin: "gemini" },
  { id: "pi", name: "pi", bin: "pi" },
  { id: "antigravity", name: "Antigravity CLI", bin: "agy" },
] as const;

function exec(file: string, args: string[], timeout = 8000, opts: { force?: boolean } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    // codex debug models 在新版本里会连同模型说明一起输出（已接近 1MB），默认 maxBuffer 会直接截断
    // force：agy 不响应 SIGTERM（默认信号），超时后会继续跑到自己的 45 秒才退，只能 SIGKILL
    const killSignal = opts.force ? ("SIGKILL" as const) : ("SIGTERM" as const);
    execFile(file, args, { timeout, killSignal, env: process.env, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !stdout) return resolve(null);
      resolve(`${stdout || stderr}`.trim());
    });
  });
}

let cache: { at: number; data: { host: string; platform: string; runtimes: RuntimeInfo[] } } | null = null;

/**
 * agy models 超时失败后的冷却：账号受限（地区不支持）或网络不通时它每次都要卡到超时才失败，
 * 而首页状态接口每 60 秒刷新一次，每次都白等 8 秒。失败后 30 分钟内直接复用上次的结论。
 */
let agyFail: { at: number; login: RuntimeLogin } | null = null;

/**
 * CLI 可能装在 nvm / fnm 这类只加在登录 shell 里的目录下（本机 claude 就在 nvm 的 bin 里）。
 * 守护进程自己的 PATH 往往看不到它们，所以用登录 shell 解析一次并缓存 30 分钟；
 * PATH、HOME 等关键环境变量变化时立即失效。
 */
const SHELL_TTL = 30 * 60_000;
const shellCache = new Map<string, { at: number; fingerprint: string; paths: Map<string, string | null> }>();

function envFingerprint() {
  return [process.env.PATH, process.env.HOME, process.env.SHELL, process.env.NVM_DIR].join("\u0000");
}

/** 用登录 shell 一次性解析多个命令的位置（找不到的记为 null） */
export async function resolveBins(bins: string[], opts: { shell?: string; now?: number } = {}): Promise<Map<string, string | null>> {
  const fingerprint = envFingerprint();
  const key = [...bins].sort().join(",");
  const hit = shellCache.get(key);
  const now = opts.now ?? Date.now();
  if (hit && hit.fingerprint === fingerprint && now - hit.at < SHELL_TTL) return hit.paths;

  const shell = opts.shell ?? process.env.SHELL ?? "/bin/bash";
  const script = `for b in ${bins.map((b) => b.replace(/[^A-Za-z0-9._-]/g, "")).join(" ")}; do printf '%s\\t' "$b"; command -v "$b" || printf '\\n'; done`;
  let out = await exec(shell, ["-lc", script], 10_000);
  if (!out) out = await exec("/bin/sh", ["-c", script], 10_000); // 登录 shell 不可用时退回
  const paths = new Map<string, string | null>();
  for (const line of (out ?? "").split("\n")) {
    const [name, path] = line.split("\t");
    if (name) paths.set(name, path?.trim() || null);
  }
  for (const b of bins) if (!paths.has(b)) paths.set(b, null);
  shellCache.set(key, { at: now, fingerprint, paths });
  return paths;
}

/** 清空登录 shell 解析缓存（测试或用户手动重新检测时用） */
export function resetShellCache() { shellCache.clear(); }

/**
 * 本机装了哪些运行底座、版本和登录状态。
 * 要跑每个 CLI 的 --version 和 claude auth status，机器忙的时候要十几秒；状态接口每次都要它，
 * 所以过期后先返回上一份、后台刷新（同一时间只刷一次），只有第一次和 force 才等结果（12-02 首页每分钟卡一次 20 秒）
 */
let refreshing: Promise<Awaited<ReturnType<typeof probeRuntimes>>> | null = null;
export async function detectRuntimes(force = false) {
  if (!force && cache && Date.now() - cache.at < 60_000) return cache.data;
  refreshing ??= probeRuntimes().finally(() => { refreshing = null; });
  if (!force && cache) { refreshing.catch(() => {}); return cache.data; }
  return refreshing;
}
async function probeRuntimes() {
  const resolved = await resolveBins(CLIS.map((c) => c.bin));
  const runtimes = await Promise.all(
    CLIS.map(async (c): Promise<RuntimeInfo> => {
      const path = resolved.get(c.bin) ?? null;
      const version = path ? ((await exec(path, ["--version"]))?.split("\n")[0] ?? null) : null;
      return { ...c, installed: !!path, path, version };
    }),
  );
  const homes = runtimeHomes();
  const claudePath = resolved.get("claude") ?? null;
  const agyPath = resolved.get("agy") ?? null;
  const [claudeAuth, agy] = await Promise.all([
    claudePath ? exec(claudePath, ["auth", "status"], 12_000).then(parseClaudeAuth) : Promise.resolve(null),
    // agy 没有 auth status 子命令，只能用 agy models 兼做登录检测（顺带把模型缓存下来，省得设置页再跑一次）。
    // 它在账号受限 / 网络不通时要约 45 秒才失败，而这里是首页状态接口的路径：超时压到 8 秒，
    // 宁可显示「没有在限定时间内返回」，也不让所有底座的检测陪着一起卡（设置页点检测时用 50 秒的那条路）
    agyPath
      ? agyFail && Date.now() - agyFail.at < 30 * 60_000
        ? Promise.resolve({ login: agyFail.login, models: [] as RuntimeModel[] })
        : exec(agyPath, ["models"], 8_000, { force: true }).then(parseAgyModels).then((r) => {
            // 只有「没在限定时间内返回」这种失败才进冷却：未登录、账号不可用是有确定结论的，下次可以直接问
            if (/没有返回结果/.test(r.login?.method ?? "")) agyFail = { at: Date.now(), login: r.login! };
            else agyFail = null;
            return r;
          })
      : Promise.resolve(undefined),
  ]);
  if (agy && agy.models.length) {
    modelCache.set("antigravity", { at: Date.now(), data: { models: agy.models, source: "agy models", detectedAt: new Date().toISOString() } });
  }
  const data = {
    host: hostname(),
    platform: platform(),
    runtimes: runtimes.map((r) => ({
      ...r,
      home: homes[r.id] ?? null,
      login: r.id === "claude-code" ? claudeAuth : r.id === "antigravity" ? agy?.login ?? null : runtimeLogin(r.id),
    })),
  };
  cache = { at: Date.now(), data };
  return data;
}

/**
 * 本地 CLI 的配置信息：配置目录、是否有登录状态、默认模型（只读非敏感字段，不读密钥）。
 */
function readDefaultModel(id: string, dir: string): string | null {
  try {
    if (id === "codex") {
      const toml = readFileSync(join(dir, "config.toml"), "utf8");
      return /^\s*model\s*=\s*["']([^"']+)["']/m.exec(toml)?.[1] ?? null;
    }
    if (id === "claude-code") {
      const json = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
      return typeof json.model === "string" ? json.model : null;
    }
    if (id === "pi" || id === "gemini" || id === "antigravity") {
      for (const f of ["config.json", "settings.json"]) {
        if (!existsSync(join(dir, f))) continue;
        const json = JSON.parse(readFileSync(join(dir, f), "utf8"));
        const m = json.model ?? json.defaultModel ?? json.default_model;
        if (typeof m === "string") return m;
      }
    }
  } catch {
    /* 配置不存在或格式不同：不影响检测 */
  }
  return null;
}

/** 解析 `claude auth status` 的 JSON */
export function parseClaudeAuth(raw: string | null): RuntimeLogin | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as { loggedIn?: boolean; authMethod?: string };
    if (typeof j.loggedIn !== "boolean") return null;
    const method = j.authMethod === "oauth_token" ? "OAuth 登录" : j.authMethod === "api_key" ? "API Key" : (j.authMethod ?? "");
    return { ok: j.loggedIn, method: j.loggedIn ? method || "已登录" : "未登录" };
  } catch {
    return null;
  }
}

/** 解析 codex 的 auth.json：有 tokens 是 ChatGPT 登录，只有 OPENAI_API_KEY 是 Key 登录。只判断键是否存在，不读值 */
export function parseCodexAuth(raw: string | null): RuntimeLogin | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as { tokens?: unknown; OPENAI_API_KEY?: unknown };
    if (j.tokens) return { ok: true, method: "ChatGPT 登录" };
    if (j.OPENAI_API_KEY) return { ok: true, method: "OpenAI API Key" };
    return { ok: false, method: "未登录" };
  } catch {
    return null;
  }
}

/** 解析 pi 的 models.json：统计配置了 Key 的供应商 */
export function parsePiAuth(raw: string | null): RuntimeLogin | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as { providers?: Record<string, { apiKey?: string }> };
    const all = Object.entries(j.providers ?? {});
    const withKey = all.filter(([, c]) => !!c?.apiKey).length;
    return withKey ? { ok: true, method: `${withKey} 个供应商已配置 Key` } : { ok: false, method: "供应商未配置 Key" };
  } catch {
    return null;
  }
}

/** pi 的 auth.json 里登录了哪些供应商（只取键名） */
export function piAuthProviders(raw: string): string[] {
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    return Object.entries(j).filter(([, v]) => v && typeof v === "object").map(([k]) => k);
  } catch {
    return [];
  }
}

/**
 * 解析 `pi --list-models` 的表格：provider  model  context  max-out  ...
 * 列出的是所有已登录供应商的模型（内置目录 + models.json 自定义的）。
 */
export function parsePiListModels(raw: string): RuntimeModel[] {
  const out: RuntimeModel[] = [];
  const seen = new Set<string>();
  for (const line of raw.split("\n")) {
    const cols = line.trim().split(/\s{2,}|\t+/).filter(Boolean);
    if (cols.length < 2 || /^provider$/i.test(cols[0]) || /^-+$/.test(cols[0])) continue;
    const [provider, model, context] = cols;
    if (!/^[\w.-]+$/.test(provider) || !/^[\w./:-]+$/.test(model)) continue;
    const id = `${provider}/${model}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: model, note: `${provider}${context ? ` · ${context} 上下文` : ""}` });
  }
  return out;
}

/** 解析 `pi auth check --provider X --model Y` 的输出 */
export function parsePiAuthCheck(raw: string | null): { ok: boolean; note: string } {
  const text = (raw ?? "").trim();
  const first = text.split("\n").map((x) => x.trim()).filter(Boolean)[0] ?? "";
  const ok = /^ready$/i.test(first);
  return { ok, note: ok ? "ready" : first.slice(0, 160) || "没有输出" };
}

/**
 * 解析 `agy models` 的输出。Antigravity CLI 的登录凭据不落在固定的配置文件里
 * （未登录时 ~/.gemini 下就没有任何凭据文件），所以登录状态和可用模型都由这一条命令得出：
 * 未登录时它直接报 "Please sign in to view available models"，登录后才列出模型表。
 */
export function parseAgyModels(raw: string | null): { login: RuntimeLogin | null; models: RuntimeModel[] } {
  // raw 为 null 表示 agy models 没给出任何输出：没装（ENOENT）或被超时杀掉（账号受限时它要 45 秒
  // 才自己报错，比检测超时还久）。这时不能说「未登录」，只说明没拿到结果
  if (raw === null) return { login: { ok: false, method: "agy 没有返回结果（未安装、账号受限或网络不通时都会这样）" }, models: [] };
  // agy 用 spinner 刷进度（\r + ⠋⠙⠹… + ANSI 控制码），都挤在一行里：先剥干净再解析，
  // 否则「Fetching available models...」会被当成模型名，真正的报错也认不出来
  const text = raw
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/[\u2800-\u28ff\r]/g, "\n")
    .split("\n").map((l) => l.trim()).filter(Boolean).join("\n")
    .trim();
  // 账号不可用（地区限制等）：agy 自己只说 "eligibility check failed"，要原样透出，
  // 否则设置页只会显示「检测失败」，看不出是登录问题还是账号根本用不了
  if (/not eligible|eligibility check failed|not currently available in your location|not available in your (country|region|location)/i.test(text)) {
    return { login: { ok: false, method: "账号不可用：Antigravity 在当前账号所在地区未开放" }, models: [] };
  }
  if (/please sign in|sign in to|not signed in|authentication required|unauthenticated|login required/i.test(text)) {
    return { login: { ok: false, method: "未登录（在服务器上跑一次 agy 登录）" }, models: [] };
  }
  // 登录了但列不出模型（超时、网络不通、鉴权被拒）：别把报错行当成模型名
  if (/^error:|timed out|context canceled|connection refused|dial tcp/im.test(text)) {
    const why = text.split("\n").map((l) => l.trim()).filter((l) => /^error:|timed out|context canceled/i.test(l))[0] ?? text.split("\n")[0];
    return { login: { ok: false, method: `agy 没能列出模型：${why.replace(/^error:\s*/i, "").slice(0, 100)}` }, models: [] };
  }
  const models: RuntimeModel[] = [];
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    // 去掉进度行、当前模型的前导标记（* / >）和表头
    const row = line.replace(/^\s*[*>•]\s*/, "").trim();
    if (!row || /^fetching\b/i.test(row)) continue;
    const cols = row.split(/\s{2,}|\t+/).filter(Boolean);
    const id = cols[0];
    // 分隔线是按列画的（"-----  ---"），要逐列判断，不能只看整行
    if (!id || /^[-=]+$/.test(id) || !/^[\w./:-]+$/.test(id)) continue;
    if (/^(model|models|name|id|alias)$/i.test(id)) continue; // 表头
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: cols[1] && !/^\d/.test(cols[1]) ? cols[1] : id, note: cols.slice(2).join(" · ") || undefined });
  }
  // 列得出模型就说明登录是通的
  return { login: models.length ? { ok: true, method: "Google 登录" } : { ok: false, method: text.split("\n")[0]?.slice(0, 120) || "没有列出可用模型" }, models };
}

/** 每个 CLI 在本机的登录状态（读配置目录，不读取也不返回任何密钥内容） */
export function runtimeLogin(id: string): RuntimeLogin | null {
  const dir = join(homedir(), CONFIG_DIRS[id] ?? "");
  try {
    if (id === "codex") {
      const f = join(dir, "auth.json");
      return existsSync(f) ? parseCodexAuth(readFileSync(f, "utf8")) : { ok: false, method: "未登录" };
    }
    if (id === "pi") {
      // 登录凭据在 auth.json（pi auth login 写入，只看有哪些供应商，不读内容）；models.json 里也可能直接配了 apiKey
      const auth = join(dir, "agent", "auth.json");
      const providers = existsSync(auth) ? piAuthProviders(readFileSync(auth, "utf8")) : [];
      if (providers.length) return { ok: true, method: `已登录 ${providers.join("、")}` };
      const f = join(dir, "agent", "models.json");
      return existsSync(f) ? parsePiAuth(readFileSync(f, "utf8")) : { ok: false, method: "未登录任何供应商（pi auth login）" };
    }
    if (id === "gemini") {
      if (!existsSync(join(dir, "oauth_creds.json"))) return { ok: false, method: "未登录" };
      return { ok: true, method: "Google 登录" };
    }
  } catch {
    return null;
  }
  return null;
}

/** 每个 CLI 在本机的配置概况（目录是否存在、默认模型），用于设置页展示与「直接用本地登录」 */
export function runtimeHomes() {
  return Object.fromEntries(
    Object.entries(CONFIG_DIRS).map(([id, name]) => {
      const dir = join(homedir(), name);
      const exists = existsSync(dir);
      return [id, { dir, exists, model: exists ? readDefaultModel(id, dir) : null }];
    }),
  );
}

/**
 * 各 CLI 可用模型的检测。
 * - codex：`codex debug models` 直接输出模型目录（JSON）
 * - pi：读 ~/.pi/agent/models.json 里配置的各 provider 模型
 * - claude-code：没有列模型的命令，给别名（opus / sonnet / haiku / fable）与配置里的默认模型
 * - gemini：未安装时返回空
 * 只返回模型标识与显示名，绝不返回 apiKey、baseUrl 等敏感信息。
 */
export interface RuntimeModel {
  id: string;
  name?: string;
  note?: string;
}

export interface RuntimeModels {
  models: RuntimeModel[];
  /** 检测方式与注意事项 */
  source: string;
  detectedAt: string;
}

/** 解析 codex debug models 的输出 */
export function parseCodexModels(raw: string): RuntimeModel[] {
  const j = JSON.parse(raw) as { models?: { slug?: string; display_name?: string; visibility?: string; description?: string }[] };
  return (j.models ?? [])
    .filter((m) => m.slug && (m.visibility === undefined || m.visibility === "list"))
    .map((m) => ({ id: String(m.slug), name: m.display_name ?? String(m.slug), note: m.description }));
}

/** pi 里登记的某个模型（provider/model）的上下文窗口；查不到返回 null */
export function piContextWindow(model: string, file = join(homedir(), ".pi/agent/models.json")): number | null {
  const [provider, ...rest] = model.split("/");
  const id = rest.join("/");
  if (!provider || !id) return null;
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as { providers?: Record<string, { models?: { id?: string; contextWindow?: number }[] }> };
    const w = j.providers?.[provider]?.models?.find((m) => m.id === id)?.contextWindow;
    return typeof w === "number" && w > 0 ? w : null;
  } catch { return null; }
}
/**
 * pi 自动压缩：默认等上下文涨到「窗口 - 16K」才压（40 万窗口的模型要到 38 万），
 * 每次调用都带着十几万到几十万的上下文；从新进程续会话、缓存过期时整段重写缓存，一次几十积分。
 * 把压缩点压到 target（默认 10 万，HUB_PI_COMPACT_AT，0 = 不管）：返回这个模型该用的 reserveTokens。
 */
export function piCompactReserve(model: string, window = piContextWindow(model), target = Number(process.env.HUB_PI_COMPACT_AT ?? 100_000)): number | null {
  if (!target || !window || window - target <= 16_384) return null;
  return window - target;
}

/** 解析 pi 的 models.json（providers → models）。
 * 注意：pi 的 --model 需要 `provider/model` 形式，只写模型名会解析失败（auth check 返回 invalid），
 * 所以这里返回带 provider 前缀的完整标识；不同 provider 下的同名模型也不会被去重掉。
 */
export function parsePiModels(raw: string): RuntimeModel[] {
  const j = JSON.parse(raw) as { providers?: Record<string, { models?: { id?: string; name?: string; contextWindow?: number }[] }> };
  const out: RuntimeModel[] = [];
  const seen = new Set<string>();
  for (const [provider, cfg] of Object.entries(j.providers ?? {})) {
    for (const m of cfg.models ?? []) {
      if (!m.id) continue;
      const id = `${provider}/${m.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id, name: m.name ?? m.id, note: `${provider}${m.contextWindow ? ` · ${Math.round(m.contextWindow / 1000)}k 上下文` : ""}` });
    }
  }
  return out;
}

/** Claude Code 的模型别名，以及配置里的默认模型（只读 model 字段，不读令牌） */
export function parseClaudeModels(settingsJson: string | null): RuntimeModel[] {
  const out: RuntimeModel[] = ["opus", "sonnet", "haiku", "fable"].map((id) => ({ id, name: id, note: "别名" }));
  try {
    const j = settingsJson ? (JSON.parse(settingsJson) as { model?: string; env?: { ANTHROPIC_MODEL?: string; ANTHROPIC_SMALL_FAST_MODEL?: string } }) : null;
    const extra = [j?.env?.ANTHROPIC_MODEL, j?.env?.ANTHROPIC_SMALL_FAST_MODEL, j?.model].filter((x): x is string => !!x && !["opus", "sonnet", "haiku", "fable"].includes(x));
    for (const id of [...new Set(extra)]) out.unshift({ id, name: id, note: "来自本机配置" });
  } catch {
    /* 配置不可读时只给别名 */
  }
  return out;
}

const verifyCache = new Map<string, { at: number; data: Record<string, { ok: boolean; note: string }> }>();

/**
 * 逐个验证模型是否真的可用。目前只有 pi 提供这样的命令：
 *   pi auth check --provider <provider> --model <model>  → 输出 ready 或具体错误（例如 model_not_found）
 * 其它底座没有对等命令，返回 null 表示「未知」，不要当成失败。
 */
export async function verifyRuntimeModels(id: string): Promise<Record<string, { ok: boolean; note: string }> | null> {
  if (id !== "pi") return null;
  const hit = verifyCache.get(id);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.data;
  const list = await detectRuntimeModels(id);
  const queue = [...list.models];
  const out: Record<string, { ok: boolean; note: string }> = {};
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (;;) {
      const m = queue.shift();
      if (!m) return;
      const at = m.id.indexOf("/");
      if (at < 0) continue;
      const raw = await exec("pi", ["auth", "check", "--provider", m.id.slice(0, at), "--model", m.id.slice(at + 1)], 25_000);
      out[m.id] = parsePiAuthCheck(raw);
    }
  }));
  verifyCache.set(id, { at: Date.now(), data: out });
  return out;
}

const modelCache = new Map<string, { at: number; data: RuntimeModels }>();

/** 清空所有运行底座相关的缓存：重新加载配置或升级 CLI 后调用 */
export function resetRuntimeCaches() {
  cache = null;
  shellCache.clear();
  modelCache.clear();
  verifyCache.clear();
}

/**
 * 最近一次检测到的某个底座的模型标识（同步读缓存，没检测过返回 null = 不知道）。
 * 兜底换模型时用它排除本机根本没配的模型，免得换过去就报「未登录供应商」。
 */
export function knownRuntimeModels(id: string): string[] | null {
  // Claude Code 没有列模型的命令，列表里只有别名和本机配置里写过的模型；它本身认任何完整模型名（如 claude-opus-5-5），
  // 拿这份不全的列表去拦会把能用的模型判成「本机不可用」
  if (id === "claude-code") return null;
  const hit = modelCache.get(id);
  return hit && hit.data.models.length ? hit.data.models.map((m) => m.id) : null;
}
export async function detectRuntimeModels(id: string, opts: { force?: boolean } = {}): Promise<RuntimeModels> {
  const hit = modelCache.get(id);
  if (!opts.force && hit && Date.now() - hit.at < 5 * 60_000) return hit.data;
  const home = join(homedir(), CONFIG_DIRS[id] ?? "");
  let models: RuntimeModel[] = [];
  let source = "";
  if (id === "codex") {
    const raw = await exec("codex", ["debug", "models"], 20_000);
    if (raw) { try { models = parseCodexModels(raw); source = "codex debug models"; } catch { source = "codex 输出无法解析"; } }
    else source = "无法运行 codex debug models";
  } else if (id === "pi") {
    // 优先用 pi 自己列出的可用模型（含已登录供应商的内置目录）；拿不到时退回 models.json
    const raw = await exec("pi", ["--list-models"], 30_000);
    if (raw) models = parsePiListModels(raw);
    if (models.length) source = "pi --list-models";
    else {
      try {
        models = parsePiModels(readFileSync(join(home, "agent", "models.json"), "utf8"));
        source = "~/.pi/agent/models.json";
      } catch { source = "没有读到 pi 的模型配置"; }
    }
  } else if (id === "antigravity") {
    // agy models 在账号受限 / 网络不通时要约 45 秒才自己失败：这里是用户主动点「检测模型」，等得起
    const { login, models: list } = parseAgyModels(await exec("agy", ["models"], 50_000, { force: true }));
    models = list;
    source = list.length ? "agy models" : login?.ok === false ? `agy models：${login.method}` : "无法运行 agy models";
  } else if (id === "claude-code") {
    let json: string | null = null;
    try { json = readFileSync(join(home, "settings.json"), "utf8"); } catch { /* 无配置 */ }
    models = parseClaudeModels(json);
    source = "别名 + 本机配置（实际可用模型取决于登录账号）";
  } else {
    source = "该底座暂不支持模型检测";
  }
  const data: RuntimeModels = { models, source, detectedAt: new Date().toISOString() };
  modelCache.set(id, { at: Date.now(), data });
  return data;
}
