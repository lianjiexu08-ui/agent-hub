/**
 * 网络 / 服务端抖动类错误：连接超时、连接被重置、DNS 临时失败、网关 5xx、限流、模型过载。
 * 这类错误重试大概率就好，不该让一次运行失败、更不该让工作项从头再来。
 */
const TRANSIENT = /timed? ?out|timeout|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN|no internet route|EPIPE|socket hang up|UND_ERR|fetch failed|network|concurren(?:t|cy) (?:request )?limit|overloaded|rate.?limit|too many requests|\b(429|500|502|503|504|529)\b/i;

/** 订阅 / 接口额度用完（如「5 小时额度」）：要等到恢复时间，短间隔重试没用，交给工作项层面「等额度恢复后续跑」 */
const QUOTA = /usage limit|quota|limit (?:reached|exceeded)|额度|限额/i;

export function isTransientError(e: unknown): boolean {
  const err = e as { name?: string; status?: number; message?: string; cause?: { code?: string; message?: string } } | string | null | undefined;
  if (!err) return false;
  if (typeof err === "string") return TRANSIENT.test(err) && !QUOTA.test(err);
  if (err.name === "AbortError") return false; // 人主动停止
  if (QUOTA.test(err.message ?? "")) return false;
  if (typeof err.status === "number" && [408, 429, 500, 502, 503, 504, 529].includes(err.status)) return true;
  return TRANSIENT.test(`${err.message ?? ""} ${err.cause?.code ?? ""} ${err.cause?.message ?? ""}`);
}

/** 第 n 次重试前等多久：5s、15s、30s、60s、120s、180s…（封顶 3 分钟） */
export const backoffMs = (n: number) => [5, 15, 30, 60, 120][n] ?? 180;

/**
 * CLI 运行遇到网络抖动时，同一个模型就地重试，退避 5s、10s、20s、30s、1min…（约 13 分钟）。
 * 网关偶尔连不上是常态，为此换模型（甚至换到一个本机没配好的模型上）代价远大于多等一会儿。
 * 整个梯子走完还不通，才认为真的不可用、去换模型。
 */
export const CLI_RETRY_MS = [5_000, 10_000, 20_000, 30_000, 60_000, 60_000, 120_000, 120_000, 180_000, 180_000];

/** 并发超限：不是连不上，是这家现在忙。等它不如直接换一个有空位的模型 */
export const concurrencyLimited = (e: string | null | undefined) => /concurren(?:t|cy) (?:request )?limit/i.test(e ?? "");

/**
 * 这个错误该不该「原地等一会儿再用同一个模型试」：
 * 连不上、服务端 5xx、限流这类等一等就好；额度用完、并发超限换模型更快，任务本身的问题重试也没用。
 */
export const retryInPlace = (e: string | null | undefined) => isTransientError(e) && !quotaReset(e) && !concurrencyLimited(e);

/** 可被中止的等待 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((res, rej) => {
    if (signal?.aborted) return rej(Object.assign(new Error("aborted"), { name: "AbortError" }));
    const t = setTimeout(res, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); rej(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
  });
}

/**
 * 运行失败是不是模型订阅 / 接口的额度用完了（5 小时额度、限流等）。是的话返回预计恢复的时间，否则 null。
 * 认得的写法：「reset at 2026-11-26 16:16:42」（无时区按本机时间）、ISO 时间、「limit reached|<unix 秒>」（Claude Code）、
 * 「try again in 30 minutes / 45s」「resets in 2h」；认出是额度问题但没给时间时，按 15 分钟后再试。
 */
/**
 * 账户余额不足（网关按预估消费拦截、需要人追加额度）。和限流 / 5 小时额度不同：不会自己恢复，
 * 定时重试只会每 15 分钟把所有单拉起来、带着十几万上下文去撞一次（11-30 夜里 289 次）。
 * 这类按长时间算（6 小时），由 Hub 用极小的请求探额度，探通了再统一恢复。
 */
export function balanceExhausted(error: string | null | undefined): boolean {
  return /insufficient_quota|insufficient[_ ](?:balance|credit|funds)|额度不足|追加额度|余额不足|credit balance is too low/i.test(error ?? "");
}
export const BALANCE_WAIT_MS = 6 * 3600_000;

export function quotaReset(error: string | null | undefined, failedAt: Date = new Date()): Date | null {
  const e = error ?? "";
  if (balanceExhausted(e)) return new Date(+failedAt + BALANCE_WAIT_MS);
  if (!/usage limit|rate.?limit|quota|limit (?:reached|exceeded)|hit your .{0,30}limit|too many requests|\b429\b|额度|限额|限流/i.test(e)) return null;
  const at = e.match(/reset(?:s)? (?:at|on)\s*:?\s*(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/i);
  if (at) { const d = new Date(at[1].replace(" ", "T")); if (!isNaN(+d)) return d; }
  // Claude Code：「You've hit your 5-hour limit · resets 3:50am (Asia/Shanghai)」「resets Mon 9am (…)」
  const clock = e.match(/resets?\s+(?:at\s+)?(?:(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b\s*(?:\(([^)]+)\))?/i);
  if (clock) {
    let h = Number(clock[2]) % 12;
    if (clock[4].toLowerCase() === "pm") h += 12;
    const d = nextClock(failedAt, h, Number(clock[3] ?? 0), clock[5], clock[1]);
    if (d) return d;
  }
  const epoch = e.match(/limit reached\|(\d{10})/i);
  if (epoch) return new Date(Number(epoch[1]) * 1000);
  const rel = e.match(/(?:try again|retry|reset(?:s)?) in (?:about )?(\d+(?:\.\d+)?)\s*(h|hours?|m|min(?:ute)?s?|s|sec(?:ond)?s?)\b/i);
  if (rel) { const n = Number(rel[1]); const unit = rel[2][0].toLowerCase(); return new Date(+failedAt + n * (unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1000)); }
  return new Date(+failedAt + 15 * 60_000);
}

/**
 * 是不是「这个模型 / 厂商现在用不了」：额度用完、并发超限、鉴权失败、网络或服务端故障（CLI 自己已经重试过了）。
 * 这类失败换一个底座或模型就能继续；任务本身的问题（测试不过、需求不清、超过轮数）不算。
 */
export function providerDown(error: string | null | undefined): boolean {
  const e = error ?? "";
  return !!quotaReset(e) || isTransientError(e) || /\b(401|403)\b|unauthori[sz]ed|forbidden|access_terminated|authentication|invalid.{0,20}api.?key|api.?key.{0,20}invalid|not logged in|please run .{0,20}login|use \/login|log into a provider|no api key|credit balance|model.{0,20}not (?:found|exist|support)|model_not_found|unknown model|no such model|invalid model/i.test(e);
}

/** 用不了的模型多久内不再派活：额度按预计恢复时间，其他情况先避开几分钟 */
export function downUntil(error: string | null | undefined, now = new Date(), strikes = 1): number {
  const q = quotaReset(error, now);
  if (q) return +q;
  if (/concurren(?:t|cy) (?:request )?limit/i.test(error ?? "")) return +now + 2 * 60_000;
  // 临时故障先避开 3 分钟；一小时内反复出现（第 3 次起）再多避一会儿。
  // 上限只到 5 分钟：网关偶尔连不上是常态，避开太久会让所有用这个模型的智能体一起停工
  if (isTransientError(error)) return +now + (strikes >= 3 ? 5 : 3) * 60_000;
  // 未配置、未登录、模型不存在、Key 无效：人不处理就不会好，24 小时内不再拿它兜底（可在设置里手动恢复）
  return +now + 24 * 3600_000;
}
/** 不可用原因的简短分类，给界面看 */
export function downKind(error: string | null | undefined): string {
  const e = error ?? "";
  if (balanceExhausted(e)) return "余额不足";
  if (quotaReset(e)) return "额度用完";
  if (/concurren(?:t|cy) (?:request )?limit/i.test(e)) return "并发超限";
  if (/use \/login|log into a provider|not logged in|please run .{0,20}login|no api key/i.test(e)) return "本机未配置该供应商";
  if (/model.{0,20}not (?:found|exist|support)|model_not_found|unknown model|no such model|invalid model/i.test(e)) return "模型不存在";
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|authentication|invalid.{0,20}api.?key|api.?key.{0,20}invalid|credit balance|access_terminated/i.test(e)) return "鉴权失败";
  if (isTransientError(e)) return "网络或服务端故障";
  return "不可用";
}

const DOW = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/** failedAt 之后、在时区 tz（缺省本机）里第一个 h:m（指定星期几时取那一天） */
function nextClock(failedAt: Date, h: number, m: number, tz?: string, dow?: string): Date | null {
  const zone = tz && (() => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz; } catch { return undefined; } })();
  // 某个 UTC 时刻在 tz 里的「墙上时间」各分量
  const wall = (t: number) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" }).formatToParts(t).map((p) => [p.type, p.value]));
    return { y: +parts.year, mo: +parts.month, d: +parts.day, h: +parts.hour, mi: +parts.minute, wd: String(parts.weekday).toLowerCase().slice(0, 3) };
  };
  const base = wall(+failedAt);
  for (let add = 0; add <= 7; add++) {
    // 先当作 UTC 算，再用该时刻在 tz 的偏移修正（夏令时边界误差可忽略）
    const guess = Date.UTC(base.y, base.mo - 1, base.d + add, h, m);
    const w = wall(guess);
    const offset = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) - guess;
    const t = guess - offset;
    if (t <= +failedAt) continue;
    if (dow && wall(t).wd !== dow.toLowerCase().slice(0, 3)) continue;
    return new Date(t);
  }
  return null;
}
