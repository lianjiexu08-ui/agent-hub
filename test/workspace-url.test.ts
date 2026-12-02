/**
 * 仓库远端地址不得包含凭据：clone 会把 URL 原样写进 .git/config，
 * token 一旦拼进 URL，任何能读仓库配置/日志/进程参数的人都能拿到。
 * 凭据改由 git 的 credential helper（gh auth git-credential / credential.helper=store）提供。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { repoUrl } from "../src/workspace.ts";

test("repoUrl 拼出干净的 GitHub 地址，不含凭据", () => {
  assert.equal(repoUrl("Clouditera/CloudRouter"), "https://github.com/Clouditera/CloudRouter.git");
});

test("repoUrl 对任意仓库名都不含 token / 密码", () => {
  for (const fullName of ["x/y", "owner/repo", "o/r-1", "a_b/c-d.e", "foo/bar-baz"]) {
    const u = repoUrl(fullName);
    assert.equal(u, `https://github.com/${fullName}.git`);
    assert.ok(!u.includes("@"), `${fullName} 的 URL 里不应有 userinfo（@ 前的凭据）: ${u}`);
    assert.ok(!/gho_|ghp_|github_pat_|x-access-token/i.test(u), `${fullName} 的 URL 里不应有 token: ${u}`);
  }
});
