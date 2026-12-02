/**
 * Hub 编号（hubKey）决定工作目录和分支，必须每张单唯一：
 * 计数器只增不减；已经重复的，没开工的换新编号。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { setupWork } from "./helpers.ts";

test("先读出项目、期间又建了单、再整对象写回：计数器不会被退回去，编号不重复（OPS-503）", async () => {
  const { work } = setupWork({ simulate: true });
  const p = work.saveProject({ name: "演示", key: "NUM" });
  const stale = structuredClone(work["proj"](p.id)!);
  const a = await work.create({ projectId: p.id, title: "一", status: "backlog" });
  stale.lastSyncAt = new Date().toISOString();
  work["saveProj"](stale);
  const b = await work.create({ projectId: p.id, title: "二", status: "backlog" });
  assert.notEqual(work.hubKey(work.find(a.key)), work.hubKey(work.find(b.key)));
});

test("已经重复的编号：开过工的保留，没开工的换新编号并留言", async () => {
  const { work, store } = setupWork({ simulate: true });
  const p = work.saveProject({ name: "演示", key: "NUM" });
  const keys = [];
  for (const t of ["一", "二", "三"]) keys.push((await work.create({ projectId: p.id, title: t, status: "backlog" })).key);
  const [x, y, z] = keys.map((k) => work.find(k));
  y.number = x.number; y.session = { id: "s", agent: "developer", cycle: 1, started: true, prevTask: null };
  z.number = x.number;
  for (const i of [y, z]) store.docPut("issues", i.id, i);
  const out = (work as unknown as { fixDuplicateNumbers: () => string[] }).fixDuplicateNumbers();
  const byId = (i: { id: number }) => work["issues"]().find((x) => x.id === i.id)!;
  const hub = [x, y, z].map((i) => work.hubKey(byId(i)));
  assert.equal(new Set(hub).size, 3, `编号各不相同：${hub.join(",")}`);
  assert.equal(hub[1], "NUM-1", "开过工的那张保留原编号（工作目录和分支已经按它建了），哪怕它不是最早建的");
  assert.equal(out.length, 2, "x、z 都没开工，各换一个新编号");
  assert.match(work["comments"](x.id).map((c) => c.body).join("\n"), /编号 NUM-1 和别的单重复了/);
});
