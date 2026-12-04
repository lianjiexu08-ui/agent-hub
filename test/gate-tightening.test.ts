/**
 * 门禁只能变严：智能体可以给验证命令追加检查，但不能删减或放宽现有门禁。
 * 纯人工运维动作（轮换密钥 / 浏览器授权 / 上线后再验）只标记，不当成开发工作项。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { tightenTestCmd, opsOnlyReason, guardNoNewFix } from "../src/work/scan-policy.ts";

const OLD = "cd apps/opscenter && npx vitest run --changed origin/dev";

test("追加检查：允许", () => {
  assert.equal(tightenTestCmd(OLD, OLD + " && npx nuxt typecheck"), null);
});

test("原样不变：允许", () => {
  assert.equal(tightenTestCmd(OLD, OLD), null);
});

test("删掉现有的一步：拒绝", () => {
  assert.match(tightenTestCmd(OLD, "cd apps/opscenter && npx nuxt typecheck") ?? "", /缺少现有的一步/);
});

test("把测试命令换宽松的：拒绝", () => {
  assert.match(tightenTestCmd(OLD, "cd apps/opscenter && npx vitest run") ?? "", /缺少现有的一步/);
});

test("清空命令：拒绝", () => {
  assert.match(tightenTestCmd(OLD, "   ") ?? "", /不能为空|为空/);
});

test("在前面追加检查：允许（同样是变严）", () => {
  assert.equal(tightenTestCmd(OLD, "npx nuxt typecheck && " + OLD), null);
});

test("把现有两步的顺序调换：拒绝", () => {
  assert.match(tightenTestCmd(OLD, "npx vitest run --changed origin/dev && cd apps/opscenter") ?? "", /缺少现有的一步/);
});

test("原来没有门禁：允许设置任意命令", () => {
  assert.equal(tightenTestCmd(undefined, OLD), null);
  assert.equal(tightenTestCmd("", OLD), null);
});

test("空白与多空格归一化后比对", () => {
  assert.equal(tightenTestCmd("a  &&   b", "a && b && c"), null);
});

test("纯人工运维单能识别", () => {
  assert.match(opsOnlyReason("[安全] 轮换 GitHub token（lianjiexu08-ui）", "") ?? "", /轮换/);
  assert.match(opsOnlyReason("部署到线上再测试一遍", "") ?? "", /线上/);
  assert.match(opsOnlyReason("需要本人完成浏览器授权", "") ?? "", /授权/);
});

test("普通开发单不会被误判成运维单", () => {
  assert.equal(opsOnlyReason("[渠道质量] 新增检测方案管理", "超管定义方案、权重与现状判断规则"), null);
  assert.equal(opsOnlyReason("修复 401 提示文案", "网关拦截不再报密钥不对"), null);
});

test("护栏是「同一提交没有新修复」时不再给退回", () => {
  assert.equal(guardNoNewFix("独立评审已退回，同一提交和需求没有新的修复可复核"), true);
});

test("别的护栏原因（受保护路径、CI 没过）照旧可以退回", () => {
  assert.equal(guardNoNewFix("受保护路径，需要人工审核"), false);
  assert.equal(guardNoNewFix("测试未通过"), false);
  assert.equal(guardNoNewFix(null), false);
  assert.equal(guardNoNewFix(undefined), false);
});
