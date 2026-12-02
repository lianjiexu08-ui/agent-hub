/**
 * 运行期间的新留言：智能体下一次调用 Hub 工具时附在结果后面，每条只给一次；自己的留言和系统消息不算。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { setupWork } from "./helpers.ts";

test("运行中的新留言随下一次工具结果转交，只给一次", async () => {
  const { work } = setupWork({
    agents: [{ name: "developer", description: "d" }], delayMs: [1, 1], maxConcurrency: 2, maxDepth: 1, maxHops: 1,
  });
  const p = work.saveProject({ name: "演示", key: "RN" });
  const v = await work.create({ projectId: p.id, title: "A", status: "backlog" });
  const i = work.find(v.key);
  const task = { id: "t1", issueId: i.id, parentId: null, agent: "developer", createdAt: new Date(Date.now() - 1000).toISOString() } as never;
  assert.equal(work["newNotes"](task), "");
  work.comment(v.key, "迁移编号改成接在 main 最新之后");
  work.comment(v.key, "我自己的进展", "developer");
  const out = work["newNotes"](task);
  assert.match(out, /新留言[\s\S]*迁移编号改成接在 main 最新之后/);
  assert.doesNotMatch(out, /我自己的进展/);
  assert.equal(work["newNotes"](task), "", "已经转交过的不再重复");
});
