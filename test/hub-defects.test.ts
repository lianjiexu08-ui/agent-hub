/**
 * Hub 自身的缺陷记在「运行诊断」，不建成项目工作项。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { setupWork } from "./helpers.ts";

test("记录、列出、标记修复", () => {
  const { work } = setupWork({ simulate: true });
  const d = work.hubDefectAdd({ title: "合并门禁对回填分支误报冲突", detail: "无 merge-base 时判冲突", where: "合并门禁", agent: "developer", issue: "OPS-544", projectId: null });
  assert.equal(d.status, "open");
  assert.equal(work.hubDefects().length, 1);
  assert.equal(work.hubDefects()[0].issue, "OPS-544", "记下在哪个环节、哪张单遇到的");
  const fixed = work.hubDefectSet(d.id, "fixed", "人");
  assert.equal(fixed.status, "fixed");
  assert.equal(fixed.by, "人");
  assert.ok(fixed.doneAt);
  assert.equal(work.hubDefectSet(d.id, "open").status, "open", "可以重新打开");
});

test("不存在的记录：报错而不是静默", () => {
  const { work } = setupWork({ simulate: true });
  assert.throws(() => work.hubDefectSet("nope", "fixed"), /没有这条 Hub 缺陷记录/);
});

test("标题和正文过长时截断，不拒绝记录", () => {
  const { work } = setupWork({ simulate: true });
  const d = work.hubDefectAdd({ title: "长".repeat(400), detail: "详".repeat(20000), agent: "developer", issue: null, projectId: null });
  assert.equal(d.title.length, 200);
  assert.equal(d.detail.length, 8000);
});
