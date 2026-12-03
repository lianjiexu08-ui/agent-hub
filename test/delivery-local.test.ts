/**
 * 交付策略：本地合并（不推远端）与基线分支。用本地裸仓库代替 GitHub，跑真实的 git。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "../src/workspace.ts";
import { baseOf, deliveryOf } from "../src/work.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

function setup() {
  const root = mkdtempSync(join(tmpdir(), "hub-dl-"));
  const remote = join(root, "remote.git");
  git(root, "init", "--bare", "-b", "main", remote);
  // 本机开发仓库：在 dev 上，有一个没推上去的提交
  const local = join(root, "local");
  git(root, "clone", remote, local);
  writeFileSync(join(local, "app.txt"), "v1\n");
  git(local, "add", "-A"); git(local, "commit", "-m", "init"); git(local, "push", "-q", "origin", "HEAD:main");
  git(local, "checkout", "-q", "-b", "dev");
  writeFileSync(join(local, "dev-only.txt"), "only on local dev\n");
  git(local, "add", "-A"); git(local, "commit", "-m", "dev 上未推送的提交");
  const ws = new Workspace(join(root, "ws"), () => "token");
  ws.remoteUrl = () => remote;
  const p = { id: "p", repo: { fullName: "x/y", defaultBranch: "main" }, delivery: { baseBranch: "dev", mode: "local", localPath: local } };
  return { ws, p, remote, local };
}

test("交付策略默认值：老项目没有 delivery 时等同开 PR 到默认分支", () => {
  const p = { repo: { fullName: "x/y", defaultBranch: "main" } };
  assert.equal(deliveryOf(p).mode, "pr");
  assert.equal(baseOf(p), "main");
  assert.equal(baseOf({ ...p, delivery: { baseBranch: "dev", mode: "local", localPath: "/x", afterMerge: "" } }), "dev");
});

test("本地交付：从本机 dev 拉基线、不推远端、评审后合进本机 dev", async () => {
  const { ws, p, remote, local } = setup();
  const dir = await ws.prepare(p, "OPS-9");
  assert.equal(readFileSync(join(dir, "dev-only.txt"), "utf8"), "only on local dev\n", "基线取自本机 dev（含未推送提交），不是远端 main");
  writeFileSync(join(dir, "app.txt"), "v2 by agent\n");
  const res = await ws.commitAndPush(p, "OPS-9", "OPS-9: 改 app");
  assert.ok(res && !("conflict" in res && res.conflict));
  assert.throws(() => git(remote, "rev-parse", "--verify", "agent/ops-9"), "本地交付不推远端");

  assert.equal(await ws.localCoverage(p, "OPS-9"), null, "未进入本地分支不能认定已覆盖");
  const out = await ws.mergeLocal(p, "OPS-9", local, "dev", "OPS-9: 改 app");
  assert.ok(out.commit);
  assert.equal((await ws.localCoverage(p, "OPS-9"))?.target, out.commit);
  writeFileSync(join(dir, "not-delivered.txt"), "pending");
  assert.equal(await ws.localCoverage(p, "OPS-9"), null, "工作区有未交付改动时不放行");
  assert.equal(readFileSync(join(local, "app.txt"), "utf8"), "v2 by agent\n", "改动已进本机 dev 工作区（热加载可见）");
  assert.equal(git(local, "rev-parse", "--abbrev-ref", "HEAD"), "dev");
  assert.throws(() => git(remote, "rev-parse", "--verify", "dev"), "远端没有被推任何东西");
});

test("本地交付：本机仓库不在基线分支上时拒绝合并", async () => {
  const { ws, p, local } = setup();
  const dir = await ws.prepare(p, "OPS-10");
  writeFileSync(join(dir, "app.txt"), "x\n");
  await ws.commitAndPush(p, "OPS-10", "OPS-10");
  git(local, "checkout", "-q", "main");
  await assert.rejects(ws.mergeLocal(p, "OPS-10", local, "dev", "OPS-10"), /不是 dev/);
  assert.equal(readFileSync(join(local, "app.txt"), "utf8"), "v1\n", "没动本机仓库");
});

test("本地交付：冲突时撤销合并，本机仓库保持原样", async () => {
  const { ws, p, local } = setup();
  const dir = await ws.prepare(p, "OPS-11");
  writeFileSync(join(dir, "app.txt"), "agent\n");
  await ws.commitAndPush(p, "OPS-11", "OPS-11");
  writeFileSync(join(local, "app.txt"), "human\n");
  git(local, "commit", "-qam", "人在本地也改了");
  const head = git(local, "rev-parse", "HEAD");
  await assert.rejects(ws.mergeLocal(p, "OPS-11", local, "dev", "OPS-11"), /已撤销/);
  assert.equal(git(local, "rev-parse", "HEAD"), head);
  assert.equal(git(local, "status", "--porcelain"), "", "不留半合并状态");
});

test("无 diff 判定：新工作区干净且无新提交；有改动或已提交都不算无 diff", async () => {
  const { ws, p } = setup();
  const dir = await ws.prepare(p, "OPS-12");
  // 刚准备完：工作区干净，分支相对基线没有新提交
  const clean = await ws.noDiff(p, "OPS-12");
  assert.ok(clean, "能判定");
  assert.equal(clean.clean, true);
  assert.equal(clean.ahead, 0);
  assert.equal(clean.status, "");
  // 改了没提交：有 diff
  writeFileSync(join(dir, "app.txt"), "changed\n");
  const dirty = await ws.noDiff(p, "OPS-12");
  assert.ok(dirty);
  assert.equal(dirty.clean, false, "有未提交改动不算无 diff");
  // 提交后：工作区干净但分支有新提交，也不该按无代码交付
  await ws.commitAndPush(p, "OPS-12", "OPS-12: 改 app");
  const committed = await ws.noDiff(p, "OPS-12");
  assert.ok(committed);
  assert.equal(committed.clean, true);
  assert.equal(committed.ahead, 1, "分支相对基线有 1 个新提交");
});

test("本地交付：共享仓库只有一个主干来源——<base> 是 origin/<base> 的符号引用，origin 指向本机仓库（OPS-464）", async () => {
  const { ws, p, local } = setup();
  const dir = await ws.prepare(p, "OPS-464");
  const repo = join(dir, "..", "..", "..", "repos", "x__y");
  assert.equal(git(repo, "symbolic-ref", "refs/heads/dev"), "refs/remotes/origin/dev", "共享仓库的 dev 不是独立分支");
  assert.equal(git(repo, "remote", "get-url", "origin"), local, "origin 指向本机仓库，不是 GitHub");
  // 本机 dev 前进后：agent 在工作目录里 fetch origin / 合并 dev，拿到的都是本机 dev 最新提交
  writeFileSync(join(local, "later.txt"), "later\n");
  git(local, "add", "-A"); git(local, "commit", "-m", "本机 dev 前进");
  git(dir, "fetch", "-q", "origin", "dev");
  assert.equal(git(repo, "rev-parse", "dev"), git(local, "rev-parse", "dev"), "共享仓库 dev 自动跟上本机 dev");
  git(dir, "merge", "-q", "--no-edit", "dev");
  assert.equal(readFileSync(join(dir, "later.txt"), "utf8"), "later\n");
});
