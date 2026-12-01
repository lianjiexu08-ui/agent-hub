/** 内置技能升级：新技能自动加入；用户改写过的内置技能保留原样，只打版本号 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.ts";
import { Settings } from "../src/settings.ts";
import { tmpWs } from "./helpers.ts";

test("新内置技能「界面视觉设计」自动加入，前端规范要求加载它", () => {
  const store = new Store(":memory:");
  new Settings(store);
  const ui = store.docGet<{ instructions: string }>("skills", "ui-visual-design");
  assert.ok(ui && /截图自查/.test(ui.instructions));
  assert.match(store.docGet<{ instructions: string }>("skills", "frontend-dev")!.instructions, /ui-visual-design/);
});

test("用户改写过的内置技能：升级时保留", () => {
  const store = new Store(":memory:");
  new Settings(store);
  const mine = "## 我们自己的前端规范\n" + "x".repeat(500);
  store.docPut("skills", "frontend-dev", { ...store.docGet("skills", "frontend-dev")!, instructions: mine, seedVersion: 2 });
  new Settings(store);
  const cur = store.docGet<{ instructions: string; seedVersion: number }>("skills", "frontend-dev")!;
  assert.equal(cur.instructions, mine);
  assert.equal(cur.seedVersion, 3);
});

test("常驻技能正文直接进提示，其余技能只列目录", async () => {
  const { Runtime } = await import("../src/runtime.ts");
  const { Work } = await import("../src/work.ts");
  const { Notifier } = await import("../src/notify.ts");
  const { GitHub } = await import("../src/github.ts");
  const { Linear } = await import("../src/linear.ts");
  const { Workspace } = await import("../src/workspace.ts");
  const { simulatedLLM } = await import("../src/simulate.ts");
  const store = new Store(":memory:");
  const settings = new Settings(store);
  const runtime = new Runtime(store, simulatedLLM({ delayMs: [1, 2] }), { maxConcurrency: 1, maxDepth: 1, maxHops: 1 });
  const work = new Work(store, runtime, { notify: new Notifier(store, () => settings.get().notify), settings, github: new GitHub(() => null), linear: new Linear(() => null), workspace: new Workspace(tmpWs(), () => null), simulate: true });
  const extra = (work as unknown as { systemExtra: (t: unknown, a: { skills: string[] }) => string }).systemExtra({}, { skills: ["ui-visual-design", "git-pr-workflow"] });
  assert.match(extra, /必须遵守的技能规范[\s\S]*截图自查/);
  assert.match(extra, /可用技能[\s\S]*git-pr-workflow/);
  assert.doesNotMatch(extra, /可用技能[\s\S]*ui-visual-design/);
});
