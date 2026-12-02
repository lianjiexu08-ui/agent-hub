import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// 无构建前端的状态文案：同一张单在首页、目标页和工作项里共用。
const state = runInNewContext(readFileSync(new URL("../public/assets/view-center.js", import.meta.url), "utf8") + "\ndeliveryState", { S: { attention: [] }, statusOf: (label: string) => ({ label }) });
for (const [name, issue, human, text] of [
  ["执行中", { wait: { to: "agent", code: "phase-do", reason: "正在执行" } }, false, "正在执行"],
  ["本轮检查退回", { cycle: 2, phases: [{ cycle: 2, phase: "test", result: "fail" }], wait: { to: "agent", code: "phase-do", reason: "正在执行" } }, false, "已交回执行会话修改"],
  ["合并不代表验收完毕", { pr: { state: "merged" }, wait: { to: "qa", reason: "验收排队中" } }, false, "已合并，页面验收排队中"],
  ["人工护栏", { wait: { to: "human", reason: "修改了受保护路径" } }, true, "受保护路径"],
  ["负责人代为决定", { wait: { to: "agent", code: "merge", reason: "交给负责人决定" } }, false, "负责人决定"],
] as const) test(name, () => { const result = state(issue); assert.equal(result.human, human); assert.ok(result.text.includes(text)); });
