import { test } from "node:test";
import assert from "node:assert/strict";
const { analysisTree, analysisStats } = await import(new URL("../public/assets/analysis-tree.js", import.meta.url).href);

const issues = [
  { id: 1, key: "APP-1", title: "父需求", status: "done", parentId: null },
  { id: 2, key: "APP-2", title: "子需求 A", status: "todo", parentId: 1 },
  { id: 3, key: "APP-3", title: "子需求 B", status: "in_progress", parentId: 1 },
  { id: 4, key: "APP-4", title: "独立项", status: "backlog", parentId: null },
];

test("目标内按真实父子关系生成 Issue 树，根与层级稳定", () => {
  const tree = analysisTree({ issueIds: [1, 2, 3, 4] }, issues);
  assert.deepEqual(tree.map((x: { issue: { id: number }; depth: number }) => [x.issue.id, x.depth]), [[1, 0], [2, 1], [3, 1], [4, 0]]);
  assert.equal(new Set(tree.map((x: { issue: { id: number } }) => x.issue.id)).size, 4);
});

test("异常父级环不会造成死循环或丢卡片", () => {
  const tree = analysisTree({ issueIds: [1, 2] }, [
    { ...issues[0], parentId: 2 }, { ...issues[1], parentId: 1 },
  ]);
  assert.equal(tree.length, 2);
  assert.equal(new Set(tree.map((x: { issue: { id: number } }) => x.issue.id)).size, 2);
});

test("蓝图统计包含目标、全部工作项和完成数", () => {
  const out = analysisStats({ goals: [{ issueIds: [1, 2] }, { issueIds: [3] }], unassigned: [{ issueId: 4 }] }, issues);
  assert.deepEqual(out, { goals: 2, issues: 4, done: 1 });
});
