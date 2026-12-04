import { test } from "node:test";
import assert from "node:assert/strict";
import { presentHumanBlock } from "../src/work/attention.ts";
import { setupWork } from "./helpers.ts";

const issue = (reason: string, kind?: "clarify" | "authorize" | "action" | "platform" | "ops") => ({
  title: "示例工作项", description: "", humanBlock: { at: "now", reason, ...(kind ? { kind } : {}) },
});

test("人工事项分成待澄清、待授权、待处置、平台和纯人工运维", () => {
  assert.equal(presentHumanBlock(issue("请选择 A 或 B"))?.kind, "clarify");
  assert.equal(presentHumanBlock(issue("请管理员批准本次数据库迁移"))?.kind, "authorize");
  assert.equal(presentHumanBlock(issue("独立评审已退回，同一提交没有新修复"))?.kind, "action");
  assert.equal(presentHumanBlock(issue("两次失败均为 spawn E2BIG"))?.kind, "platform");
  assert.equal(presentHumanBlock(issue("需本人轮换 GitHub token 并吊销旧 token"))?.kind, "ops");
});

test("显式澄清类型优先于关键词，长评审摘要不倒灌整段正文", () => {
  const explicit = presentHumanBlock(issue("请确认是否保留旧行为", "clarify"));
  assert.equal(explicit?.summary, "请确认是否保留旧行为");
  const action = presentHumanBlock(issue(`${"评审意见".repeat(200)}\n请按清单修复`, "action"));
  assert.equal(action?.kind, "action");
  assert.ok(action!.summary.length < 100);
  assert.match(action!.summary, /评审|交付/);
});

test("工作项视图和首页收件箱保留分类及短摘要", async () => {
  const f = setupWork();
  const p = f.work.saveProject({ name: "分类", key: "AC" });
  const v = await f.work.create({ projectId: p.id, title: "选择需求口径", status: "backlog" });
  const i = f.work.find(v.id);
  i.humanBlock = { at: new Date().toISOString(), reason: "请选择只改本地，还是同时推远端", kind: "clarify" };
  f.work["save"](i);
  const view = f.work.list(p.id).find(x => x.id === i.id)!;
  assert.equal(view.humanBlock?.kind, "clarify");
  const attention = f.work.attention(p.id).find(x => x.issue.id === i.id)!;
  assert.equal(attention.kind, "human-block", "保留既有 API 类型");
  assert.equal(attention.category, "clarify");
  assert.equal(attention.text, "请选择只改本地，还是同时推远端");
});
