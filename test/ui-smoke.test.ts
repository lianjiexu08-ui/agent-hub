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
  const hub = spawn(process.execPath, ["src/index.ts"], { env: { ...process.env, PORT: String(port), HUB_SIMULATE: "1", HUB_DATA: data, HUB_USER: "admin", HUB_PASSWORD: "smoke-test-pass" }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  hub.stdout.on("data", (d) => (log += d));
  hub.stderr.on("data", (d) => (log += d));
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath: chrome!, headless: true });
  try {
    const t0 = Date.now();
    while (!log.includes("listening")) { if (Date.now() - t0 > 30_000) throw new Error(`Hub 没有起来：${log.slice(-500)}`); await new Promise((r) => setTimeout(r, 100)); }
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`); });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });
    await page.locator(".auth-field input:visible").first().fill("admin");
    await page.fill("input[type=password]", "smoke-test-pass");
    await page.keyboard.press("Enter");
    await page.waitForSelector("nav button[data-view]", { state: "visible" });
    // 侧边栏「更多」里的页面也要检查：先展开
    if (await page.locator("#navMore").count() && await page.locator("#navMoreList[hidden]").count()) await page.click("#navMore");
    // 只点看得见的入口（有的入口按设置隐藏）
    const views = await page.$$eval("nav button[data-view]", (bs) => bs.filter((b) => (b as HTMLElement).offsetParent !== null).map((b) => (b as HTMLElement).dataset.view!));
    assert.ok(views.length >= 10, `侧边栏（含「更多」）只有 ${views.length} 个入口`);
    for (const v of views) {
      await page.click(`nav button[data-view="${v}"]`);
      // 页面是异步渲染的（先取数据）：最多等 5 秒
      let shown = false;
      for (let n = 0; n < 25 && !shown; n++) {
        await page.waitForTimeout(200);
        shown = await page.$eval(`#view-${v}`, (el) => el.classList.contains("active") && (el as HTMLElement).innerText.trim().length > 0).catch(() => false);
      }
      assert.ok(shown, `页面 ${v} 没有渲染出内容\n${errors.join("\n")}`);
    }
    // 打开一张工作项的详情抽屉
    await page.click('nav button[data-view="issues"]');
    await page.waitForTimeout(500);
    const card = page.locator("#view-issues .card:visible").first();
    if (await card.count()) { await card.click(); await page.waitForSelector("#drawer.open", { timeout: 5000 }); }
    assert.deepEqual(errors, [], errors.join("\n"));
  } finally {
    await browser.close();
    hub.kill();
  }
});
