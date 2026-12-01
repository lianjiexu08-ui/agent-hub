/**
 * 测试共用的小工具。
 *
 * tmpWs()：每次给一个新的临时目录当工作区根目录。node --test 会并行跑多个测试文件，
 * 以前大家共用 /tmp/agent-hub-test-ws，一个文件建的 worktree 会被另一个文件看到或清掉。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: string[] = [];
process.on("exit", () => { for (const d of made) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 清不掉就算了 */ } } });

export function tmpWs(prefix = "hub-test-ws-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}
