import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { memoryState } from "../src/host-health.ts";
import { setupWork } from "./helpers.ts";

test("测试脚手架默认隔离宿主机内存，专项测试再显式设置", () => {
  const { work } = setupWork();
  assert.equal(work.memAvailable(), null);
});

test("内存规则：任一条件命中就阻止启动，恰好达到百分比也拦截；拒绝非法规则", () => {
  const { settings } = setupWork();
  const p = { maxUsedPercent: 90, minAvailableMb: 100 };
  assert.match(memoryState(10000, 1000, p).reason!, /达到/);
  assert.equal(memoryState(10000, 1001, p).reason, null);
  assert.match(memoryState(150, 99, p).reason!, /最低保留/);
  assert.throws(() => settings.patch({ memoryPolicy: { ...p, maxUsedPercent: 101 } }));
  settings.patch({ memoryPolicy: p }); assert.deepEqual(settings.get().memoryPolicy, p);
});
test("已排队的 CLI 拿到槽位前内存升高：归还槽位，不启动；恢复后继续，等待期间可取消", async () => {
  const { runtime } = setupWork({ agents: [{ name: "dev", runtime: "pi" }] });
  let blocked = false, acquired = 0, released = 0, ran = 0;
  runtime.memoryGate = () => blocked ? "内存告警" : null;
  runtime.cli = { acquire: async () => { if (++acquired === 1) blocked = true; return () => { released++; }; }, run: async () => { ran++; return { result: "ok" }; } };
  const t = runtime.submit("dev", "执行");
  try {
    for (let i=0; i<100 && !runtime.memoryWaiting.has(t.id); i++) await sleep(10);
    assert.ok(runtime.memoryWaiting.has(t.id)); assert.equal(ran, 0); assert.equal(released, 1);
    const other = runtime.submit("dev", "取消"); await sleep(30); assert.ok(runtime.memoryWaiting.has(other.id)); runtime.cancel(other.id);
    await sleep(10); assert.ok(!runtime.memoryWaiting.has(other.id)); assert.equal(acquired, 1);
    blocked = false; assert.equal((await runtime.waitFor(t.id, 5500)).status, "completed"); assert.equal(ran, 1);
  } finally { runtime.cancel(t.id); blocked = false; }
});
