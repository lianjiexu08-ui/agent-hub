/**
 * 交接记录：每张未结束的工作项都说得清「在等谁」；没人负责的（孤儿）按记录接着推，
 * 一小时内最多自动恢复两次；等人超时交给负责人代为决定，红线内的永远等人。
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
import { classify, guardCode, type Facts } from "../src/handoff.ts";
import { tmpWs } from "./helpers.ts";

const base: Facts = {
  status: "todo", assignee: "developer", phase: null, lifecycleDone: false, hold: null,
  quotaUntil: null, depsPending: [], run: null, qa: null, hubOp: null, lastRun: null, failStreak: 0, retryLimit: 1, canBoost: false, stuck: null, pr: null,
  seniorSkipped: false, hasRepo: true, lead: "project-lead", autoMerge: true, leadAccepts: false, leadAccepted: false, needPageQa: false, sla: { do: 45 }, humanWaitMin: 30, preparing: false,
};
const f = (o: Partial<Facts>): Facts => ({ ...base, ...o });
const pr = (o: Partial<NonNullable<Facts["pr"]>> = {}) => ({ number: 7, state: "open", guard: null, reviewed: true, local: false, ciFailing: false, ...o });

test("判定：六种去向", () => {
  assert.equal(classify(f({ status: "in_progress", phase: "do", run: { agent: "developer", pending: false } })).to, "agent");
  assert.equal(classify(f({ status: "in_progress", run: { agent: "developer", pending: false }, qa: { id: "qr_1", status: "running" } })).to, "qa");
  assert.equal(classify(f({ status: "in_review", lifecycleDone: true, pr: pr({ reviewed: false }), hubOp: "ci" })).to, "hub");
  assert.equal(classify(f({ depsPending: ["S-1"] })).to, "deps");
  assert.equal(classify(f({ hold: { kind: "budget" } })).to, "timer");
  assert.equal(classify(f({ status: "in_review", lifecycleDone: true, pr: pr({ guard: "改动 900 行，超过自动合并上限 800 行" }) })).to, "agent", "能交给负责人的：在等负责人，不是等你");
  assert.equal(classify(f({ status: "in_review", lifecycleDone: true, lead: null, humanWaitMin: 0, pr: pr({ guard: "改动 900 行，超过自动合并上限 800 行" }) })).to, "human", "没有负责人：等人");
  assert.equal(classify(f({ status: "done" })).code, "closed");
  assert.equal(classify(f({ status: "backlog", assignee: null })).to, "none");
});

test("判定：没有任何人负责的就是孤儿，并写明怎么接着推", () => {
  const a = classify(f({ status: "in_progress", phase: "do" }));
  assert.equal(a.orphan, true); assert.equal(a.rescue, "start");
  const b = classify(f({ status: "in_review", lifecycleDone: true, pr: pr({ reviewed: false }) }));
  assert.equal(b.orphan, true); assert.equal(b.rescue, "deliver");
  const c = classify(f({ status: "in_review", lifecycleDone: true, pr: pr({ state: "merged" }), leadAccepts: true }));
  assert.equal(c.rescue, "lead-accept");
  assert.equal(classify(f({ status: "in_review", lifecycleDone: true, pr: pr({ reviewed: false }), hubOp: "deliver" })).orphan, undefined, "收尾正在进行就不是孤儿");
});

test("等人：30 分钟后交给负责人；红线（受保护路径、测试 / CI 没过、需求问题）永远等人", () => {
  const size = classify(f({ status: "in_review", lifecycleDone: true, pr: pr({ guard: "改动 900 行，超过自动合并上限 800 行" }) }));
  assert.deepEqual([size.dueMin, size.rescue], [30, "lead"]);
  for (const g of ["改动涉及受保护路径 **/auth/**", "改动可能涉及受保护路径 **/migrations/**", "测试未通过", "CI 未通过（backend）"]) {
    const w = classify(f({ status: "in_review", lifecycleDone: true, pr: pr({ guard: g }) }));
    assert.equal(w.to, "human"); assert.equal(w.rescue, null, g); assert.equal(w.dueMin, null, g);
  }
  assert.equal(classify(f({ status: "in_review", lifecycleDone: true, pr: pr({ guard: "改动 900 行，超过自动合并上限 800 行" }), humanWaitMin: 0 })).rescue, null, "项目设为一直等人");
  assert.equal(classify(f({ status: "in_review", lifecycleDone: true, pr: pr({ guard: "改动 900 行，超过自动合并上限 800 行" }), lead: null })).rescue, null, "没有负责人");
  assert.equal(guardCode("CI 没能启动（GitHub：spending limit）"), "guard-ci");
});

function setup() {
  const store = new Store(":memory:");
  for (const n of ["developer", "project-lead"]) store.upsertAgent(AgentSchema.parse({ name: n, description: n, delegation: n === "project-lead" ? "any" : "none" }));
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [5, 15], reviewFailRate: 0 }), { maxConcurrency: 4, maxDepth: 2, maxHops: 2 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(tmpWs(), () => null), simulate: true });
  const p = work.saveProject({ name: "演示", key: "HO" });
  work.setLead(p.id, { mode: "on_demand", mergePolicy: "manual" });
  return { store, runtime, work, p };
}
const tick = () => new Promise((r) => setTimeout(r, 5));
/** 把当前交接记录的期限改到过去（模拟时间流逝） */
const expire = (s: ReturnType<typeof setup>, id: number) => s.store["db"].prepare(`UPDATE handoffs SET due = ? WHERE issue_id = ? AND ended_at IS NULL`).run(new Date(Date.now() - 1000).toISOString(), id);

test("人工阻塞进入首页并停止自动恢复；解除须记录结果且不绕过全局暂停", async () => {
  const s = setup(); const v = await s.work.create({ projectId: s.p.id, title: "受限运维", status: "backlog" });
  const i = s.work.find(v.key); Object.assign(i, { status: "in_progress", phase: "do", assignee: "developer" }); s.store.docPut("issues", i.id, i);
  const t = s.runtime.submit("developer", "x", { source: "issue", issueId: i.id });
  await s.work["reportPhase"](t, { phase: "do", result: "blocked", note: "备份目录只读，请挂载授权卷" }, new AbortController().signal);
  assert.equal(s.work.attention()[0].kind, "human-block"); assert.equal(s.store.handoffOpen(i.id)?.to, "human");
  assert.equal(s.work.resumeAfterRestart(), 0); assert.equal(await s.work.startRun(s.work.find(v.key), "巡检"), null);
  await s.runtime.waitFor(t.id); await assert.rejects(s.work.unblock(v.key, " "), /处理结果/);
  s.work["settings"].patch({ paused: true }); await s.work.unblock(v.key, "授权卷已挂载");
  assert.equal(s.work.find(v.key).humanBlock, null); assert.ok(!s.work.attention().some(a => a.kind === "human-block"));
});

test("记录：状态变化时自动写一条交接记录，界面能读到当前在等谁", async () => {
  const s = setup();
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", status: "backlog" });
  await tick();
  const i = s.work.find(v.key);
  i.status = "in_review"; i.lifecycleDone = true; i.pr = { number: 3, branch: "b", state: "open", checks: "passing", tests: null, reviewed: true, guard: "改动 900 行，超过自动合并上限 800 行", simulated: true } as never;
  s.work["save"](i);
  await tick();
  const w = s.work.view(s.work.find(v.key)).wait!;
  assert.equal(w.to, "agent", "交给负责人决定，不是等你");
  assert.equal(w.owner, "project-lead");
  assert.match(w.reason, /交给负责人决定：.*超过自动合并上限/);
  assert.ok(w.due, "到期交给负责人");
  assert.ok(!s.work.waiting().some((x) => x.key === v.key), "不出现在「等你处理」");
});

test("孤儿：巡检先记下，期限到了接着推；一小时内恢复两次后交给人", async () => {
  const s = setup();
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", status: "backlog" });
  const i = s.work.find(v.key);
  // 显示进行中，但没有任何运行：被重启打断、恢复又失败了的样子
  i.status = "in_progress"; i.assignee = "developer"; i.cycle = 1; i.phases = [{ cycle: 1, phase: "do", result: "active", note: "", startedAt: new Date().toISOString(), endedAt: null }] as never; i.phase = "do";
  s.store.docPut("issues", i.id, i);
  const started: string[] = [];
  s.work.startRun = (async (x: { id: number }) => { started.push(String(x.id)); const c = s.work.find(v.key); c.status = "in_progress"; s.store.docPut("issues", c.id, c); return null; }) as never;
  assert.equal(await s.work.watch(), 0, "第一次只记下孤儿");
  assert.equal(s.work.view(s.work.find(v.key)).wait?.code, "orphan-start");
  expire(s, i.id);
  assert.equal(await s.work.watch(), 1);
  assert.equal(started.length, 1);
  assert.match(s.work.detail(v.key).activity.map((a: { body: string }) => a.body).join("\n"), /🧭 显示进行中，但没有任何运行或验收在进行，接着推进/);
  // 推了还是孤儿：再记一条，期限到了第二次恢复
  await s.work.watch(); expire(s, i.id); await s.work.watch();
  assert.equal(started.length, 2);
  await s.work.watch(); expire(s, i.id); await s.work.watch();
  assert.equal(started.length, 2, "第三次不再自动恢复");
  assert.ok(s.work.find(v.key).stuck, "交给人");
  await tick();
  assert.equal(s.work.view(s.work.find(v.key)).wait?.code, "stuck");
});

test("总开关关掉：只记录，不处理", async () => {
  const s = setup();
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", status: "backlog" });
  const i = s.work.find(v.key);
  i.status = "in_progress"; i.assignee = "developer"; i.phase = "do";
  s.store.docPut("issues", i.id, i);
  let n = 0;
  s.work.startRun = (async () => { n++; return null; }) as never;
  await s.work.watch(false); expire(s, i.id);
  assert.equal(await s.work.watch(false), 0);
  assert.equal(n, 0);
  assert.equal(s.work.view(s.work.find(v.key)).wait?.code, "orphan-start");
});

test("协作运行按实际工单展示，不占开发名额，也不触发开发收尾", async () => {
  const s = setup(); const v = await s.work.create({ projectId:s.p.id,title:'协作记录',status:'backlog' });
  const other = await s.work.create({ projectId:s.p.id,title:'另一张单',status:'backlog' });
  const job = s.runtime.callAgent('project-lead','分析', {collaboration:{issueId:v.id,activity:'负责人决策'}});
  const d = s.work.detail(v.key); assert.equal(d.collaborations.length,1); assert.equal(d.collaborations[0].activity,'负责人决策');
  assert.equal(s.store.getTask(d.collaborations[0].id)?.issueId,null); assert.equal(d.activeRuns,0); assert.equal(s.work.detail(other.key).collaborations.length,0);
  const result=await job; assert.equal(result.taskId,d.collaborations[0].id); assert.equal(s.work.detail(v.key).collaborations.length,0);assert.equal(s.work.find(v.key).status,'backlog');
});

test("本地零差异须由负责人核验目标提交；不调用合并，不伪造 PR", async () => {
  const s = setup();
  s.store.docPut('projects',s.p.id,{...s.store.docGet('projects',s.p.id)!,repo:{fullName:'fixture/app',defaultBranch:'dev'},delivery:{mode:'local',baseBranch:'dev',localPath:'/fixture'}});
  const v = await s.work.create({projectId:s.p.id,title:'后端计算',status:'backlog'});
  const i = s.work.find(v.key); Object.assign(i,{status:'in_review',lifecycleDone:true,assignee:'developer',pr:{number:0,branch:'agent/ho-1',local:'local',state:'open',files:0,checks:'passing',reviewed:true,guard:'独立评审没有放行'}});s.store.docPut('issues',i.id,i);
  const target='a'.repeat(40); s.work['workspace'].localCoverage=async()=>({clean:true,ahead:0,status:'',target,head:'b'.repeat(40),base:'dev'});
  s.work['merge']=async()=>assert.fail('不应合并');s.work['recycle']=()=>{};
  s.runtime.callAgent=async(_a,q)=>{assert.match(q,/零 diff 不证明需求已完成/);return {status:'completed',result:`核验本地 ${target}：逐项检查与测试通过。\n决定：本地已覆盖`,error:null,taskId:'t',timedOut:false};};
  await s.work.watch();expire(s,i.id);await s.work.watch();
  assert.equal(s.work.find(v.key).status,'done',s.work.detail(v.key).activity.map(c=>c.body).join('\n'));assert.equal(s.work.find(v.key).pr,null);
});

test("等人超时：交给负责人代为决定；不再给「等人」选项，负责人拿不准时按保守默认（退回），不交给人", async () => {
  const s = setup();
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", status: "backlog" });
  const i = s.work.find(v.key);
  i.status = "in_review"; i.lifecycleDone = true; i.assignee = "developer";
  i.pr = { number: 3, branch: "b", state: "open", checks: "passing", tests: null, reviewed: true, guard: "改动 900 行，超过自动合并上限 800 行", simulated: true } as never;
  s.store.docPut("issues", i.id, i);
  const asked: string[] = [];
  let started = 0;
  s.work.startRun = (async () => { started++; return null; }) as never;
  s.runtime.callAgent = (async (_a: string, q: string) => { asked.push(q); return { taskId: "t", status: "completed", result: "改动集中在导入模块，但我拿不准迁移是否安全。\n决定：等人", error: null, timedOut: false }; }) as never;
  await s.work.watch(); expire(s, i.id);
  assert.equal(await s.work.watch(), 1);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /停住了：被安全护栏拦下/);
  assert.match(asked[0], /「合并」、「退回」/);
  assert.doesNotMatch(asked[0], /「等人」/);
  assert.match(asked[0], /仅当已有证据表明需要授权或必须由人执行的外部操作/);
  const log = s.work.detail(v.key).activity.map((a: { body: string }) => a.body).join("\n");
  assert.match(log, /交给 project-lead 决定/);
  assert.match(log, /代为决定：退回（负责人没给出可执行的决定，按默认处理）/);
  assert.equal(started, 1, "退回开发、重新开跑");
  assert.equal(s.work.find(v.key).resumeFrom, "do");
  await s.work.watch(); expire(s, i.id); await s.work.watch();
  assert.equal(asked.length, 1, "同一条交接只问一次");
});

test("等人超时：负责人决定退回，交回开发", async () => {
  const s = setup();
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", status: "backlog" });
  const i = s.work.find(v.key);
  i.status = "in_review"; i.lifecycleDone = true; i.assignee = "developer"; i.cycle = 1;
  i.pr = { number: 3, branch: "b", state: "open", checks: "passing", tests: null, reviewed: true, guard: "改动 900 行，超过自动合并上限 800 行", simulated: true } as never;
  s.store.docPut("issues", i.id, i);
  s.runtime.callAgent = (async () => ({ taskId: "t", status: "completed", result: "导入没有做行数上限。\n决定：退回", error: null, timedOut: false })) as never;
  let started = 0;
  s.work.startRun = (async () => { started++; return null; }) as never;
  await s.work.watch(); expire(s, i.id); await s.work.watch();
  const cur = s.work.find(v.key);
  assert.equal(started, 1);
  assert.equal(cur.status, "todo");
  assert.equal(cur.resumeFrom, "do");
  assert.equal(cur.pr?.guard, null);
});

test("全流程无人：已合并的单按负责人验收流转；已指派没开始直接开始；等人合并可交给负责人", () => {
  const merged = { ...base, status: "in_review", lifecycleDone: true, pr: { number: 0, state: "merged", guard: null, reviewed: true, local: true, ciFailing: false } } as Facts;
  assert.equal(classify({ ...merged, leadAccepted: true }).to, "none", "负责人验收过：Hub 这边结束，不等人");
  assert.equal(classify({ ...merged, leadAccepted: true }).code, "lead-accepted");
  assert.equal(classify({ ...merged, leadAccepts: true }).rescue, "lead-accept");
  assert.equal(classify({ ...merged, needPageQa: true }).rescue, "page-qa", "页面验收没过也没在跑：补做");
  assert.equal(classify(merged).code, "accept", "没开负责人验收：照旧等人");
  const started = classify({ ...base, status: "todo", lastRun: null });
  assert.equal(started.rescue, "start");
  assert.notEqual(started.to, "human");
  const waitMerge = classify({ ...base, status: "in_review", lifecycleDone: true, pr: { number: 3, state: "open", guard: null, reviewed: true, local: false, ciFailing: false } });
  assert.equal(waitMerge.code, "merge");
  assert.equal(waitMerge.rescue, "lead", "等人合并：到期交给负责人");
});

test("从 Linear 导入、没指派智能体、Hub 没跑过的单：人在 Linear 上处理，不算卡住、不等人", () => {
  const w = classify({ ...base, status: "in_review", assignee: null, lastRun: null, lifecycleDone: false, stuck: "显示待审核，但生命周期没有走完" } as Facts);
  assert.equal(w.code, "unowned");
  assert.equal(w.to, "none");
  assert.equal(w.rescue ?? null, null);
  // 指派了智能体的照常处理
  assert.notEqual(classify({ ...base, status: "in_review", lifecycleDone: false, stuck: "x" } as Facts).code, "unowned");
});

test("负责人代为决定：同一张单一小时内最多问 3 次，防止「重试 → 又卡住 → 再问」空转", async () => {
  const s = setup();
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", status: "backlog" });
  const i = s.work.find(v.key);
  i.status = "in_review"; i.lifecycleDone = true; i.assignee = "developer";
  i.pr = { number: 3, branch: "b", state: "open", checks: "passing", tests: null, reviewed: true, guard: "改动 900 行，超过自动合并上限 800 行", simulated: true } as never;
  s.store.docPut("issues", i.id, i);
  let asked = 0;
  s.runtime.callAgent = (async () => { asked++; return { taskId: "t", status: "completed", result: "决定：合并", error: null, timedOut: false }; }) as never;
  (s.work as unknown as { afterDeliver: unknown }).afterDeliver = async () => {};
  for (let k = 0; k < 5; k++) {
    // 每次决定完又回到同一个等人状态
    const cur = s.work.find(v.key); cur.pr!.guard = "改动 900 行，超过自动合并上限 800 行"; cur.mergeApproved = null; s.store.docPut("issues", cur.id, cur);
    await s.work.watch(); expire(s, i.id); s.store["db"].prepare(`UPDATE handoffs SET handled = 0 WHERE issue_id = ?`).run(i.id); await s.work.watch();
  }
  assert.equal(asked, 3);
  assert.match(s.work.detail(v.key).activity.map((a: { body: string }) => a.body).join("\n"), /一小时内已经请负责人决定了 3 次/);
});

test("排队等名额不算卡住：名额一空自动开始，不走恢复、不交给负责人", () => {
  const w = classify({ ...base, status: "todo", lastRun: null, hold: { kind: "slot" }, stuck: "已指派但还没有开始运行" } as Facts);
  assert.equal(w.code, "slot");
  assert.equal(w.to, "timer");
  assert.equal(w.rescue ?? null, null);
});

test("在途评审只在超期时请已配置的负责人跟进一次，不打断评审或重复派工", async () => {
  const s = setup(); const v = await s.work.create({projectId: s.p.id, title: "慢评审", status: "backlog"});
  const i = s.work.find(v.key); Object.assign(i, {status:"in_review",assignee:"developer",lifecycleDone:true}); s.store.docPut("issues",i.id,i);
  s.work["hubOps"].set(i.id,["senior-review"]);
  const called:string[] = []; s.runtime.callAgent = (async (agent:string) => { called.push(agent); return {status:"completed",result:"等待已有评审返回"}; }) as never;
  await s.work.watch(); assert.equal(called.length,0); expire(s,i.id);
  await s.work.watch(false); assert.equal(called.length,0); await s.work.watch(); await s.work.watch();
  assert.deepEqual(called,["project-lead"]); assert.equal(s.store.handoffOpen(i.id)?.code,"hub-senior-review");
  assert.equal(s.work.attention().length,0);
});

test("3 轮用完：负责人可以「再给一轮」（最多追加 2 轮），不再只能选会立刻失败的重试", async () => {
  const s = setup();
  const v = await s.work.create({ projectId: s.p.id, title: "批量导入", status: "backlog" });
  const i = s.work.find(v.key);
  Object.assign(i, { status: "todo", assignee: "developer", cycle: 3 });
  s.store.docPut("issues", i.id, i);
  // 最近一次运行：3 轮用完失败
  const t = s.runtime.submit("developer", "x", { source: "issue", issueId: i.id });
  s.store.updateTask(t.id, { status: "failed", error: "已进行 3 轮仍未通过（测试连续 3 次未通过）" });
  const asked: string[] = [];
  s.runtime.callAgent = (async (_a: string, q: string) => { asked.push(q); return { taskId: "t", status: "completed", result: "只差 c1 一条，方向是对的。\n决定：再给一轮", error: null, timedOut: false }; }) as never;
  let started = 0;
  s.work.startRun = (async () => { started++; return null; }) as never;
  const h = { id: 1, issueId: i.id, seq: 1, to: "agent", owner: "project-lead", code: "run-failed", reason: "运行失败，需要你处理：已进行 3 轮仍未通过（测试连续 3 次未通过）", at: new Date().toISOString(), due: null, rescue: "lead", handled: 0, endedAt: null, outcome: null };
  const ok = await (s.work as unknown as { leadDecide: (i: unknown, h: unknown) => Promise<boolean> }).leadDecide(s.work.find(v.key), h);
  assert.ok(asked[0].includes("「再给一轮」"));
  assert.ok(!asked[0].includes("「重试」"), "3 轮用完时不给重试");
  assert.equal(ok, true);
  assert.equal(s.work.find(v.key).extraCycles, 1);
  assert.equal(started, 1);
});

test("没 PR 且分支相对主干零改动：负责人能选「关闭」按无代码交付完成，不再给「重试」（OPS-490 连选 15 次重试）", async () => {
  const s = setup();
  s.store.docPut("projects", s.p.id, { ...s.store.docGet("projects", s.p.id)!, repo: { fullName: "o/r", defaultBranch: "dev" } });
  const v = await s.work.create({ projectId: s.p.id, title: "注入口径", status: "backlog" });
  const i = s.work.find(v.key);
  Object.assign(i, { status: "in_review", assignee: "developer", lifecycleDone: true, reworkLog: [{ kind: "no-pr", at: new Date().toISOString() }] });
  s.store.docPut("issues", i.id, i);
  const ws = s.work["workspace"] as unknown as Record<string, unknown>;
  Object.assign(ws, { enabledFor: () => true, dir: () => "/tmp/ho-1", noDiff: async () => ({ clean: true, ahead: 0, base: "dev", status: "" }) });
  (s.work as unknown as { recycle: () => void }).recycle = () => {};
  // 模拟模式下 facts 一律当没有仓库：这里要的是真实项目里「有仓库、没 PR」的判定
  const facts0 = (s.work as unknown as { facts: (i: unknown) => Facts }).facts.bind(s.work);
  (s.work as unknown as { facts: (i: unknown) => Facts }).facts = (x) => ({ ...facts0(x), hasRepo: true });
  const asked: string[] = [];
  s.runtime.callAgent = (async (_a: string, q: string) => { asked.push(q); return { taskId: "t", status: "completed", result: "需求已由 HO-9 交付并合并。\n决定：关闭", error: null, timedOut: false }; }) as never;
  const h = { id: 1, issueId: i.id, seq: 1, to: "human", owner: "project-lead", code: "no-pr", reason: "代码没有提交成 PR，需要你检查分支", at: new Date().toISOString(), due: null, rescue: "lead", handled: 0, endedAt: null, outcome: null };
  const ok = await (s.work as unknown as { leadDecide: (i: unknown, h: unknown) => Promise<boolean> }).leadDecide(s.work.find(v.key), h);
  assert.equal(ok, true);
  assert.ok(asked[0].includes("「关闭」"));
  assert.ok(!asked[0].includes("「重试」"), "零改动时重试只会再开不出 PR");
  const cur = s.work.find(v.key);
  assert.equal(cur.status, "done");
  assert.match(s.work.detail(v.key).activity.map((c) => c.body).join("\n"), /按无代码交付完成[\s\S]*HO-9/);
});
