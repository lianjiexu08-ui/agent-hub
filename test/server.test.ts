/**
 * HTTP 层冒烟测试：面板与拆分后的静态资源，不访问网络。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";
import { Runtime } from "../src/runtime.ts";
import { simulatedLLM } from "../src/simulate.ts";
import { createApp } from "../src/server.ts";

const store = new Store(":memory:");
const runtime = new Runtime(store, simulatedLLM({ delayMs: [1, 1] }), { maxConcurrency: 2, maxDepth: 2, maxHops: 2 });
const app = createApp(store, runtime);
after(() => void runtime.mcp.closeAll());

test("面板返回 HTML，并引用拆分后的样式与脚本", async () => {
  const res = await app.request("/");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  const html = await res.text();
  assert.match(html, /<link rel="stylesheet" href="\/assets\/styles\.css">/);
  // 前端按板块拆成多个普通脚本，按顺序加载：基础函数在最前，启动代码在最后
  const scripts = [...html.matchAll(/<script src="\/assets\/([\w-]+\.js)" defer><\/script>/g)].map((m) => m[1]);
  assert.equal(scripts[0], "core-base.js");
  assert.equal(scripts.at(-1), "core-boot.js");
  for (const f of scripts) assert.equal((await app.request(`/assets/${f}`)).status, 200, f);
  assert.ok(!html.includes("<style>"), "样式已从 index.html 拆出");
});

test("静态资源：CSS 与 JS 可直接访问且类型正确", async () => {
  const css = await app.request("/assets/styles.css");
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type") ?? "", /text\/css/);
  assert.match(await css.text(), /--accent/);

  const js = await app.request("/assets/core-views.js");
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type") ?? "", /javascript/);
  assert.match(await js.text(), /function showView/);
});

test("静态资源：未知文件与路径穿越返回 404", async () => {
  for (const path of ["/assets/missing.js", "/assets/..%2F..%2Fpackage.json", "/assets/..%2Fsrc%2Fserver.ts", "/assets/app.txt"]) {
    const res = await app.request(path);
    assert.equal(res.status, 404, path);
  }
});

test("状态接口与 RPC：客户端支持时压缩返回", async () => {
  const big = { issues: Array.from({ length: 500 }, (_, n) => ({ id: n, title: "工作项标题", status: "in_progress" })) };
  const withData = createApp(store, runtime, undefined, { state: async () => big, rpc: async () => big });
  const res = await withData.request("/api/state", { headers: { "accept-encoding": "gzip" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-encoding"), "gzip");
  const plain = await withData.request("/api/state");
  assert.equal(plain.headers.get("content-encoding"), null, "不支持压缩的客户端照常拿原文");
  assert.equal((await plain.json()).issues.length, 500);
});
