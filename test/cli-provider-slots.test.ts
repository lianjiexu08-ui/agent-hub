/**
 * 同一底座下按模型厂商单独限并发：Kimi 满了只让 Kimi 的任务排队，GLM 的任务照常拿到槽位。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { CliRunner } from "../src/cli.ts";
import { Runtime } from "../src/runtime.ts";
import { Store } from "../src/db.ts";
import { Settings } from "../src/settings.ts";

test('CLI 和内置 API 共享模型总并发，取消等待释放已获取的下层槽', async () => {
  const store=new Store(':memory:'), settings=new Settings(store); let called=0;
  const runtime=new Runtime(store,{create:async()=>{called++; return {content:[{type:'text',text:'OK'}]} as never;}},{maxConcurrency:4,maxHops:2,maxDepth:2});
  runtime.setConcurrency(4,1);
  const runner=new CliRunner(settings,{tmpDir:'/tmp',cwdFor:()=>null,hubUrl:()=>'',totalSlots:runtime.totalSlots});
  const release=await runner.acquire('pi',1,new AbortController().signal,'a/x');
  const query=runtime.quickAsk('internal','hi'); await new Promise(r=>setImmediate(r));
  assert.equal(called,0);assert.equal(runtime.concurrency().total.waiting,1);
  release(); assert.equal(await query,'OK');assert.equal(runtime.concurrency().total.running,0);
});

test("给运行中的模型增加上限只约束该模型；取消排队和取消限额不会漏槽位", async () => {
  const settings = new Settings(new Store(":memory:"));
  const cfg = { template: "pi", max: 4, providers: { a: 3 } };
  settings.patch({ runtimes: { pi: cfg } });
  const cli = new CliRunner(settings, { tmpDir: "/tmp", hubUrl: () => "", cwdFor: () => null });
  const sig = new AbortController().signal;
  const release = await cli.acquire("pi", 1, sig, "a/x");
  settings.patch({ runtimes: { pi: { ...cfg, modelLimits: { "a/x": 1 } } } });
  assert.equal(cli.busy("pi", "a/x"), true);
  const ac = new AbortController();
  const waits: (string | null)[] = [];
  const blocked = cli.acquire("pi", 1, ac.signal, "a/x", (reason) => waits.push(reason));
  assert.deepEqual(waits, ["模型 a/x"]);
  assert.equal(cli.queued("pi", "a/x"), 1);
  (await cli.acquire("pi", 1, sig, "a/y"))();
  ac.abort(); await assert.rejects(blocked);
  assert.deepEqual(waits, ["模型 a/x", null]);
  const next = cli.acquire("pi", 1, sig, "a/x");
  settings.patch({ runtimes: { pi: cfg } }); cli.pump();
  (await next)(); release();
  assert.equal(cli.stats().pi.running, 0);
});

test("按厂商限并发：Kimi 满了不堵 GLM，释放后排队的 Kimi 任务拿到槽位", async () => {
  const settings = new Settings(new Store(":memory:"));
  settings.patch({ runtimes: { pi: { template: "pi", max: 4, providers: { "kimi-coding": 1 } } } });
  const cli = new CliRunner(settings, { tmpDir: "/tmp", hubUrl: () => "", cwdFor: () => null });
  const sig = new AbortController().signal;
  const k1 = await cli.acquire("pi", 1, sig, "kimi-coding/k3.1-pro");
  let k2got = false;
  const k2 = cli.acquire("pi", 1, sig, "kimi-coding/k3.1-pro").then((r) => { k2got = true; return r; });
  const g = await Promise.race([cli.acquire("pi", 1, sig, "zai/glm-5.4"), new Promise((r) => setTimeout(() => r(null), 500))]);
  assert.ok(g, "GLM 不受 Kimi 上限影响");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(k2got, false, "第二个 Kimi 任务在排队");
  assert.equal(cli.stats().pi.running, 2, "排队的 Kimi 任务没有占底座槽位");
  k1();
  (await k2)();
  assert.equal(k2got, true);
});
