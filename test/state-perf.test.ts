/**
 * 看板的状态接口要给几百个工作项各算一遍运行与花销。
 * 两条铁律：别把几十 MB 的对话记录跟着查出来，别按任务逐个查花销。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";

test("列任务不带对话记录；花销用一次聚合查询算出来", () => {
  const store = new Store(":memory:");
  const big = Array.from({ length: 200 }, (_, n) => ({ role: "assistant", content: "x".repeat(2000) + n }));
  for (let n = 0; n < 20; n++) {
    const root = store.insertTask({ id: `r${n}`, agent: "dev", input: "做事", status: "completed", result: null, error: null, parentId: null, rootId: `r${n}`, depth: 0, hops: 0, source: "issue", issueId: 1, priority: 0 } as never);
    store.updateTask(root.id, { cost: 1 });
    store.saveMessages(root.id, big as never);
    const kid = store.insertTask({ id: `k${n}`, agent: "reviewer", input: "评审", status: "completed", result: null, error: null, parentId: root.id, rootId: root.id, depth: 1, hops: 0, source: "delegate", issueId: null, priority: 0 } as never);
    store.updateTask(kid.id, { cost: 0.5 });
    store.saveMessages(kid.id, big as never);
  }
  // 对话记录没被带出来（Task 里本来也没有这个字段）
  const list = store.listTasks({ issueId: 1, rootsOnly: true, limit: 200 });
  assert.equal(list.length, 20);
  assert.equal(JSON.stringify(list).length < 20_000, true, `列表里不该夹带对话记录，实际 ${JSON.stringify(list).length} 字节`);
  assert.equal(store.getMessages("r0").length, 200, "要取的时候照样取得到");

  // 一次聚合就拿到每个根任务（含子任务）的花销
  const costs = store.costByRoot();
  assert.equal(costs.get("r0"), 1.5);
  assert.equal(costs.size, 20);
});

test("状态缓存靠写库版本号失效：读不变、写就变", () => {
  const store = new Store(":memory:");
  const v0 = store.writeVersion;
  store.docList("issues"); store.docGet("issues", 1);           // 只读：版本不动，缓存能复用
  assert.equal(store.writeVersion, v0);
  store.docPut("issues", 1, { id: 1, title: "改一下" });
  assert.equal(store.writeVersion > v0, true, "写库要变版本号");
  const v1 = store.writeVersion;
  store.docDelete("issues", 1);
  assert.equal(store.writeVersion > v1, true, "删库也要变版本号");
});
