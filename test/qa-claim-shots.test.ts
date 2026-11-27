/** tester 不按顺序验时，截图挂错用例；汇报 passed 时要能认领，而不是被判「没截图」 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { claimShots, type QARun } from "../src/qa.ts";

const step = (shot?: string) => ({ desc: "screenshot", cmd: "browser screenshot", status: "passed" as const, at: "t", ...(shot ? { shot } : {}) });
const run = () => ({
  cursor: { c: 0, s: 0 },
  cases: [
    { id: "c1", kind: "browser", status: "running", steps: [step(), step("qr-1.png")] },
    { id: "c2", kind: "browser", status: null, steps: [] },
    { id: "c3", kind: "browser", status: null, steps: [] },
  ],
}) as unknown as QARun;

test("给后面用例截的图挂在光标那条上：汇报那条时认领过来", () => {
  const r = run();
  claimShots(r, r.cases[1], "看到了");
  assert.equal(r.cases[1].steps.at(-1)!.shot, "qr-1.png");
  assert.equal(r.cases[0].steps.length, 0, "从光标那条移走");
});

test("说明里点名本次验收的截图：复用；不认不存在的文件", () => {
  const r = run();
  r.cases[0].status = "passed"; // 光标那条已汇报，不再挪它的截图
  claimShots(r, r.cases[2], "同一页面，见 qr-1.png；另见 fake.png");
  assert.deepEqual(r.cases[2].steps.map((s) => s.shot), ["qr-1.png"]);
  assert.equal(r.cases[0].steps.length, 2);
});
