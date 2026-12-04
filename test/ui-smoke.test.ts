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
  // Exercise the UI against the demo Hub, not the operator's login shell, provider CLIs or auth probes.
  const hub = spawn(process.execPath, ["src/index.ts"], { env: { ...process.env, HOME:data, PATH:'/usr/bin:/bin', SHELL:'/bin/false', PORT: String(port), HUB_SIMULATE: "1", HOST: "127.0.0.1", HUB_DB: join(data, "smoke.db"), HUB_DATA: data, HUB_USER: "admin", HUB_PASSWORD: "smoke-test-pass" }, stdio: ["ignore", "pipe", "pipe"] });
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
    // 给目标页一份完成态的项目蓝图，覆盖目标顺序、统计和真实 Issue 父子树的浏览器渲染。
    await page.route("**/api/state", async route => {
      const st = await (await route.fetch()).json();
      const its = st.issues.filter((i: { status: string }) => !["done", "canceled"].includes(i.status)).slice(0, 2);
      if (its.length) {
        if (its[1]) its[1].parentId = its[0].id;
        st.projectAnalyses = [{ id: "pa-smoke", projectId: its[0].projectId, status: "done", summary: "先完成共享基础，再交付页面", startedAt: new Date().toISOString(), doneAt: new Date().toISOString(), agent: "planner", goals: [
          { id: "base", title: "共享基础", reason: "统一底层口径", issueIds: [its[0].id], dependsOn: [], order: 1 },
          ...(its[1] ? [{ id: "ui", title: "页面交付", reason: "复用共享基础", issueIds: [its[1].id], dependsOn: ["base"], order: 2 }] : []),
        ], unassigned: [], duplicates: [], warnings: [] }];
      }
      await route.fulfill({ json: st });
    });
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
      if (v === "goals" && await page.locator(".blueprint-shell").count()) {
        await page.locator(".blueprint-goal").first().waitFor();
        await page.locator(".blueprint-issue").first().waitFor();
        await page.getByText("先完成共享基础，再交付页面", { exact: true }).waitFor();
      }
      if (v === "issues") await page.locator('#board > .bcol:last-child[data-status="human-block"]').getByText("待处置", { exact: true }).waitFor().catch(e=>{throw new Error(`${e.message}\n${errors.join('\n')}`);});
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
    await go('view=project');
    const perRound = page.getByRole('spinbutton',{name:'待规划每轮最多检查几张'});
    assert.equal(await perRound.inputValue(),'8');
    await perRound.fill('0');
    await page.locator('#pgSave').getByRole('button',{name:'保存',exact:true}).click();
    await page.getByText('自动扫描的数量必须是 1–100 的整数',{exact:false}).first().waitFor();
    await perRound.fill('3');
    await page.locator('#pgSave').getByRole('button',{name:'保存',exact:true}).click();
    await page.getByText('项目设置已保存',{exact:true}).waitFor();
    await page.reload();assert.equal(await perRound.inputValue(),'3');
    assert.equal(await page.getByRole('spinbutton',{name:'待办每轮最多检查几张'}).inputValue(),'10');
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
      // 返工的主运行已经在跑，旧后端仍显示 todo，不能把卡片留在待办。
      st.issues.push({...it,id:-999,key:'SMOKE-RUN',status:'todo',runningRuns:1,activeRuns:1,title:'返工进度回归用例'});
      st.issues.push({...it,id:-997,key:'SMOKE-PLAN',status:'in_progress',runningRuns:0,activeRuns:1,title:'已派规划',staged:{lane:'plan'}}, {...it,id:-998,key:'SMOKE-REV',status:'in_review',pr:{state:'open'},runningRuns:0,activeRuns:0,title:'等评审结论',staged:{lane:'review'}});
      st.issues.push({...it,id:-990,key:'LEGACY-REV',title:'旧单返工复核',status:'in_review',pr:{local:'local',state:'open'},collaborations:[{id:'legacy-review',agent:'code-reviewer',status:'pending',activity:'独立评审'}]}, {...it,id:-991,key:'LEGACY-WAIT',title:'旧单等评审重试',status:'in_review',pr:{local:'local',state:'open'},wait:{to:'timer',code:'stage-review',reason:'等评审恢复'}});
      for(const card of [
        {id:-989,status:'in_progress',title:'返工排队样本',activeRuns:1,runningRuns:0,wait:{code:'phase-do',to:'agent',reason:'执行排队等运行槽位'}},
        {id:-988,status:'in_review',title:'合并后验收样本',pr:{local:'local',state:'merged'},wait:{to:'qa',code:'qa',reason:'页面验收排队中'}},
        {id:-987,status:'in_review',title:'人工阻塞样本',humanBlock:{reason:'需要授权'},wait:{code:'human-block',to:'human',reason:'需要授权'}}
      ]) st.issues.push({...it,key:`LANE-${-card.id}`,...card});
      for(const [id,title] of [[-993,'常规待办样本'],[-994,'建议取消样本'],[-995,'建议失效样本'],[-992,'筛选外的取消建议']] as const) st.issues.push({...it,id,key:`TODO-${-id}`,status:'todo',runningRuns:0,activeRuns:0,title});
      st.boardProgress={rounds:{[it.projectId]:{backlog:{at:new Date().toISOString(),checked:8,advanced:1},todo:{at:new Date().toISOString(),checked:2,advanced:1},'flow-wait':{at:new Date().toISOString(),checked:4,advanced:0}}},marks:{'-994':{kind:'cancel',cancelToken:'a'.repeat(64)},'-992':{kind:'cancel',cancelToken:'b'.repeat(64)},'-995':{kind:'recheck'},'-999':{kind:'cancel'}},supportsCancelSuggested:true,supportsCancelBacklog:true,scanning:[],scanGate:null};
      const project=st.projects.find((p:{id:string})=>p.id===it.projectId); project.delivery={...project.delivery,mode:'local'};
      for(const [idx,title,fields,mark] of [
        [1,'待规划样本·取舍',{},'clarify'],[2,'待规划样本·外部验收',{},'wait'],[3,'待规划样本·待复核',{},'recheck'],
        [4,'待规划样本·等上游',{deps:[{key:'PRE-1',met:false}]},'clarify'],[5,'待规划样本·回填 GitHub dev',{},null],
        [6,'待规划样本·未认领',{linear:{identifier:'OPS-TEST'},assignee:null},null],[7,'待规划样本·重复',{},'cancel'],[8,'待规划样本·首次分诊',{},null]
      ] as const){const id=-1010-idx;st.issues.push({...it,id,key:`BG-${idx}`,title,...fields});if(mark) st.boardProgress.marks[id]={kind:mark,...(mark==='cancel'?{cancelToken:'d'.repeat(64)}:{})};}
      st.issues.push({...it,id:-1111,key:'HIDDEN-1111',title:'筛选外的待规划重复卡'});st.boardProgress.marks[-1111]={kind:'cancel',cancelToken:'e'.repeat(64)};
      st.boardRuns = [
        {id:'scan-batch',agent:'backlog-scanner',runtime:'pi',model:'fx/astra',slot:'busy',boardScope:{projectId:it.projectId,column:'backlog',issueIds:[it.id,-2],activity:'判断能否转入待办'}},
        {id:'real-dev',agent:'developer',runtime:'pi',model:'fx/sol',slot:'busy',issueId:-999},
        {id:'real-review',agent:'code-reviewer',runtime:'pi',model:'fx/astra',slot:'queued',issueId:-999,activity:'独立评审',reason:'供应商限额'},
        {id:'released',agent:'developer',runtime:'pi',model:'fx/sol',slot:'idle',issueId:-999},
        {id:'other-project',agent:'scanner',slot:'busy',boardScope:{projectId:'another',column:'backlog',issueIds:[it.id],activity:'不能混入本项目'}}];
      st.backlogScans = [{ projectId: it.projectId, at: new Date().toISOString(), running: true, agent: "backlog-scanner", total: 4, judged: 1, moved: 0,
        counts: { start: 1, wait: 0, clarify: 0, cancel: 0 }, progress: { batches: 2, done: 1, judging: [it.key] }, verdicts: {} }];
      await route.fulfill({ json: st });
    });
    await page.evaluate(() => (window as never as {eval: (s: string) => Promise<void>}).eval("refreshState()"));
    const backlogCol = page.locator('#board [data-status="backlog"]');
    await page.locator('#board [data-status="in_progress"] .icard').filter({hasText:'返工进度回归用例'}).waitFor();
    assert.equal(await page.locator('#board [data-status="todo"] .icard').filter({hasText:'返工进度回归用例'}).count(),0);
    assert.equal(await page.locator('#board .bcol').count(),await page.locator('#board .lane-load').count());
    const backSummary=backlogCol.getByRole('region',{name:'待规划推进摘要'});
    await backSummary.getByText('查 8 · 转待办 1',{exact:true}).waitFor();
    assert.match(await backSummary.locator('.lane-progress-row').filter({hasText:'本列现况'}).getAttribute('title')??'',/正在分诊 1/,'完整原因包含扫描中的批次；列头只简列前两项');
    assert.equal(await page.locator('#board .lane-progress').count(),2);
    const backSlots=backlogCol.getByRole('region',{name:'待规划槽位'});
    await backSlots.getByText('占槽 1',{exact:true}).waitFor();
    assert.match(await backSlots.locator('.lane-run').filter({has:page.locator('a[href="#task=scan-batch"]')}).innerText(),/backlog-scanner[\s\S]*astra[\s\S]*一批 2 张/);
    await page.locator('#issueSearch').fill('待规划样本');
    const groups=backlogCol.locator('[data-backlog-group]');await groups.getByText('待规划样本·待复核',{exact:true}).waitFor();
    assert.deepEqual(await groups.evaluateAll(xs=>Object.fromEntries(xs.map(x=>[x.getAttribute('data-backlog-group'),x.querySelectorAll('.icard').length]))),{clarify:1,evidence:2,deps:1,remote:1,linear:1,cancel:1,other:1});
    assert.equal(await backlogCol.locator('.icard').count(),8);await backlogCol.getByText('引用的前置已满足；外部证据仍待复核',{exact:true}).waitFor();
    const backCancel=backlogCol.getByRole('region',{name:'建议取消',exact:true}).getByRole('button',{name:'一键取消本栏'});let backlogCalls=0;
    await page.route('**/api/rpc',async route=>{const q=route.request().postDataJSON();if(q.method!=='work.cancelSuggestedBacklog')return route.fallback();backlogCalls++;assert.deepEqual(q.args[1],[{id:-1017,token:'d'.repeat(64)}]);await route.fulfill({json:{result:{canceled:[-1017],skipped:[]}}});});
    page.once('dialog',d=>d.dismiss());await backCancel.click();assert.equal(backlogCalls,0);
    page.once('dialog',d=>{assert.match(d.message(),/1 张待规划卡片/);return d.accept();});await backCancel.click();await page.getByText('已取消 1 张',{exact:true}).waitFor();assert.equal(backlogCalls,1);
    await page.locator('#issueSearch').fill('待规划样本·取舍');await backlogCol.getByRole('region',{name:'建议取消',exact:true}).getByText('没有匹配的工作项').waitFor();assert.equal(await backCancel.isDisabled(),true);
    await page.locator('#issueSearch').fill('');
    const todo=page.locator('#board [data-status="todo"]');
    const regular=todo.getByRole('region',{name:'常规待办',exact:true}),suggested=todo.getByRole('region',{name:'建议取消',exact:true});
    await regular.getByText('常规待办样本',{exact:true}).waitFor();await regular.getByText('建议失效样本',{exact:true}).waitFor();await suggested.getByText('建议取消样本',{exact:true}).waitFor();
    assert.equal(await suggested.locator('.icard').count(),2);const boxes=await Promise.all([regular.boundingBox(),suggested.boundingBox()]);assert.ok(boxes[0] && boxes[1] && boxes[0].x<boxes[1].x && boxes[0].y===boxes[1].y);
    let cancelCalls=0;await page.route('**/api/rpc',async route=>{const q=route.request().postDataJSON();if(q?.method!=='work.cancelSuggestedTodos')return route.fallback();cancelCalls++;assert.deepEqual(q.args[1],[{id:-994,token:'a'.repeat(64)}]);await route.fulfill({json:{result:{canceled:[-994],skipped:[]}}});});
    page.once('dialog',d=>d.dismiss());await suggested.getByRole('button',{name:'取消 TODO-994',exact:true}).click();assert.equal(cancelCalls,0);
    await page.locator('#issueSearch').fill('常规待办样本');await suggested.getByText('没有匹配的工作项').waitFor();assert.equal(await suggested.getByRole('button',{name:'一键取消本栏'}).isDisabled(),true);
    await page.locator('#issueSearch').fill('建议取消样本');await suggested.getByText('建议取消样本',{exact:true}).waitFor();page.once('dialog',d=>d.accept());await suggested.getByRole('button',{name:'一键取消本栏'}).click();await page.getByText('已取消 1 张',{exact:true}).last().waitFor();assert.equal(cancelCalls,1);
    await page.locator('#issueSearch').fill('');
    const parent=page.locator('#board [data-status="in_progress"]');
    await parent.getByText('已派规划',{exact:true}).waitFor(); // cleared filter has been rendered
    for(const [lane,name] of [['需求理解与规划','已派规划'],['执行','返工进度回归用例'],['独立 Review','等评审结论'],['独立 Review','旧单返工复核'],['独立 Review','旧单等评审重试'],['执行','返工排队样本']]) {
      assert.equal(await parent.getByRole('region',{name:lane,exact:true}).locator('.icard').filter({hasText:name}).count(),1);
      assert.equal(await page.locator('#board .icard').filter({hasText:name}).count(),1);
    }
    assert.equal(await page.locator('#board [data-status="flow-wait"]').count(),0);
    await parent.getByRole('region',{name:'独立 Review',exact:true}).getByText(/待派评审/).first().waitFor();
    for(const [col,title] of [['in_review','合并后验收样本'],['human-block','人工阻塞样本']]) await page.locator(`#board [data-status="${col}"] .icard`).filter({hasText:title}).waitFor();
    const doing=page.getByRole('region',{name:'进行中槽位'});
    assert.match(await doing.innerText(),/占槽 1[\s\S]*排队 1[\s\S]*未占槽 1/);
    assert.equal(await doing.locator('a[href="#issue=SMOKE-RUN"]').first().innerText(),'SMOKE-RUN');
    await doing.getByText('其余 1 个任务').click();
    await doing.locator('a[href="#task=released"]').waitFor();
    await page.locator('#issueSearch').fill('返工进度回归用例');
    await backSlots.getByText('占槽 0',{exact:true}).waitFor();
    await backSummary.getByText('无等待项',{exact:true}).waitFor();
    await backSummary.getByText('查 8 · 转待办 1',{exact:true}).waitFor();
    await page.locator('#issueSearch').fill('');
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
    // 待规划等还没开工的卡片会省略重复的状态行；造一张确实在等依赖的单，不依赖列表排序。
    await page.evaluate(() => (window as any).eval(`(async()=>{const projectId=curProject().id; const parent=await act('work.create',{projectId,title:'抽屉的前置条件',status:'backlog'});await act('work.create',{projectId,title:'抽屉等待依赖用例',status:'todo',assignee:'developer',dependsOn:[parent.id]});})()`));
    const card = page.locator('#view-issues .icard:visible').filter({hasText:'抽屉等待依赖用例'});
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
