/**
 * 页面冒烟检查：演示模式起一个 Hub，登录后逐个打开侧边栏里的每个页面，确认没有脚本报错、页面主体渲染出来了。
 * 前端没有构建步骤、拆成多个按顺序加载的脚本，改坏任何一个页面的加载都应该在这里失败。
 * 本机没有 Chrome 时跳过。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { findChrome } from "../src/browser.ts";

const chrome = findChrome();
const freePort = () => new Promise<number>((res) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });

test("页面冒烟：每个页面都能打开，没有脚本报错", { skip: !chrome && "本机没有 Chrome", timeout: 120_000 }, async () => {
  const port = await freePort();
  const data = mkdtempSync(join(tmpdir(), "hub-smoke-"));
  const hub = spawn(process.execPath, ["src/index.ts"], { env: { ...process.env, PORT: String(port), HUB_SIMULATE: "1", HOST: "127.0.0.1", HUB_DB: join(data, "smoke.db"), HUB_DATA: data, HUB_USER: "admin", HUB_PASSWORD: "smoke-test-pass" }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  hub.stdout.on("data", (d) => (log += d));
  hub.stderr.on("data", (d) => (log += d));
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: chrome!, headless: true });
  try {
    const t0 = Date.now();
    while (!log.includes("listening")) { if (Date.now() - t0 > 30_000) throw new Error(`Hub 没有起来：${log.slice(-500)}`); await new Promise((r) => setTimeout(r, 100)); }
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    // 初次登录的可选设置弹窗取决于初始化时序，按正常用户路径关闭它。
    const later = page.locator("#setupModal .setup-later");
    await page.addLocatorHandler(later, () => later.click());
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`); });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });
    await page.locator(".auth-field input:visible").first().fill("admin");
    await page.fill("input[type=password]", "smoke-test-pass");
    await page.keyboard.press("Enter");
    await page.waitForSelector("nav button[data-view]", { state: "visible" });
    const mainViews = await page.locator('.sidebar nav button').evaluateAll((bs) => bs.map((b) => (b as HTMLElement).dataset.view));
    assert.deepEqual(mainViews, ["home", "goals", "issues", "insights", "settings"]);
    for (const [v, parent] of Object.entries({ home: "home", goals: "goals", issues: "issues", insights: "insights", center: "insights", testing: "insights", host: "insights", settings: "settings", project: "settings", config: "settings" })) {
      await page.click(`.sidebar button[data-view="${parent}"]`);
      if (parent !== v) await page.locator(`#sectionNav a[data-section="${v}"]`).click();
      // 页面是异步渲染的（先取数据）：最多等 5 秒
      let shown = false;
      for (let n = 0; n < 25 && !shown; n++) {
        await page.waitForTimeout(200);
        shown = await page.$eval(`#view-${v}`, (el) => el.classList.contains("active") && (el as HTMLElement).innerText.trim().length > 0).catch(() => false);
      }
      assert.ok(shown, `页面 ${v} 没有渲染出内容\n${errors.join("\n")}`);
      if (v === "issues") await page.locator('#board > .bcol:last-child[data-status="human-block"]').getByText("阻塞", { exact: true }).waitFor();
      assert.equal(await page.locator(".sidebar nav .active").getAttribute("data-view"), parent);
      if (["insights", "settings"].includes(parent)) assert.equal(await page.locator('#sectionNav [aria-current="page"]').getAttribute("data-section"), v);
      else assert.ok(await page.locator("#sectionNav").isHidden());
    }
    await page.goto(`http://127.0.0.1:${port}/#view=host`);
    await page.locator("#hostPage").getByText("CPU · 整机", { exact: true }).waitFor();
    await page.locator("#hostPage .host-tile-head").filter({hasText: /磁盘|Hub 数据盘/}).first().waitFor();
    const threshold = page.getByLabel("内存使用率阈值");
    await threshold.fill("87");
    await page.locator("#hostPage").getByRole("button", { name: "保存", exact: true }).click();
    await page.getByText("启动保护已保存", { exact: true }).waitFor();
    await page.reload(); await threshold.waitFor();
    assert.equal(await threshold.inputValue(), "87");
    // 旧书签打开合并后的内容，页内仍可切换、筛选，刷新不丢位置。
    const go = (hash: string) => page.goto(`http://127.0.0.1:${port}/#${hash}`);
    await go("view=issues");
    await page.evaluate(() => (window as any).eval('act("work.create", { projectId: curProject().id, title: "扫描测试", status: "backlog" })'));
    // 延迟第一个 RPC：点击当下就有反馈，关闭后的响应不能重新打开弹窗。
    let releaseScan!: () => void;
    const scanGate = new Promise<void>((r) => { releaseScan = r; });
    await page.route("**/api/rpc", async route => {
      if (route.request().postDataJSON()?.method !== "work.scanBacklog") return route.continue();
      await scanGate;
      await route.fulfill({ json: { result: { agent: "backlog-scanner", running: false, total: 0, items: [] } } });
    });
    await page.locator('#board [data-status="backlog"] button').filter({hasText:"扫描"}).click();
    await page.getByText("正在提交待规划扫描…", { exact:true }).waitFor();
    await page.locator("#modal").getByRole("button",{name:"关闭"}).click(); releaseScan();
    await page.unrouteAll({behavior:"wait"}); assert.equal(await page.locator("#modal.open").count(),0);
    // 扫描进度有固定的落脚点：不开弹窗，看板列头和卡片上也看得到判断到第几张
    await page.route("**/api/state", async route => {
      const st = await (await route.fetch()).json();
      const it = st.issues.find((i: {status: string; title: string}) => i.status === "backlog" && i.title === "扫描测试");
      st.backlogScans = [{ projectId: it.projectId, at: new Date().toISOString(), running: true, agent: "backlog-scanner", total: 4, judged: 1, moved: 0,
        counts: { start: 1, wait: 0, clarify: 0, cancel: 0 }, progress: { batches: 2, done: 1, judging: [it.key] }, verdicts: {} }];
      await route.fulfill({ json: st });
    });
    await page.evaluate(() => (window as never as {eval: (s: string) => Promise<void>}).eval("refreshState()"));
    const backlogCol = page.locator('#board [data-status="backlog"]');
    await backlogCol.getByText("扫描 1/4", { exact: true }).waitFor();
    await backlogCol.getByText("正在判断能不能开工", { exact: true }).waitFor();
    await page.unrouteAll({behavior:"wait"});
    await go("view=tasks");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("#diag-tasks:visible #statusFilter").selectOption("completed");
    await page.locator("#rootList .task-item").first().click();
    const taskHash = new URL(page.url()).hash;
    assert.match(taskHash, /^#task=/);
    await page.reload();
    await page.locator("#diag-tasks:visible #tree .node.sel").waitFor();
    assert.equal(new URL(page.url()).hash, taskHash);
    assert.equal(await page.locator("#sectionNav [aria-current]").getAttribute("data-section"), "center");
    await page.locator('.diag-nav [data-pane="bus"]').click();
    await page.reload();
    await page.locator("#diag-bus:visible #pubTopic").waitFor();
    await go("view=bus");
    await page.locator("#diag-bus:visible #pubTopic").fill("ui-smoke");
    await page.locator("#pubContent").fill("诊断页测试消息");
    await page.click("#pubBtn");
    await page.locator("#busMessages").getByText("诊断页测试消息", { exact: true }).waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });
    await go("view=automation");
    await page.locator("#automationPage").getByRole("button", { name: "定时任务", exact: true }).click();
    await page.locator("#automationPage").getByRole("button", { name: "+ 新建定时任务" }).waitFor();
    await page.locator("#automationPage").getByRole("button", { name: "巡检记录" }).click();
    assert.match(page.url(), /view=settings&tab=automation/);
    await page.locator("#settingsPage").getByRole("button", { name: "运行与模型" }).click();
    assert.equal(await page.locator("#automationPage").count(), 0);
    await page.route("**/runtimes/pi/models", (route) => route.fulfill({ json: { models: [{ id: "fixture-gpt/astra" }, { id: "fixture-gpt/sol" }] } }));
    await page.getByRole("button", { name: "并发与配额", exact: true }).click();
    const capacity = page.locator("#capacityPanel");
    const piLimit = capacity.getByRole("spinbutton", { name: "pi上限", exact: true });
    await piLimit.fill("6");
    await capacity.getByRole("button", { name: "保存pi", exact: true }).click();
    await page.getByText("pi：上限已保存为 6", { exact: true }).waitFor();
    const chooseModel = async () => {
      await capacity.getByLabel("智能体", { exact: true }).selectOption("@pi");
      await capacity.getByLabel("供应商", { exact: true }).selectOption("fixture-gpt");
      await capacity.getByLabel("模型", { exact: true }).selectOption("fixture-gpt/sol");
    };
    await chooseModel();
    await capacity.getByLabel("fixture-gpt/sol上限").fill("2");
    await capacity.getByRole("button", { name: "保存fixture-gpt/sol" }).click();
    await page.getByText("fixture-gpt/sol：上限已保存为 2", { exact: true }).waitFor();
    const providerLimit = capacity.getByLabel("pi / fixture-gpt上限");
    await providerLimit.fill("3");
    await capacity.getByRole("button", { name: "保存pi / fixture-gpt" }).click();
    await page.getByText("pi / fixture-gpt：上限已保存为 3", { exact: true }).waitFor();
    await page.reload();
    await chooseModel();
    await providerLimit.waitFor();
    assert.equal(await capacity.getByLabel("fixture-gpt/sol上限").inputValue(), "2");
    assert.equal(await piLimit.inputValue(), "6");
    assert.equal(await providerLimit.inputValue(), "3");
    await providerLimit.fill("");
    await capacity.getByRole("button", { name: "保存pi / fixture-gpt" }).click();
    await page.getByText("pi / fixture-gpt：已取消单独限额", { exact: true }).waitFor();
    // 打开一张工作项的详情抽屉
    await page.click('nav button[data-view="issues"]');
    await page.waitForTimeout(500);
    const card = page.locator("#view-issues .icard:visible").first();
    await card.click();
    await page.waitForSelector("#drawer.open .delivery-state");
    await page.keyboard.press("Escape");

    // 从目标页提交、确认、追踪；刷新后不应再出现已确认的卡片。
    await page.click('nav button[data-view="goals"]');
    const goal = "让工单列表按状态筛选并能导出结果";
    await page.locator(".new-goal textarea").fill(goal);
    await page.getByRole("button", { name: "生成拆分计划" }).click();
    const plan = page.locator("#goalsPage .goal-plan").filter({ hasText: goal });
    await plan.waitFor({ timeout: 30000 });
    await page.click('nav button[data-view="home"]');
    page.once("dialog", (dialog) => dialog.accept());
    await page.locator("#homeChat").getByRole("button", { name: "清空", exact: true }).click();
    await page.locator("#homeChat .hero").waitFor();
    await page.click('nav button[data-view="goals"]');
    await plan.getByRole("button", { name: /创建 \d+ 个工作项/ }).click({ timeout: 30000 });
    await page.locator("#goalsPage .goal-head h2").filter({ hasText: goal }).waitFor();
    assert.equal(await page.locator("#goalsPage .goal-row").count(), 3);
    await page.goto(`http://127.0.0.1:${port}/#goals`);
    await page.reload();
    await page.click('nav button[data-view="goals"]');
    await page.locator("#goalsPage .goal-card").filter({ hasText: goal }).waitFor();
    assert.equal(await page.locator("#goalsPage .goal-plan").filter({ hasText: goal }).count(), 0);
    assert.deepEqual(errors, [], errors.join("\n"));
  } finally {
    await browser.close();
    hub.kill();
  }
});
