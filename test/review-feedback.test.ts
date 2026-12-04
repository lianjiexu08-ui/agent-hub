import { test } from "node:test";
import assert from "node:assert/strict";
import { setupWork } from "./helpers.ts";
import { planKey } from "../src/work/staged-delivery.ts";

const OLD_SHA = "a".repeat(40);
const MERGE_SHA = "b".repeat(40);

async function fixture() {
  const f = setupWork({ agents: ["developer", { name: "code-reviewer", runtime: "pi", cliModel: "review" }] });
  f.settings.patch({ guard: { ...f.settings.guard(), reviewer: { agent: "code-reviewer", size: true, paths: [] } } });
  const p = f.work.saveProject({ name: "评审反馈", key: "RF", delivery: { mode: "local", localPath: "/fixture" } });
  p.repo = { fullName: "fixture/app", defaultBranch: "dev" };
  f.store.docPut("projects", p.id, p);
  const v = await f.work.create({ projectId: p.id, title: "修复评审问题", status: "backlog" });
  const i = f.work.find(v.id);
  Object.assign(i, {
    status: "in_review", assignee: "developer", lifecycleDone: true, cycle: 1,
    pr: { number: 0, branch: "agent/rf-1", state: "open", local: "local", checks: "passing", tests: "1/1", files: 1, additions: 5, deletions: 1 },
  });
  f.work["save"](i);
  const startRun = f.work.startRun.bind(f.work);
  f.work.startRun = async () => null;
  f.work["syncStatusRemote"] = async () => [];
  return { ...f, i, startRun };
}

test("评审退回完整保存并送达开发，不再伪装成网络中断", async () => {
  // Arrange：超过旧评论 6000 字截断长度，首尾证据都必须送达。
  const f = await fixture();
  const first = "FIRST_BLOCKER：customerCostAttribution 的零成本判断错误";
  const last = "LAST_BLOCKER：必须保留前导换行纯链接回归";
  f.workspace.head = async () => OLD_SHA;
  f.runtime.cli = { run: async () => ({ result: `${first}\n${"证据\n".repeat(2200)}\n${last}\n结论：需要修改`, transcript: [] }) };

  // Act
  const verdict = await f.work["seniorReview"](f.i, "单会话流程");
  const input = f.work["continueInput"](f.work.find(f.i.id));

  // Assert
  assert.equal(verdict, "returned");
  assert.match(input, /独立评审/);
  assert.ok(input.includes(first), "评审第一条不能被截掉");
  assert.ok(input.includes(last), "评审最后一条不能被截掉");
  assert.doesNotMatch(input, /网络异常或服务重启/);
  assert.match(input, /合并主干.*不算|只有.*合并.*不算/);
});

test("退回后只有合并主干产生的新 SHA，不重复调用评审", async () => {
  // Arrange
  const f = await fixture();
  f.settings.patch({ escalation: { ...f.settings.get().escalation, on: false } });
  f.workspace.head = async () => MERGE_SHA;
  f.workspace.runIn = async () => ({ ok: true, output: "", runtime: 0 });
  const i = f.work.find(f.i.id);
  i.reworkLog = [{ kind: "senior", at: "old" }, { kind: "senior", at: "old" }];
  i.localReview = { rejectedKey: `${OLD_SHA}:${planKey(i)}` };
  Object.assign(i, { reviewFeedback: {
    sha: OLD_SHA, requirementKey: planKey(i), reviewer: "code-reviewer", body: "必须修改指定文件", at: "old", freshSession: true,
  } });
  f.work["save"](i);
  let reviews = 0;
  f.runtime.cli = { run: async () => { reviews++; return { result: "结论：通过", transcript: [] }; } };

  // Act
  const verdict = await f.work["seniorReview"](i, "单会话流程");

  // Assert
  assert.equal(verdict, "skip");
  assert.equal(reviews, 0);
  assert.equal(f.work.find(i.id).status, "in_review");
  assert.match(f.work.find(i.id).pr?.guard ?? "", /没有.*修复|无实质进展/);
});

test("退回后存在非合并提交时允许复核，通过后清除旧反馈", async () => {
  // Arrange
  const f = await fixture();
  f.workspace.head = async () => MERGE_SHA;
  f.workspace.runIn = async () => ({ ok: true, output: `${"c".repeat(40)}\n` });
  const i = f.work.find(f.i.id);
  i.reworkLog = [{ kind: "senior", at: "old" }, { kind: "senior", at: "old" }];
  i.localReview = { rejectedKey: `${OLD_SHA}:${planKey(i)}` };
  i.reviewFeedback = { sha: OLD_SHA, requirementKey: planKey(i), reviewer: "code-reviewer", body: "旧退回意见", at: "old" };
  f.work["save"](i);
  let reviews = 0;
  f.runtime.cli = { run: async () => { reviews++; return { result: "已修复\n结论：通过", transcript: [] }; } };

  // Act
  const verdict = await f.work["seniorReview"](i, "单会话流程");

  // Assert
  assert.equal(verdict, "pass");
  assert.equal(reviews, 1);
  assert.equal(f.work.find(i.id).reviewFeedback, undefined);
});

test("首次确认无进展时启动全新会话，携带完整需求与评审交接", async () => {
  // Arrange
  const f = await fixture();
  f.work.startRun = f.startRun;
  f.settings.patch({ escalation: { ...f.settings.get().escalation, on: false } });
  f.workspace.head = async () => OLD_SHA;
  const i = f.work.find(f.i.id);
  i.reworkLog = [{ kind: "senior", at: "old" }, { kind: "senior", at: "old" }];
  i.localReview = { rejectedKey: `${OLD_SHA}:${planKey(i)}` };
  i.reviewFeedback = { sha: OLD_SHA, requirementKey: planKey(i), reviewer: "code-reviewer", body: "FULL_REVIEW：必须修复零成本归属", at: "old" };
  i.session = { id: "old-session", agent: "developer", cycle: 1, started: true, rt: "pi old" };
  f.work["save"](i);
  let submitted = "";
  f.runtime.submit = ((_agent: string, input: string) => {
    submitted = input;
    return { id: "fresh-run", status: "pending" };
  }) as never;
  let reviews = 0;
  f.runtime.cli = { run: async () => { reviews++; return { result: "结论：通过", transcript: [] }; } };

  // Act
  const verdict = await f.work["seniorReview"](i, "单会话流程");

  // Assert
  assert.equal(verdict, "returned");
  assert.equal(reviews, 0, "无进展版本不再送审");
  assert.ok(submitted.includes("FULL_REVIEW：必须修复零成本归属"), submitted.slice(0, 2400));
  assert.ok(submitted.includes("修复评审问题"));
  assert.ok(submitted.includes("项目：评审反馈"));
  const after = f.work.find(i.id);
  assert.ok(after.session?.id);
  assert.notEqual(after.session?.id, "old-session");
  assert.equal(after.session?.started, false);
  assert.equal(after.reviewFeedback?.freshSession, true);
});
