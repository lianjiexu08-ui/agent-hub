/**
 * 回收智能体运行结束后留下的进程。
 *
 * 智能体为了自测会自己起 `nuxt dev`、vitest、浏览器……这些进程通常脱离了 CLI 的进程组
 * （后台运行、setsid），CLI 退出时不会跟着结束，Hub 也不知道它们存在。单子停了服务还开着，
 * 一个 2～3 GB，越积越多，最后把机器的内存吃光（2026-11-30 发生过 OOM）。
 *
 * 认法：Hub 启动 CLI 时给了环境变量 HUB_TASK_ID，它拉起的所有子孙进程都继承了这个变量。
 * 某个进程带的 HUB_TASK_ID 对应的任务已经结束一段时间，就是没人要的遗留进程。
 * 只认这个标记，不按工作目录扫：人在工作目录里开的终端、Hub 自己起的预览都不会误杀。
 * 只在 Linux 上生效（读 /proc）。
 */
import { readdirSync, readFileSync } from "node:fs";

export interface Leftover { pid: number; taskId: string; cmd: string; rssMb: number }

/** 列出带 HUB_TASK_ID、且对应任务已经结束的进程。ended(taskId) 返回任务结束时间（毫秒），还在跑或查不到返回 null */
export function findLeftovers(ended: (taskId: string) => number | null, graceMs = 60_000, now = Date.now(), procDir = "/proc"): Leftover[] {
  if (process.platform !== "linux" && procDir === "/proc") return [];
  const out: Leftover[] = [];
  let pids: string[];
  try { pids = readdirSync(procDir).filter((p) => /^\d+$/.test(p)); } catch { return []; }
  for (const p of pids) {
    const pid = Number(p);
    if (pid === process.pid) continue;
    let env: string;
    try { env = readFileSync(`${procDir}/${p}/environ`, "latin1"); } catch { continue; } // 别人的进程 / 已退出
    const m = /(?:^|\0)HUB_TASK_ID=([^\0]+)/.exec(env);
    if (!m) continue;
    const at = ended(m[1]);
    if (at == null || now - at < graceMs) continue;
    let cmd = "", rssMb = 0;
    try { cmd = readFileSync(`${procDir}/${p}/cmdline`, "utf8").replace(/\0/g, " ").trim(); } catch { /* 刚退出 */ }
    try { rssMb = Math.round((Number(readFileSync(`${procDir}/${p}/statm`, "utf8").split(" ")[1]) * 4096) / 2 ** 20); } catch { /* 刚退出 */ }
    out.push({ pid, taskId: m[1], cmd, rssMb });
  }
  return out;
}

/**
 * 结束遗留进程：先 SIGTERM，上一轮已经发过 SIGTERM 还活着的再 SIGKILL。
 * termed 由调用方保存（pid → 首次 SIGTERM 的时间），跨轮记住。
 */
export function reapLeftovers(list: Leftover[], termed: Map<number, number>, now = Date.now(), kill: (pid: number, sig: NodeJS.Signals) => void = (pid, sig) => process.kill(pid, sig)): Leftover[] {
  const alive = new Set(list.map((x) => x.pid));
  for (const pid of [...termed.keys()]) if (!alive.has(pid)) termed.delete(pid);
  const done: Leftover[] = [];
  for (const x of list) {
    const first = termed.get(x.pid);
    const sig: NodeJS.Signals = first != null && now - first >= 30_000 ? "SIGKILL" : "SIGTERM";
    if (sig === "SIGTERM" && first != null) continue; // 已经发过 SIGTERM，给它 30 秒自己退
    try { kill(x.pid, sig); done.push(x); } catch { /* 已退出或无权限 */ }
    if (first == null) termed.set(x.pid, now);
  }
  return done;
}

/** 本机可用内存（MB，读 /proc/meminfo 的 MemAvailable）；读不到（非 Linux）返回 null */
export function memAvailableMb(procDir = "/proc"): number | null {
  if (process.platform !== "linux" && procDir === "/proc") return null;
  try {
    const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(readFileSync(`${procDir}/meminfo`, "utf8"));
    return m ? Math.round(Number(m[1]) / 1024) : null;
  } catch { return null; }
}

/** 智能体本身（CLI）的进程：不在失控进程之列，结束它等于结束这次运行 */
const AGENT_CLI = /^(?:\S*\/)?(?:claude|pi|codex|gemini|agy)(?:\s|$)/;

/**
 * 列出还在跑的任务拉起的、内存超过 limitMb 的进程（智能体自测起的 vitest、nuxt、浏览器……）。
 * 12-02 OPS-497 跑了 `vitest run --root /`，22 分钟吃到 7 GB，把整机拖进换页、卡死。
 * 智能体 CLI 自己不算；没带 HUB_TASK_ID 的（人开的终端、Hub 起的预览）不动。
 */
export function findHogs(running: (taskId: string) => boolean, limitMb: number, procDir = "/proc"): Leftover[] {
  if (process.platform !== "linux" && procDir === "/proc") return [];
  const out: Leftover[] = [];
  let pids: string[];
  try { pids = readdirSync(procDir).filter((p) => /^\d+$/.test(p)); } catch { return []; }
  for (const p of pids) {
    const pid = Number(p);
    if (pid === process.pid) continue;
    let rssMb: number;
    try { rssMb = Math.round((Number(readFileSync(`${procDir}/${p}/statm`, "utf8").split(" ")[1]) * 4096) / 2 ** 20); } catch { continue; }
    if (rssMb < limitMb) continue; // 先看内存再读环境变量：绝大多数进程到这里就跳过了
    let env: string;
    try { env = readFileSync(`${procDir}/${p}/environ`, "latin1"); } catch { continue; }
    const m = /(?:^|\0)HUB_TASK_ID=([^\0]+)/.exec(env);
    if (!m || !running(m[1])) continue;
    let cmd = "";
    try { cmd = readFileSync(`${procDir}/${p}/cmdline`, "utf8").replace(/\0/g, " ").trim(); } catch { continue; }
    if (AGENT_CLI.test(cmd)) continue;
    out.push({ pid, taskId: m[1], cmd, rssMb });
  }
  return out;
}
