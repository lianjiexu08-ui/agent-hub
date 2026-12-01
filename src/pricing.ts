/** 每百万 tokens 的美元价格（输入 / 输出），用于估算花费与预算控制 */
const PRICES: Record<string, [number, number]> = {
  "claude-fable-5-2": [8, 40],
  "claude-opus-5-5": [4, 20],
  "claude-opus-5": [5, 25],
  "claude-sonnet-5-5": [2, 10],
  "claude-haiku-5-5": [0.1, 0.5],
};

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** 自定义模型的价格由设置提供（每百万 tokens 的输入 / 输出美元） */
let resolver: ((model: string) => [number, number] | null) | null = null;
export function setPriceResolver(fn: ((model: string) => [number, number] | null) | null) { resolver = fn; }

/** CLI 底座（pi 等）的模型价格：每百万 tokens，分新输入 / 缓存读 / 缓存写 / 输出。单位与预算一致 */
export interface CliPrice { input: number; output: number; cacheRead?: number; cacheWrite?: number }
let cliResolver: ((model: string) => CliPrice | null) | null = null;
export function setCliPriceResolver(fn: ((model: string) => CliPrice | null) | null) { cliResolver = fn; }
/**
 * pi 等 CLI 一次模型调用的花费。pi 只在 models.json 配了价格时才给 cost（网关模型通常没配，一直是 0），
 * Hub 就看不见这些花费、预算熔断也拦不住。没配价格时按 Hub 设置里的价格算；都没有按 $4 / $20 估。
 * 缓存读按输入的 1/10、缓存写按输入的 1.25 倍（未单独配置时）。
 */
export function cliCostOf(model: string, u: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }): number {
  const bare = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
  const p = cliResolver?.(model) ?? cliResolver?.(bare) ?? (PRICES[bare] ? { input: PRICES[bare][0], output: PRICES[bare][1] } : { input: 4, output: 20 });
  const read = p.cacheRead ?? p.input * 0.1, write = p.cacheWrite ?? p.input * 1.25;
  return ((u.input ?? 0) * p.input + (u.cacheRead ?? 0) * read + (u.cacheWrite ?? 0) * write + (u.output ?? 0) * p.output) / 1_000_000;
}

export function costOf(model: string, u: Usage): number {
  const [i, o] = resolver?.(model) ?? PRICES[model] ?? [4, 20];
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  return (u.input_tokens * i + cacheRead * i * 0.1 + cacheWrite * i * 1.25 + u.output_tokens * o) / 1_000_000;
}
