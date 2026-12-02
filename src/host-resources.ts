import { cpus, hostname, arch } from "node:os";
import { statfsSync, readFileSync } from "node:fs";
import { resolve, parse } from "node:path";
import { performance } from "node:perf_hooks";

type Counters = { ms: number; cores: number; total: number; idle: number; read: number | null; write: number | null };
export function resourceRates(prev: Counters | null, cur: Counters) {
  const dt = prev ? (cur.ms - prev.ms) / 1000 : 0;
  const total = prev ? cur.total - prev.total : 0, idle = prev ? cur.idle - prev.idle : 0;
  const cpuIdle = prev && dt > 0 && dt < 30 && prev.cores === cur.cores && total > 0 && idle >= 0 && idle <= total ? 100 * idle / total : null;
  const rate = (a: number | null, b: number | null) => a !== null && b !== null && b >= a && dt > 0 && dt < 30 ? (b - a) / dt : null;
  return { cpuIdle, cpuUsed: cpuIdle === null ? null : 100 - cpuIdle, readBps: rate(prev?.read ?? null, cur.read), writeBps: rate(prev?.write ?? null, cur.write) };
}
function volume(label: string, path: string) {
  try {
    const { bsize, blocks, bfree, bavail } = statfsSync(path);
    if (!(blocks > 0 && bsize > 0)) throw Error();
    const used = (blocks - bfree) * bsize, available = bavail * bsize;
    return { label, path, total: blocks * bsize, available, used, percent: used + available > 0 ? 100 * used / (used + available) : null };
  } catch { return { label, path, total: null, available: null, used: null, percent: null }; }
}
let prev: Counters | null = null;
let latest = resourceRates(null, { ms: 0, cores: 0, total: 0, idle: 0, read: null, write: null });
export function hostResources(dataDir: string) {
  const ms = performance.now(), cores = cpus();
  // 多个浏览器同时轮询时共用同一时间窗口，避免近零间隔的失真采样。
  if (!prev || ms - prev.ms >= 1000) {
    let io = "";
    if (process.platform === "linux") try { io = readFileSync("/proc/self/io", "utf8"); } catch { /* 权限不足 */ }
    const counter = (key: string) => { const m = new RegExp(`^${key}:\\s*(\\d+)`, "m").exec(io); return m ? Number(m[1]) : null; };
    const cur = { ms, cores: cores.length, total: cores.reduce((n,c) => n + Object.values(c.times).reduce((a,b) => a+b, 0), 0), idle: cores.reduce((n,c) => n+c.times.idle, 0), read: counter("read_bytes"), write: counter("write_bytes") };
    latest = resourceRates(prev, cur); prev = cur;
  }
  return { nodeId: process.env.HUB_NODE_ID || hostname(), architecture: arch(), cpuModel: cores[0]?.model ?? null, ioSupported: prev?.read != null && prev?.write != null, ...latest,
    volumes: [volume("系统盘", parse(process.cwd()).root), volume("Hub 数据盘", resolve(dataDir))] };
}
