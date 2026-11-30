/**
 * 写入隔离（issue #4）：只能写工作项目录和放开的目录；其他项目、Hub 数据不可写。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { deniedWrites, sandboxAvailable, sandboxProfile, wrapInSandbox, writablePaths } from "../src/sandbox.ts";

test("拦下的写入：从输出里认出路径", () => {
  assert.deepEqual(deniedWrites("/bin/sh: /Users/x/other/a.txt: Operation not permitted"), ["/Users/x/other/a.txt"]);
  assert.deepEqual(deniedWrites("Error: EPERM: operation not permitted, open '/Users/x/hub/data/agent-hub.db'"), ["/Users/x/hub/data/agent-hub.db"]);
  assert.deepEqual(deniedWrites("(eval):1: operation not permitted: /Users/x/other/c.txt"), ["/Users/x/other/c.txt"]);
  assert.deepEqual(deniedWrites("Extension error (x.js): EPERM: operation not permitted, mkdir '/Users/x/.pi-lens/projects/a'"), ["/Users/x/.pi-lens/projects/a"]);
  assert.deepEqual(deniedWrites("all good"), []);
});

test("规则：先禁止全部写入，再放开允许的目录；git 数据目录自动放开", () => {
  const root = mkdtempSync(join(tmpdir(), "hub-sbx-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  const paths = writablePaths({ cwd: repo, home: "/Users/nobody" });
  assert.ok(paths.some((p) => p.endsWith("/repo/.git")), "git 数据目录");
  assert.ok(paths.includes("/Users/nobody/.claude"));
  const prof = sandboxProfile(paths, "/Users/nobody");
  assert.ok(prof.indexOf('(deny file-write* (subpath "/"))') < prof.indexOf("(allow file-write*"), "放开写在禁止之后");
  assert.match(prof, /\\\.\(claude\|pi\|codex\|gemini\)/, "工具和插件在 HOME 下的目录（如 ~/.pi-lens）");
});

test("实际执行：工作项目录能写，另一个项目、Hub 数据目录不能写", { skip: !sandboxAvailable() && "只在 macOS 上有 sandbox-exec" }, () => {
  // 用 HOME 之外的目录模拟（临时目录本身是放开的，所以另建一个不在放开列表里的位置）
  const base = join(process.cwd(), "data-sbx-test");
  const wt = join(base, "worktrees", "X-1");
  const other = join(base, "other-project");
  const hubData = join(base, "hub-data");
  for (const d of [wt, other, hubData]) mkdirSync(d, { recursive: true });
  try {
    const [cmd, args] = wrapInSandbox("/bin/sh", ["-c", `echo ok > ${wt}/a.txt; echo no > ${other}/b.txt; echo no > ${hubData}/c.db; true`], sandboxProfile(writablePaths({ cwd: wt })));
    const r = spawnSync(cmd, args, { encoding: "utf8" });
    assert.ok(existsSync(join(wt, "a.txt")), "工作项目录可写");
    assert.ok(!existsSync(join(other, "b.txt")), "另一个项目不可写");
    assert.ok(!existsSync(join(hubData, "c.db")), "Hub 数据不可写");
    assert.deepEqual(deniedWrites(r.stderr).sort(), [join(hubData, "c.db"), join(other, "b.txt")].sort());
  } finally {
    execFileSync("rm", ["-rf", base]);
  }
});
