/**
 * 回收智能体运行结束后留下的进程：只认 HUB_TASK_ID，任务结束超过宽限期的才动；先 TERM、30 秒后还活着再 KILL。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findLeftovers, reapLeftovers, findHogs, memAvailableMb } from "../src/reaper.ts";

function fakeProc(procs: Record<number, { env: string; cmd: string; pages?: number }>) {
  const dir = mkdtempSync(join(tmpdir(), "hub-proc-"));
  for (const [pid, p] of Object.entries(procs)) {
    mkdirSync(join(dir, pid));
    writeFileSync(join(dir, pid, "environ"), p.env.split(" ").join("\0"));
    writeFileSync(join(dir, pid, "cmdline"), p.cmd.split(" ").join("\0"));
    writeFileSync(join(dir, pid, "statm"), `100 ${p.pages ?? 256} 0`);
  }
  mkdirSync(join(dir, "self"));
  return dir;
}

test("只认 HUB_TASK_ID：任务结束超过宽限期的才算遗留；还在跑的、刚结束的、人开的进程都不动", () => {
  const now = Date.parse("2026-11-30T10:00:00Z");
  const dir = fakeProc({
    101: { env: "PATH=/bin HUB_TASK_ID=done-old", cmd: "node nuxt.mjs dev --port 8131", pages: 512_000 },
    102: { env: "HUB_TASK_ID=running", cmd: "pi -p ..." },
    103: { env: "HUB_TASK_ID=done-just", cmd: "vitest" },
    104: { env: "PATH=/bin HOME=/home/x", cmd: "zsh" },
    105: { env: "HUB_TASK_ID=unknown", cmd: "node x" },
  });
  const ended = (id: string) => ({ "done-old": now - 10 * 60_000, "done-just": now - 10_000 } as Record<string, number>)[id] ?? null;
  const list = findLeftovers(ended, 60_000, now, dir);
  assert.deepEqual(list.map((x) => x.pid), [101]);
  assert.equal(list[0].taskId, "done-old");
  assert.match(list[0].cmd, /nuxt\.mjs dev --port 8131/);
  assert.equal(list[0].rssMb, 2000);
});

test("先 SIGTERM；30 秒内不重复发；还活着再 SIGKILL；退出了就忘掉", () => {
  const sent: string[] = [];
  const kill = (pid: number, sig: string) => { sent.push(`${pid}:${sig}`); };
  const termed = new Map<number, number>();
  const x = [{ pid: 7, taskId: "t", cmd: "nuxt dev", rssMb: 2000 }];
  reapLeftovers(x, termed, 0, kill);
  reapLeftovers(x, termed, 10_000, kill);
  reapLeftovers(x, termed, 31_000, kill);
  assert.deepEqual(sent, ["7:SIGTERM", "7:SIGKILL"]);
  reapLeftovers([], termed, 40_000, kill);
  assert.equal(termed.size, 0, "进程没了就不再记着");
});

test("失控进程：只认还在跑的任务拉起的、超过上限的进程；智能体 CLI 本身、人开的进程、已结束任务的都不算", () => {
  const GB = 262_144; // statm 第二列是页数，4 KB 一页
  const dir = fakeProc({
    201: { env: "HUB_TASK_ID=run", cmd: "node vitest.mjs run --root / x.test.ts", pages: 7 * GB },
    202: { env: "HUB_TASK_ID=run", cmd: "node vitest.mjs run a.test.ts", pages: GB },
    203: { env: "HUB_TASK_ID=run", cmd: "claude -p 你被分配了工作项", pages: 5 * GB },
    204: { env: "HUB_TASK_ID=run", cmd: "/usr/bin/pi -p x", pages: 5 * GB },
    205: { env: "HOME=/home/x", cmd: "node nuxt.mjs dev --port 8100", pages: 6 * GB },
    206: { env: "HUB_TASK_ID=done", cmd: "node nuxt.mjs dev", pages: 6 * GB },
  });
  const list = findHogs((id) => id === "run", 4096, dir);
  assert.deepEqual(list.map((x) => x.pid), [201]);
  assert.equal(list[0].rssMb, 7168);
});

test("可用内存：读 /proc/meminfo 的 MemAvailable，读不到返回 null", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-proc-"));
  assert.equal(memAvailableMb(dir), null);
  writeFileSync(join(dir, "meminfo"), "MemTotal:       32000000 kB\nMemFree:         1000000 kB\nMemAvailable:    3145728 kB\n");
  assert.equal(memAvailableMb(dir), 3072);
});
