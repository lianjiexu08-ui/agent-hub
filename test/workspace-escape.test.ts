/**
 * 工作目录被回收、只剩 Hub 写进去的 .claude / .pi 时，git 不能往上找到外层仓库（Hub 自己的源码仓库）。
 * 12-02 OPS-140：Hub 在这样的目录里 add -A && commit，把 Hub 源码里没提交的改动全提交了。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "../src/workspace.ts";

function outerRepo() {
  const outer = mkdtempSync(join(tmpdir(), "hub-outer-"));
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: outer, encoding: "utf8" }).trim();
  g("init", "-q");
  writeFileSync(join(outer, "src.ts"), "v1");
  g("add", "-A"); g("commit", "-qm", "init");
  writeFileSync(join(outer, "src.ts"), "v2 没提交的改动");
  return { outer, g };
}

test("工作目录不是 git 工作区：不提交，外层仓库不受影响", async () => {
  const { outer, g } = outerRepo();
  const ws = new Workspace(join(outer, "data", "workspaces"), () => null);
  const p = { id: "p", key: "K", repo: { fullName: "o/r", defaultBranch: "main" } } as never;
  const dir = ws.dir(p, "K-1");
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(join(dir, ".claude", "x.md"), "skill");
  await assert.rejects(ws.commitAndPush(p, "K-1", "K-1: 不该出现"), /不是 git 工作区/);
  assert.equal(g("log", "--oneline").split("\n").length, 1, "外层仓库没有新提交");
  assert.match(g("status", "--porcelain"), /src\.ts/, "外层的改动还在工作区里，没被提交");
});

test("工作目录里跑的命令：git 找不到外层仓库", async () => {
  const { outer } = outerRepo();
  const ws = new Workspace(join(outer, "data", "workspaces"), () => null);
  const dir = join(outer, "data", "workspaces", "worktrees", "o__r", "K-2");
  mkdirSync(dir, { recursive: true });
  const r = await ws.runIn(dir, "git rev-parse --show-toplevel", 30_000);
  assert.equal(r.ok, false, r.output);
  assert.match(r.output, /not a git repository/i);
});
