/**
 * 从失败经历中学习（参考 Hindsight 的 retain → observation）：负责人把一次失败归纳成可推广的经验，
 * 同类问题合并、计数、记下来源；只和这张单有关的不记，不再把评审原文塞进项目知识。
 * 归纳按小时批处理：排队的经历合起来一次调用，别让每张单一条运行去抢底座槽位。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Work } from "../src/work.ts";
import { setupWork } from "./helpers.ts";

function setup(answers: string[]) {
  const { settings, runtime, work } = setupWork({
    agents: [{ name: "project-lead", description: "lead" }], delayMs: [5, 6], maxConcurrency: 1, maxDepth: 1, maxHops: 1,
  });
  const prompts: string[] = [];
  runtime.callAgent = async (_a: string, input: string) => { prompts.push(input); return { taskId: "t", status: "completed", result: answers.shift() ?? "", error: null, timedOut: false }; };
  const p = work.saveProject({ name: "演示", key: "LN" });
  work.setLead(p.id, { mode: "on_demand" });
  return { work, settings, p, prompts };
}
const flush = (w: Work) => w.flushLearning();

test("新问题：归纳成一条经验，记下来源；同类问题再出现时合并计数，而不是再加一条", async () => {
  const s = setup([
    '{"action":"new","id":null,"text":"并行开发新增迁移时，交付前先 fetch 主干，编号接在主干最新迁移之后"}',
    '{"action":"merge","id":1,"text":""}',
  ]);
  const a = await s.work.create({ projectId: s.p.id, title: "审计日志", status: "backlog" });
  s.work.learn(s.work.find(a.key), "资深评审要求修改", "迁移 0012 与主干重复，出现两个 head");
  await flush(s.work);
  let k = s.settings.knowledge(s.p.id);
  assert.equal(k.length, 1);
  assert.deepEqual(k[0].evidence, [a.key]);
  const b = await s.work.create({ projectId: s.p.id, title: "数据保留", status: "backlog" });
  s.work.learn(s.work.find(b.key), "评审未通过", "迁移版本号和主干撞了");
  await flush(s.work);
  k = s.settings.knowledge(s.p.id);
  assert.equal(k.length, 1, "同类问题合并");
  assert.equal(k[0].hits, 2);
  assert.deepEqual(k[0].evidence, [a.key, b.key]);
  assert.match(s.prompts[1], /1：并行开发新增迁移时/, "已有经验带编号给负责人对照");
});

test("只和这张单有关：不记；负责人输出不是 JSON：也不记", async () => {
  const s = setup(['[{"i":1,"action":"skip","id":null,"text":""},{"i":2,"action":"skip","id":null,"text":""}]', "我觉得这个问题挺具体的"]);
  const a = await s.work.create({ projectId: s.p.id, title: "热词", status: "backlog" });
  s.work.learn(s.work.find(a.key), "评审未通过", "阿里云不支持内联热词");
  s.work.learn(s.work.find(a.key), "评审未通过", "另一处具体问题");
  await flush(s.work);
  assert.equal(s.settings.knowledge(s.p.id).length, 0);
});

test("排队攒一小时再批量归纳：一张单只算一条事件，整点前不起运行", async () => {
  const s = setup(['[{"i":1,"action":"new","id":null,"text":"CI 只看最近的失败日志再改，别整段重跑"},{"i":2,"action":"new","id":null,"text":"分支占用了旧编号时先确认远端是否已删再复用"}]']);
  const a = await s.work.create({ projectId: s.p.id, title: "登录", status: "backlog" });
  const b = await s.work.create({ projectId: s.p.id, title: "导出", status: "backlog" });
  s.work.learn(s.work.find(a.key), "CI 未通过", "日志被截断");
  s.work.learn(s.work.find(a.key), "CI 未通过", "日志被截断"); // 同一事件重复上报只留一条
  s.work.learn(s.work.find(b.key), "与主干冲突", "分支编号被占");
  assert.equal(s.prompts.length, 0, "排队的经历不立刻起运行");
  await flush(s.work);
  assert.equal(s.prompts.length, 1, "同一批合成一次调用");
  assert.match(s.prompts[0], /刚发生的 2 次经历/);
  const k = s.settings.knowledge(s.p.id);
  assert.equal(k.length, 2);
  assert.deepEqual(new Set(k.map((x) => x.evidence?.[0])), new Set([a.key, b.key]));
});
