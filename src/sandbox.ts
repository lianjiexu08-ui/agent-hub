/**
 * 写入隔离（issue #4）：命令行智能体只能修改所属工作项的目录。
 *
 * macOS 上用系统自带的 sandbox-exec：先禁止一切写入，再放开允许的目录（规则后写的覆盖先写的）。
 * 读不限制；网络不限制。允许写的只有：工作项的 worktree、仓库的 git 数据目录、临时目录、
 * 各命令行工具自己的状态目录（会话、登录信息），以及包管理器和构建工具的缓存。
 * 其他项目、Hub 的源码和数据目录（数据库、上传文件、日志、别的工作项）一律不可写。
 */
import { existsSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

export const sandboxAvailable = (): boolean => process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

/** HOME 下允许写的：命令行工具的状态（会话、登录）与常见的包管理 / 构建缓存 */
export const HOME_WRITABLE = [
  ".claude", ".pi", ".codex", ".gemini", ".config", ".cache", ".local", ".npm", ".pnpm-store", ".yarn", ".bun", ".deno", ".node-gyp",
  ".cargo", ".rustup", "go", ".gradle", ".m2", ".pyenv", ".nvm", ".docker", "Library/Caches", "Library/pnpm", "Library/Application Support/Claude",
];
/** 系统临时目录等（解析成真实路径，/tmp 在 macOS 上是 /private/tmp） */
const SYSTEM_WRITABLE = ["/tmp", "/private/tmp", "/private/var/folders", "/var/folders", "/dev"];

const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const rx = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** 这次运行允许写的目录（去重、解析真实路径） */
export function writablePaths(o: { cwd: string; extra?: string[]; home?: string }): string[] {
  const home = o.home ?? homedir();
  const out = [o.cwd, ...SYSTEM_WRITABLE, ...HOME_WRITABLE.map((d) => join(home, d)), ...(o.extra ?? [])];
  // worktree 的 git 数据在主仓库的 .git 里（提交、取回、推送都要写）
  try {
    const common = execFileSync("git", ["-C", o.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
    if (common) out.push(common);
  } catch { /* 不是 git 目录 */ }
  return [...new Set(out.flatMap((p) => [p, real(p)]))];
}

export function sandboxProfile(paths: string[], home = homedir()): string {
  const h = rx(real(home));
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write* (subpath \"/\"))",
    `(allow file-write* ${paths.map((p) => `(subpath ${q(p)})`).join(" ")})`,
    // 命令行工具及其插件在 HOME 下的目录和文件：~/.claude*、~/.pi*（如 pi 插件 pi-lens 写 ~/.pi-lens）、~/.codex*、~/.gemini*
    `(allow file-write* (regex #"^${h}/\\.(claude|pi|codex|gemini)[^/]*(/|$)"))`,
  ].join("\n");
}

/** 把命令包进沙箱：返回实际要启动的命令和参数 */
export function wrapInSandbox(cmd: string, args: string[], profile: string): [string, string[]] {
  return ["/usr/bin/sandbox-exec", ["-p", profile, cmd, ...args]];
}

/** 从运行输出里找被拦下的写入（路径），用于在工作项里留记录 */
export function deniedWrites(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(\/[^\s'"`:]+):\s*Operation not permitted/g)) out.add(m[1]);
  for (const m of text.matchAll(/(?:EPERM|operation not permitted)[^\n]{0,60}?'(\/[^']+)'/gi)) out.add(m[1]);
  // zsh：operation not permitted: /path
  for (const m of text.matchAll(/operation not permitted: (\/[^\s'"`\\]+)/g)) out.add(m[1]);
  return [...out].slice(0, 10);
}
