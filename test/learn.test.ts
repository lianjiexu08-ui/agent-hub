/**
 * 从失败经历中学习（参考 Hindsight 的 retain → observation）：负责人把一次失败归纳成可推广的经验，
 * 同类问题合并、计数、记下来源；只和这张单有关的不记，不再把评审原文塞进项目知识。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";
import { Runtime } from "../src/runtime.ts";
import { Settings } from "../src/settings.ts";
import { Notifier } from "../src/notify.ts";
import { GitHub } from "../src/github.ts";
import { Linear } from "../src/linear.ts";
import { Workspace } from "../src/workspace.ts";
import { Work } from "../src/work.ts";
import { simulatedLLM } from "../src/simulate.ts";
import { AgentSchema } from "../src/types.ts";
import { tmpWs } from "./helpers.ts";

function setup(answers: string[]) {
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "project-lead", description: "lead" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5, 6] }), { maxConcurrency: 1, maxDepth: 1, maxHops: 1 });
  const prompts: string[] = [];
  runtime.callAgent = async (_a: string, input: string) => { prompts.push(input); return { taskId: "t", status: "completed", result: answers.shift() ?? "", error: null, timedOut: false }; };
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(tmpWs(), () => null), simulate: false });
  const p = work.saveProject({ name: "演示", key: "LN" });
  work.setLead(p.id, { mode: "on_demand" });
  return { work, settings, p, prompts };
}
const flush = (w: Work) => Promise.all([...w.learning]);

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
  const s = setup(['{"action":"skip","id":null,"text":""}', "我觉得这个问题挺具体的"]);
  const a = await s.work.create({ projectId: s.p.id, title: "热词", status: "backlog" });
  s.work.learn(s.work.find(a.key), "评审未通过", "阿里云不支持内联热词");
  s.work.learn(s.work.find(a.key), "评审未通过", "另一处具体问题");
  await flush(s.work);
  assert.equal(s.settings.knowledge(s.p.id).length, 0);
});
