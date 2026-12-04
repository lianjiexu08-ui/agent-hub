/**
 * CLI 底座兜底：智能体的模型用不了（并发超限、额度用完、鉴权失败）时换兜底链里下一个能用的模型重跑；
 * 之后一段时间内新任务直接走兜底，不再先失败一次。任务本身的错误不换模型。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";
import { Runtime, type CliExecutor } from "../src/runtime.ts";
import { AgentSchema } from "../src/types.ts";
import { providerDown } from "../src/transient.ts";

const KIMI_BUSY = `403: {"message":"You've reached your concurrent request limit. Please wait for your ongoing requests to finish and try again.","type":"access_terminated_error"}`;

function setup(fail: (model: string, input: string) => string | null) {
  const calls: { input: string; runtime: string; model: string; fresh?: boolean }[] = [];
  const cli: CliExecutor = {
    fallbacks: (a) => [{ runtime: "pi", model: "zai/glm-5.4" }, { runtime: "claude-code", model: "" }].filter((c) => !(c.runtime === a.runtime && c.model === a.cliModel)),
    run: async (task, agent, ctx) => {
      calls.push({ input: task.input, runtime: agent.runtime, model: agent.cliModel, fresh: ctx.fresh });
      const err = fail(agent.cliModel, task.input);
      if (err) throw new Error(err);
      return { result: `${agent.runtime}:${agent.cliModel}` };
    },
  };
  const store = new Store(":memory:");
  store.upsertAgent(AgentSchema.parse({ name: "backend-dev", runtime: "pi", cliModel: "kimi-coding/k3.1-pro", allowedModels: [{runtime:"pi",model:"zai/glm-5.4"},{runtime:"claude-code",model:""}] }));
  const runtime = new Runtime(store, { create: async () => { throw new Error("不应调用内置模型"); } }, { maxConcurrency: 4, maxDepth: 2, maxHops: 2 });
  runtime.cli = cli;
  const notes: string[] = [];
  runtime.setHooks({ fallback: (_t, from, to) => notes.push(`${from} → ${to}`) });
  return { runtime, calls, notes, store, cli };
}

test("Kimi 并发超限：自动改用 GLM 跑完；随后的任务直接走 GLM", async () => {
  const { runtime, calls, notes } = setup((m) => (m.startsWith("kimi") ? KIMI_BUSY : null));
  const a = await runtime.waitFor(runtime.submit("backend-dev", "A").id);
  assert.equal(a.status, "completed", a.error ?? "");
  assert.equal(a.result, "pi:zai/glm-5.4");
  assert.ok(a.route?.host);
  assert.equal(a.route.configured.model, "kimi-coding/k3.1-pro");
  assert.deepEqual(a.route.steps.map((s) => s.model), ["kimi-coding/k3.1-pro", "zai/glm-5.4"]);
  assert.match(a.route.steps[1].reason, /运行中兜底/);
  assert.deepEqual(notes, ["pi kimi-coding/k3.1-pro → pi zai/glm-5.4"]);
  assert.equal(calls[1].fresh, false, "同一个底座（pi）换模型可以续原来的会话");
  const b = await runtime.waitFor(runtime.submit("backend-dev", "B").id);
  assert.equal(b.result, "pi:zai/glm-5.4");
  assert.match(b.route!.steps.at(-1)!.reason, /避让期/);
  assert.deepEqual(calls.filter((c) => c.input === "B").map((c) => c.model), ["zai/glm-5.4"], "Kimi 在冷却期内，不再先失败一次");
});

test("GLM 也额度用完：换到 Claude Code，开新会话", async () => {
  const { runtime, calls } = setup((m) => (m ? `429: Usage limit reached for 5 hour. Your limit will reset at 2099-01-01 00:00:00` : null));
  const a = await runtime.waitFor(runtime.submit("backend-dev", "A").id);
  assert.equal(a.result, "claude-code:");
  assert.deepEqual(calls.map((c) => c.model), ["kimi-coding/k3.1-pro", "zai/glm-5.4", ""]);
  assert.equal(calls[2].fresh, true, "跨底座不续别家 CLI 的会话");
});

test("任务本身的错误不换模型；全部不可用时照常失败", async () => {
  const own = setup(() => "已进行 3 轮仍未通过");
  const a = await own.runtime.waitFor(own.runtime.submit("backend-dev", "A").id);
  assert.equal(a.status, "failed");
  assert.equal(own.calls.length, 1);
  const all = setup(() => "401 Unauthorized: invalid api key");
  const b = await all.runtime.waitFor(all.runtime.submit("backend-dev", "B").id);
  assert.equal(b.status, "failed");
  assert.equal(all.calls.length, 3, "每个候选都试了一次");
});

test("负责人无备用授权：排队、策略建议与鉴权失败都不能改投全局便宜模型", async () => {
  const s=setup(()=>"401 Unauthorized"); s.store.upsertAgent(AgentSchema.parse({name:"project-lead",runtime:"claude-code",cliModel:"opus"}));
  s.cli.overflow=()=>1; s.cli.queued=()=>50; s.runtime.setHooks({agentFor:(_t,a)=>({...a,runtime:"pi",cliModel:"cheap"})});
  const t=await s.runtime.waitFor(s.runtime.submit("project-lead","判断").id);
  assert.equal(t.status,"failed"); assert.deepEqual(s.calls.map(c=>c.model),["opus"]);
});

test('扫描批次主底座满时不等队列堆起来；只用已授权的空闲备用模型',async()=>{
  const {runtime,store,cli}=setup(()=>null);
  store.upsertAgent(AgentSchema.parse({name:'backlog-scanner',runtime:'claude-code',cliModel:'opus',allowedModels:[{runtime:'pi',model:'fixture/gpt'}]}));
  cli.busy=rt=>rt==='claude-code';cli.queued=()=>0;cli.overflow=()=>2;
  cli.fallbacks=()=>[{runtime:'pi',model:'not-approved'},{runtime:'pi',model:'fixture/gpt'}];
  const t=await runtime.waitFor(runtime.submit('backlog-scanner','batch',{boardScope:{projectId:'p',column:'todo',issueIds:[1],activity:'扫描'}}).id);
  assert.equal(t.model,'fixture/gpt');assert.equal(t.route?.configured.model,'opus');
});

test("providerDown 识别", () => {
  for (const e of [KIMI_BUSY, "429 Too Many Requests", "401 Unauthorized", "Invalid API key · Please run /login", "fetch failed"]) assert.ok(providerDown(e), e);
  for (const e of ["已进行 3 轮仍未通过", "需求不清楚", "agent backend-dev was deleted"]) assert.ok(!providerDown(e), e);
});

test("用不了的模型记下来：重启后仍然避开；同一个模型只通知一次", async () => {
  const s = setup((m) => (m.startsWith("kimi") ? "401 Unauthorized: invalid api key" : null));
  const downs: string[] = [];
  s.runtime.setHooks({ modelDown: (k) => downs.push(k) });
  await s.runtime.waitFor(s.runtime.submit("backend-dev", "A").id);
  await s.runtime.waitFor(s.runtime.submit("backend-dev", "B").id);
  assert.deepEqual(downs, ["pi|kimi-coding/k3.1-pro"], "冷却期内不重复通知");
  const again = new Runtime(s.store, { create: async () => { throw new Error("x"); } }, { maxConcurrency: 4, maxDepth: 2, maxHops: 2 });
  again.cli = s.cli;
  const before = s.calls.length;
  await again.waitFor(again.submit("backend-dev", "C").id);
  assert.deepEqual(s.calls.slice(before).map((c) => c.model), ["zai/glm-5.4"], "重启后直接走兜底");
});

test("兜底时挑有空位的：下一个候选满载就用再下一个；自己的模型满了照常排队", async () => {
  const s = setup((m) => (m.startsWith("kimi") ? KIMI_BUSY : null));
  s.cli.busy = (rt, m) => rt === "pi" && m === "zai/glm-5.4";
  const a = await s.runtime.waitFor(s.runtime.submit("backend-dev", "A").id);
  assert.equal(a.result, "claude-code:", "GLM 满载，直接用空闲的 Claude Code");
  const own = setup(() => null);
  own.cli.busy = () => true;
  const b = await own.runtime.waitFor(own.runtime.submit("backend-dev", "B").id);
  assert.equal(b.result, "pi:kimi-coding/k3.1-pro", "自己的模型能用就用，满了排队而不是换");
});

test("Hub 退出过程中被杀掉的 CLI：不记失败，保持运行中，由新进程统一标为被重启中断", async () => {
  let kill: (e: Error) => void = () => {};
  const s = setup(() => null);
  s.cli.run = () => new Promise((_, rej) => { kill = rej; });
  const t = s.runtime.submit("backend-dev", "A");
  await new Promise((r) => setTimeout(r, 30));
  s.runtime.shuttingDown = true;
  kill(new Error("pi 退出码 143：（无输出）"));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.store.getTask(t.id)!.status, "running");
  assert.equal(s.store.failInterrupted(), 1);
  assert.match(s.store.getTask(t.id)!.error ?? "", /interrupted by service restart/);
});

test("自己的模型排队太长：溢出到有空位的兜底模型", async () => {
  const s = setup(() => null);
  s.cli.busy = (rt, m) => rt === "pi" && m === "kimi-coding/k3.1-pro";
  s.cli.queued = (rt, m) => (m === "kimi-coding/k3.1-pro" ? 3 : 0);
  s.cli.overflow = () => 2;
  const a = await s.runtime.waitFor(s.runtime.submit("backend-dev", "A").id);
  assert.equal(a.result, "pi:zai/glm-5.4");
  assert.match(a.route!.steps.at(-1)!.reason, /排队溢出/);
  s.cli.queued = () => 1;
  const b = await s.runtime.waitFor(s.runtime.submit("backend-dev", "B").id);
  assert.equal(b.result, "pi:kimi-coding/k3.1-pro", "排队不长时仍然用自己的模型");
});
