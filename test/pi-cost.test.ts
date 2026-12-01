/**
 * pi 的花费：网关模型在 pi 里没配价格（cost 一直是 0），按 Hub 设置的价格算，预算熔断才拦得住。
 * 余额不足：按 6 小时算、单独归类，不再每 15 分钟拉起工作项去撞。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { cliCostOf, setCliPriceResolver } from "../src/pricing.ts";
import { balanceExhausted, quotaReset, downKind, BALANCE_WAIT_MS } from "../src/transient.ts";

test("按设置的价格算：新输入、缓存读、缓存写、输出分开计", () => {
  setCliPriceResolver((m) => (m === "cloudrouter-openai/gpt-6.2-astra" ? { input: 59.7, cacheRead: 2.4, cacheWrite: 59.7, output: 228 } : null));
  // 网关账单上的一条：新输入 3、输出 334、缓存读 159.2K、缓存写 3.0K → 0.637
  const c = cliCostOf("cloudrouter-openai/gpt-6.2-astra", { input: 3, output: 334, cacheRead: 159_200, cacheWrite: 3_000 });
  assert.ok(Math.abs(c - 0.637) < 0.01, String(c));
  // 没配价格：按 $4 / $20 估，缓存读 1/10、写 1.25 倍，不再是 0
  assert.ok(cliCostOf("x/unknown", { input: 1_000_000 }) === 4);
  assert.ok(cliCostOf("x/unknown", { cacheRead: 1_000_000 }) === 0.4);
  setCliPriceResolver(null);
});

test("余额不足：认得出，按 6 小时等，界面上单独显示", () => {
  const e = '429: {"code":"insufficient_quota","message":"当前额度不足以覆盖预估消费，请联系管理员追加额度后重试"}';
  assert.equal(balanceExhausted(e), true);
  assert.equal(balanceExhausted("429 Too Many Requests"), false, "限流不是余额不足");
  const at = new Date("2026-12-01T00:00:00Z");
  assert.equal(+quotaReset(e, at)! - +at, BALANCE_WAIT_MS);
  assert.equal(downKind(e), "余额不足");
});
