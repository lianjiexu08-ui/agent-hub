// ======================= 运行底座 =======================
/** 内置 = Hub 自己的 Claude API 循环；其余为在项目工作目录里以非交互模式运行的 CLI 智能体 */
const RUNTIME_DEFS = [
  { id: "builtin", name: "内置（Claude API）", short: "内置", desc: "Hub 自己的执行循环，工具由 Hub 提供，适合调研、写作、调度类任务", auth: "使用「模型服务」里的连接", verified: true },
  { id: "claude-code", name: "Claude Code", short: "Claude Code", desc: "成熟的编码智能体，读写代码、运行命令、提交 PR", auth: "使用服务器上 claude 的登录状态，或设置 ANTHROPIC_API_KEY", verified: true,
    template: 'claude -p "{prompt}" --output-format stream-json --verbose --model {model} --append-system-prompt "{system}" --mcp-config {mcp_config} --strict-mcp-config --permission-mode bypassPermissions',
    modelHint: "opus / sonnet / haiku，或完整模型 ID，如 claude-opus-5-5" },
  { id: "codex", name: "Codex CLI", short: "Codex", desc: "OpenAI 的编码智能体", auth: "使用服务器上 codex 的登录状态，或设置 OPENAI_API_KEY", verified: false,
    template: 'codex exec --json -m {model} "{prompt}"', modelHint: "填写 Codex 支持的模型名，留空用默认" },
  { id: "gemini", name: "Gemini CLI", short: "Gemini", desc: "Google 的命令行智能体", auth: "使用服务器上 gemini 的登录状态，或设置 GEMINI_API_KEY", verified: true,
    template: 'gemini -p "{prompt}" -o stream-json -m {model} --approval-mode yolo', modelHint: "填写 Gemini 支持的模型名，留空用默认" },
  { id: "pi", name: "pi", short: "pi", desc: "多模型编码助手，可切换不同提供商", auth: "使用 pi auth 登录对应提供商", verified: true,
    template: 'pi -p --mode json --model {model} --append-system-prompt "{system}" "{prompt}"', modelHint: "provider/id，如 anthropic/claude-opus-5-5" },
];
const rtDef = (id) => RUNTIME_DEFS.find((r) => r.id === (id ?? "builtin")) ?? RUNTIME_DEFS[0];
const rtState = { data: null, loading: false, error: null };
const rtModels = { cache: {}, loading: {} };
/** 各 CLI 底座可用模型的缓存（按需检测；服务端缓存 5 分钟） */
async function loadRuntimeModels(id, force = false) {
  if (rtModels.loading[id]) return rtModels.cache[id];
  if (!force && rtModels.cache[id]) return rtModels.cache[id];
  rtModels.loading[id] = true;
  try { rtModels.cache[id] = await api(`/runtimes/${id}/models?${force ? "refresh=1&" : ""}verify=1`); }
  catch (e) { rtModels.cache[id] = { models: [], source: `检测失败：${e.message}` }; }
  rtModels.loading[id] = false;
  return rtModels.cache[id];
}
/** 模型芯片：点一下就把该模型设为这个智能体使用的模型 */
/** 每个底座记住「展开更多」的状态：模型可能几十个，默认只铺一行，其余按需展开 */
const modelChipsOpen = {};
function modelChips(d, id, onPick) {
  const data = rtModels.cache[id];
  if (!data) {
    if (!rtModels.loading[id]) loadRuntimeModels(id).then(() => { if (st.draft?.runtime === id) renderStudio(); });
    return h("div", { class: "muted", style: "font-size:12px;margin-top:6px" }, "正在检测该底座可用的模型…");
  }
  const list = data.models ?? [];
  const verify = data.verify ?? {};
  // 验证失败的排在后面并标红：它们能列出来但实际调不通，混在一起会让人误选
  const bad = (m) => verify[m.id]?.ok === false;
  const sorted = [...list].sort((a, b) => Number(bad(a)) - Number(bad(b)));
  const open = !!modelChipsOpen[id];
  const shown = open ? sorted : sorted.slice(0, 14);
  const rest = sorted.length - shown.length;
  const chip = (m) => h("button", {
    class: "chip" + ((d.cliModel ?? "") === m.id ? " on" : "") + (bad(m) ? " bad" : ""),
    style: "padding:0 8px",
    title: [m.name, m.note, bad(m) ? `不可用：${verify[m.id].note}` : ""].filter(Boolean).join(" · "),
    onclick: () => { d.cliModel = m.id; onPick?.(m.id); touch(); renderStudio(); },
  }, m.name && m.name !== m.id ? m.name : m.id);
  return h("div", {},
    h("div", { class: "row", style: "gap:6px;margin-top:6px;flex-wrap:wrap" },
      h("span", { class: "muted", style: "font-size:12px" }, list.length ? `检测到 ${list.length} 个模型${list.filter(bad).length ? `（${list.filter(bad).length} 个不可用）` : ""}：` : "没有检测到模型"),
      ...shown.map(chip),
      rest > 0 ? h("a", { class: "link", style: "font-size:12px", onclick: () => { modelChipsOpen[id] = true; renderStudio(); } }, `展开其余 ${rest} 个`) : (open && sorted.length > 14 ? h("a", { class: "link", style: "font-size:12px", onclick: () => { modelChipsOpen[id] = false; renderStudio(); } }, "收起") : null),
      h("a", { class: "link", style: "font-size:12px;margin-left:4px", onclick: async (e) => { e.target.textContent = "检测中…"; await loadRuntimeModels(id, true); renderStudio(); } }, "重新检测")),
    h("div", { class: "help", style: "margin-top:4px" }, data.source ?? ""));
}

async function loadRuntimes(force = false) {
  if (rtState.loading) return;
  rtState.loading = true;
  try { rtState.data = await api(`/runtimes${force ? "?refresh=1" : ""}`); rtState.error = null; }
  catch (e) { rtState.error = e.message; }
  rtState.loading = false;
}
const rtInstalled = (id) => id === "builtin" ? true : rtState.data?.runtimes.find((r) => r.id === id)?.installed ?? null;
const rtCfg = (id) => { const S = settings.get(); S.runtimes ??= {}; return (S.runtimes[id] ??= { template: rtDef(id).template ?? "", max: 2 }); };

/** 设置页：运行底座 */
/** 等服务重启完成：以 /health 的启动时间变化为准（旧进程退出前 /health 也是 200），然后刷新页面 */
async function waitRestart(btn) {
  let boot = null;
  try { boot = (await (await fetch("/health", { cache: "no-store" })).json()).boot; } catch { /* 已经在重启 */ }
  const t0 = Date.now();
  // 空闲时重启可能要等很久（运行中的工作项结束），不设超时；立即重启 30 秒没起来就报错
  const limit = btn ? 30_000 : Infinity;
  const timer = setInterval(async () => {
    try {
      const h = await (await fetch("/health", { cache: "no-store" })).json();
      if (h.boot && h.boot !== boot) { clearInterval(timer); toast("服务已重启", "ok"); setTimeout(() => location.reload(), 400); return; }
    } catch { /* 还没起来 */ }
    if (Date.now() - t0 > limit) { clearInterval(timer); toast("重启超时，请检查服务器日志", "err"); if (btn) { btn.disabled = false; btn.textContent = "立即重启"; } }
  }, btn ? 800 : 3000);
}
function runtimesSection(customService) {
  const d = rtState.data;
  // 内置底座能否真正调用：模拟模式，或至少有一条验证过的连接
  const builtinReady = simulateMode() || (settings.get()?.providers ?? []).some((p) => (p.method === "key" || p.method === "profile") && p.verifiedAt);
  const card = (r) => {
    const info = d?.runtimes.find((x) => x.id === r.id);
    const cfg = r.id === "builtin" ? null : rtCfg(r.id);
    const loginTag = info?.installed && info.login ? (info.login.ok
      ? h("span", { class: "ok-text", style: "font-size:12.5px", title: "读的是该 CLI 自己的登录状态" }, `· ${info.login.method}`)
      : h("span", { class: "err-text", style: "font-size:12.5px", title: "在该机器上登录一次即可，Hub 不会保存密钥" }, `· ${info.login.method}`)) : null;
    const status = r.id === "builtin" ? (builtinReady
        ? h("span", { class: "ok-text", style: "font-size:12.5px" }, "✓ 始终可用")
        : h("span", { class: "err-text", style: "font-size:12.5px" }, "需先配置自定义模型服务"))
      : !d ? h("span", { class: "muted", style: "font-size:12.5px" }, rtState.loading ? "检测中…" : rtState.error ? `检测失败：${rtState.error}` : "未检测")
      : info?.installed ? h("span", { style: "font-size:12.5px" }, h("span", { class: "ok-text" }, `✓ 已安装 ${info.version ?? ""}`), loginTag)
        : h("span", { class: "err-text", style: "font-size:12.5px" }, "未安装");
    const tpl = cfg ? h("textarea", { class: "prompt-area", style: "min-height:54px", onchange: (e) => { cfg.template = e.target.value; settings.patch({}); toast("命令模板已保存", "ok"); } }, cfg.template) : null;
    const max = cfg ? (() => { const el = h("input", { type: "number", min: 1, max: 20, style: "width:70px", onchange: (e) => { cfg.max = Math.max(1, Number(e.target.value) || 1); settings.patch({}); } }); el.value = cfg.max; return el; })() : null;
    const used = studio.agents().filter((a) => (a.runtime ?? "builtin") === r.id).map((a) => a.name);
    const C = S.concurrency ?? {};
    const live = r.id === "builtin" ? C.model : C.cli?.[r.id];
    const liveTag = live && (live.running || live.waiting) ? h("span", { class: "tag", title: "当前运行中 / 排队中" }, `运行 ${live.running} · 排队 ${live.waiting}`) : null;
    const modelMax = r.id === "builtin" ? (() => { const el = h("input", { type: "number", min: 1, max: 64, style: "width:70px", "aria-label": "模型并发", onchange: (e) => { settings.get().concurrency = { ...(settings.get().concurrency ?? {}), model: Math.max(1, Number(e.target.value) || 1) }; settings.patch({}).then(() => toast("模型并发已更新，立即生效", "ok")); } }); el.value = settings.get().concurrency?.model ?? 8; return el; })() : null;
    const detected = r.id === "builtin" ? null : rtModels.cache[r.id]?.models?.length;
    return h("details", { class: "case", open: null },
      h("summary", {}, h("span", { class: "ai-mark", style: "width:22px;height:22px;font-size:11px" }, r.short[0]), h("span", { class: "ctitle" }, r.name), status,
        detected ? h("span", { class: "tag", title: "该底座检测到的可用模型数" }, `${detected} 个模型`) : null,
        used.length ? h("span", { class: "muted", style: "font-size:12px", title: used.join("、") }, `· ${used.length} 个智能体`) : null, liveTag),
      h("div", { class: "steps-list fields", style: "gap:8px" },
        h("div", { class: "muted", style: "font-size:12.5px" }, r.desc),
        info?.path ? field("路径", h("code", { class: "muted" }, info.path)) : null,
        r.id === "builtin" ? null : field("本地配置", info?.home?.exists
          ? h("div", { class: "row" }, h("code", { class: "muted", style: "font-size:12px" }, info.home.dir), info.home.model ? h("span", { class: "tag" }, `默认模型 ${info.home.model}`) : null)
          : h("span", { class: "muted", style: "font-size:12.5px" }, "未发现配置目录"),
          info?.home?.exists ? "直接用这台机器上已有的登录状态，Hub 不需要再存 Key；提示词与技能会按该 CLI 的方式注入" : "在这台机器上运行并登录该 CLI 后，这里会显示配置目录与默认模型"),
        field("认证", h("span", { style: "font-size:12.5px" }, r.auth)),
        tpl ? field("启动命令模板", tpl, `在项目仓库的独立工作目录中执行。占位符：{prompt} {system} {model} {mcp_config}（Hub 的调度工具通过 MCP 提供）${r.verified ? "" : "；该模板未在当前服务器上验证"}`) : null,
        max ? field("并发上限", h("div", { class: "row" }, max, h("span", { class: "muted", style: "font-size:12.5px" }, "同时运行的进程数（所有使用它的智能体共享，同一个智能体也可以同时跑多个任务）；超出的任务按优先级排队，调大后立即生效"))) : null,
        r.id !== "builtin" ? field("可用模型", (() => {
          const data = rtModels.cache[r.id];
          if (!data) {
            if (!rtModels.loading[r.id]) loadRuntimeModels(r.id).then(() => { if (viewActive("settings")) renderSettings(); });
            return h("span", { class: "muted", style: "font-size:12.5px" }, "正在检测…");
          }
          const list = data.models ?? [];
          const verify = data.verify ?? null;
          const bad = verify ? list.filter((m) => verify[m.id]?.ok === false).length : 0;
          return h("div", {},
            h("div", { class: "chips" }, list.length ? list.map((m) => {
              const v = verify?.[m.id];
              const badOne = v && v.ok === false;
              return h("span", { class: "chip" + (badOne ? " err-text" : ""), style: "padding:0 8px;cursor:default", title: v ? (v.ok ? "已验证可用" : `不可用：${v.note}`) : (m.note ?? "") },
                m.name && m.name !== m.id ? `${m.name}（${m.id}）` : m.id, badOne ? " ✕" : v ? " ✓" : null);
            }) : h("span", { class: "muted", style: "font-size:12.5px" }, "没有检测到可用模型")),
            verify && bad ? h("div", { class: "err-text", style: "font-size:12px;margin-top:4px" }, `${bad} 个模型经检测不可用（供应商返回的模型名不存在）；这些模型被智能体选中时会在启动后立刻失败，建议在下面改选可用的。`) : null,
            h("div", { class: "row", style: "margin-top:4px" },
              h("a", { class: "link", style: "font-size:12px", onclick: async (e) => { e.target.textContent = "检测中…"; await loadRuntimeModels(r.id, true); renderSettings(); } }, "重新检测"),
              h("span", { class: "muted", style: "font-size:12px" }, data.source ?? "")));
        })(), "在「智能体与工具」里给每个智能体选择具体使用哪个模型") : null,
        r.id === "builtin" && !builtinReady ? field("缺少凭据", h("div", {},
          h("div", { class: "row" },
            h("span", { class: "muted", style: "font-size:12.5px" }, "内置底座走 Anthropic Messages API，需要一条可用的连接"),
            h("button", { onclick: () => { sg.editing = settings.get().providers.find((p) => !p.verifiedAt)?.id ?? "new"; renderSettings(); } }, "去配置模型服务")),
          // 没有 API 连接、但本机有已登录的 CLI：一键把还在用内置底座的智能体切过去，不用逐个改
          (() => {
            const ready = (d?.runtimes ?? []).filter((x) => x.id !== "builtin" && x.installed && x.login?.ok);
            if (!ready.length || !used.length) return null;
            const target = ready.find((x) => x.id === "claude-code") ?? ready[0];
            return h("div", { class: "callout warn", style: "margin-top:8px" },
              h("div", { style: "flex:1" }, h("b", {}, `${used.length} 个智能体用的是内置底座，现在跑不起来：`), h("span", { class: "muted", style: "font-size:12.5px" }, used.join("、"))),
              h("button", { class: "primary", onclick: async (e) => {
                if (!confirm(`把这 ${used.length} 个智能体改用本机的 ${target.name}？`)) return;
                e.target.disabled = true;
                try { const n = await rpc("studio.switchRuntime", "builtin", target.id); await refreshState(); renderSettings(); toast(`已把 ${n} 个智能体改用 ${target.name}`, "ok"); }
                catch (err) { e.target.disabled = false; fail(err); }
              } }, `全部改用 ${target.name}`));
          })()),
          "也可以在「智能体与工具」里逐个修改") : null,
        modelMax ? field("模型并发", h("div", { class: "row" }, modelMax, h("span", { class: "muted", style: "font-size:12.5px" }, "同时在途的模型请求数，所有内置智能体共享；超出时按优先级排队，修改后立即生效")), "受 Anthropic 账号的速率限制约束，调太大会遇到 429") : null));
  };
  return section("模型接入", "模型有两个来源：本机已安装并登录的 CLI 底座，或自定义模型服务。有可用的底座就直接用它的模型，没有底座再接自定义服务。检测的是 Hub 所在的机器（部署后即服务器）。",
    h("div", { class: "callout" }, h("span", { class: "busy-dot on" }), h("b", {}, "执行节点"), h("span", {}, d ? `本节点 ${d.host}（${d.platform}）` : "本节点"),
      h("span", { style: "margin-left:auto" }), h("button", { disabled: "", title: "规划中：接入其他服务器作为执行节点" }, "+ 添加执行节点"),
      h("button", { onclick: async (e) => { e.target.disabled = true; e.target.textContent = "检测中…"; await loadRuntimes(true); renderSettings(); } }, "重新检测"),
      h("button", { onclick: async (e) => {
        e.target.disabled = true; e.target.textContent = "重新加载中…";
        try {
          const r = await rpc("system.reload");
          await refreshState(); renderSettings();
          toast(`已重新加载：${r?.runtimes?.length ?? 0} 个运行底座、${r?.agents ?? 0} 个智能体`, "ok");
        } catch (err) { fail(err); }
        finally { e.target.disabled = false; e.target.textContent = "重新加载配置"; }
      }, title: "重新读取配置、重新检测 CLI 与模型，不中断运行中的任务" }, "重新加载配置"),
      (() => {
        // 空闲时重启：等运行中的工作项结束再重启，不打断智能体；立即重启会中断它们（哨兵会重试）
        const pending = S.restartPending;
        if (pending) return h("span", { class: "row", style: "gap:6px" },
          h("span", { class: "warn" }, `⏳ 将在空闲时重启：还在等 ${pending.waiting} 个运行中的任务（含测试和子任务）`),
          h("button", { onclick: async () => { const n = await rpc("system.cancelRestart"); await refreshState(); renderSettings(); toast(n ? `已取消，放行了 ${n} 个挂起的工作项` : "已取消重启", "ok"); } }, "取消"));
        const running = (S.issues ?? []).filter((i) => i.activeRuns).length;
        return h("span", { class: "row", style: "gap:6px" },
          h("button", { title: "暂停开始新的工作项，等运行中的都结束后再重启；被挂起的工作项重启后自动开始", onclick: async () => {
            const msg = await rpc("system.restart", "idle");
            toast(msg, "review");
            await refreshState(); renderSettings();
            waitRestart(null);
          } }, "空闲时重启"),
          h("button", { class: "danger", onclick: async (e) => {
            if (!confirm(running ? `有 ${running} 个工作项正在运行，立即重启会中断它们（之后由哨兵重试）。确定立即重启？` : "立即重启服务？（约 1～3 秒）")) return;
            e.target.disabled = true; e.target.textContent = "重启中…";
            waitRestart(e.target);
            try { await rpc("system.restart", "now"); } catch { /* 重启时连接会断，属正常 */ }
          }, title: "结束当前进程并拉起新进程；运行中的任务会被中断" }, "立即重启"));
      })()),
    (() => {
      const ready = RUNTIME_DEFS.filter((r) => {
        if (r.id === "builtin") return builtinReady;
        const x = rtState.data?.runtimes.find((y) => y.id === r.id);
        return !!x?.installed && !!x?.login?.ok;
      }).map((r) => r.name);
      return h("div", { style: "display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin:2px 0 10px" },
        h("span", { class: ready.length ? "ok-text" : "err-text", style: "font-size:12.5px" },
          ready.length ? `当前可用的模型来源：${ready.join("、")}` : "当前没有可用的模型来源：先在本机登录一个底座，或在下面配置自定义模型服务"));
    })(),
    // 同时进行中的工作项上限：每张单都会拉起开发服务与测试，开太多会把机器拖垮；超出的排队，有单结束就自动开始
    h("div", { style: "display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:2px 0 14px" },
      h("b", { style: "font-size:13px" }, "同时进行中的工作项"),
      (() => { const el = h("input", { type: "number", min: 1, max: 50, style: "width:70px", "aria-label": "同时进行中的工作项", onchange: (e) => {
        const n = Math.max(1, Math.min(50, Number(e.target.value) || 1));
        settings.get().concurrency = { ...(settings.get().concurrency ?? {}), issues: n };
        settings.patch({}).then(() => toast(`同时进行中的工作项上限改为 ${n}`, "ok")).catch(fail);
      } }); el.value = settings.get().concurrency?.issues ?? 10; return el; })(),
      h("span", { class: "muted", style: "font-size:12.5px" }, "数的是有智能体运行在跑的工作项；超出的排队，有单结束就自动开始")),
    h("div", { style: "display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin:2px 0 6px" },
      h("b", { style: "font-size:13px" }, "运行底座"),
      h("span", { class: "muted", style: "font-size:12.5px" }, "已安装的直接可用；智能体选用哪个底座，就用哪个底座的模型")),
    h("div", {}, RUNTIME_DEFS.map(card)),
    fallbackBlock(),
    smallTicketsBlock(),
    escalationBlock(),
    h("div", { style: "display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin:16px 0 6px" },
      h("b", { style: "font-size:13px" }, "自定义模型服务"),
      h("span", { class: "muted", style: "font-size:12.5px" }, "没有可用底座、或想用别的服务商时在这里配置；内置运行底座的智能体使用这里的模型")),
    customService);
}

/** 拆单建的小单改用便宜模型 */
function smallTicketsBlock() {
  const S = settings.get();
  S.smallTickets ??= { on: false, runtime: "pi", model: "cloudrouter-deepseek/deepseek-v4-pro", maxLines: 300 };
  const T = S.smallTickets;
  const target = h("input", { style: "max-width:320px;font-family:var(--mono, monospace);font-size:12.5px", placeholder: "底座 模型，如 pi cloudrouter-deepseek/deepseek-v4-pro" });
  target.value = `${T.runtime} ${T.model ?? ""}`.trim();
  target.onchange = () => {
    const [runtime, ...m] = target.value.trim().split(/\s+/);
    if (!runtime || !S.runtimes?.[runtime]) return toast(`没有这个运行底座：${runtime || "（空）"}`, "err");
    T.runtime = runtime; T.model = m.join(" ");
    settings.patch(); toast("小单模型已保存", "ok");
  };
  const n = h("input", { type: "number", min: 50, max: 400, step: 50, style: "width:80px", onchange: (e) => { T.maxLines = Math.max(50, Number(e.target.value) || 300); settings.patch(); } });
  n.value = T.maxLines ?? 300;
  return h("div", { style: "margin:16px 0 6px" },
    h("div", { style: "display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:6px" },
      h("b", { style: "font-size:13px" }, "拆单建的小单用便宜模型"),
      h("span", { class: "muted", style: "font-size:12.5px" }, "范围和检查方式拆单时已由强模型定好；每条标准都是命令或测试检查、不是前端、预计行数不超过上限的单，开发改用下面的模型。返工够次数后升级回强模型")),
    h("div", { class: "checks" }, checkboxP(T.on, (on) => { T.on = on; settings.patch(); }, "开启小单分流", "关闭后所有单都用开发智能体自己的模型")),
    field("小单用", target, ""),
    field("预计行数上限", h("div", { class: "row" }, n, h("span", { class: "muted", style: "font-size:12.5px" }, "行（不含测试和生成文件）")), "拆单时 planner 写的预计改动行数"));
}

/** 按质量信号升级到强模型 */
function escalationBlock() {
  const S = settings.get();
  S.escalation ??= { on: true, runtime: "claude-code", model: "", reworks: 2 };
  const E = S.escalation;
  const target = h("input", { style: "max-width:320px;font-family:var(--mono, monospace);font-size:12.5px", placeholder: "底座 模型，如 claude-code opus（模型留空 = 该 CLI 默认）" });
  target.value = `${E.runtime} ${E.model ?? ""}`.trim();
  target.onchange = () => {
    const [runtime, ...m] = target.value.trim().split(/\s+/);
    if (!runtime || !S.runtimes?.[runtime]) return toast(`没有这个运行底座：${runtime || "（空）"}`, "err");
    E.runtime = runtime; E.model = m.join(" ");
    settings.patch(); toast("升级模型已保存", "ok");
  };
  const n = h("input", { type: "number", min: 1, max: 10, style: "width:70px", onchange: (e) => { E.reworks = Math.max(1, Number(e.target.value) || 2); settings.patch(); } });
  n.value = E.reworks ?? 2;
  return h("div", { style: "margin:16px 0 6px" },
    h("div", { style: "display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:6px" },
      h("b", { style: "font-size:13px" }, "难啃的单升级到强模型"),
      h("span", { class: "muted", style: "font-size:12.5px" }, "平时用智能体自己配置的模型；工作项出现质量信号后，这张单之后的运行改用下面的模型，角色、提示词和技能不变，并在工作项里留言")),
    h("div", { class: "checks" }, checkboxP(E.on, (on) => { E.on = on; settings.patch(); }, "开启升级", "关闭后一直用智能体自己的模型，返工次数用完交给人")),
    field("升级到", target, "本来就在用这个底座和模型的智能体不受影响"),
    field("返工几次后升级", h("div", { class: "row" }, n, h("span", { class: "muted", style: "font-size:12.5px" }, "次（检查未通过、CI 修复、独立评审退回合计）")), "另外，连续 2 次运行没有跑完也会升级"));
}

/** 兜底换模型 + 按厂商限并发（CLI 底座） */
function fallbackBlock() {
  const S = settings.get();
  S.fallback ??= { on: true, chain: [] };
  const F = S.fallback;
  const toLines = () => F.chain.map((c) => `${c.runtime} ${c.model}`.trim()).join("\n");
  const chain = h("textarea", { rows: 4, style: "max-width:420px;font-family:var(--mono, monospace);font-size:12.5px", placeholder: "每行：底座 模型（模型留空 = 该 CLI 默认）\npi kimi-coding/k3.1-pro\nclaude-code sonnet" });
  chain.value = toLines();
  chain.onchange = () => {
    F.chain = chain.value.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const [runtime, ...m] = l.split(/\s+/); return { runtime, model: m.join(" ") }; });
    settings.patch(); toast("兜底顺序已保存", "ok");
  };
  const caps = Object.entries(S.runtimes ?? {}).flatMap(([rt, c]) => Object.entries(c.providers ?? {}).map(([p, n]) => `${rt} ${p} ${n}`));
  const capEl = h("textarea", { rows: 2, style: "max-width:420px;font-family:var(--mono, monospace);font-size:12.5px", placeholder: "每行：底座 厂商 并发数，如\npi kimi-coding 2" });
  capEl.value = caps.join("\n");
  capEl.onchange = () => {
    for (const c of Object.values(S.runtimes ?? {})) delete c.providers;
    for (const l of capEl.value.split("\n").map((x) => x.trim()).filter(Boolean)) {
      const [rt, p, n] = l.split(/\s+/);
      if (!rt || !p || !(Number(n) > 0)) return toast(`格式不对：${l}`, "err");
      const c = rtCfg(rt); (c.providers ??= {})[p] = Number(n);
    }
    settings.patch(); toast("厂商并发上限已保存", "ok");
  };
  const downRaw = S_STATE_DOWN() ?? [];
  return h("div", { style: "margin:16px 0 6px" },
    h("div", { style: "display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:6px" },
      h("b", { style: "font-size:13px" }, "兜底换模型"),
      h("span", { class: "muted", style: "font-size:12.5px" }, "智能体的模型用不了（额度用完、并发超限、鉴权失败、厂商故障）时，按下面的顺序换成下一个能用的继续这一步，并在工作项里留言")),
    h("div", { class: "checks" }, checkboxP(F.on, (on) => { F.on = on; settings.patch(); }, "开启兜底", "关闭后模型用不了就直接失败，等额度恢复后再续跑")),
    field("兜底顺序", chain, "从上到下依次尝试，跳过智能体自己正在用的那个和本机没有的模型。用不了的模型会被记下，所有智能体兜底时都会避开：额度用完按恢复时间；网络 / 服务端故障先避开 3 分钟，一小时内反复出现则避开 1 小时；未配置、未登录、模型不存在、Key 无效避开 24 小时"),
    field("排队溢出", h("div", { class: "row" }, (() => { const el = h("input", { type: "number", min: 0, max: 50, style: "width:70px", onchange: (e) => { F.overflow = Math.max(0, Number(e.target.value) || 0); settings.patch(); } }); el.value = F.overflow ?? 2; return el; })(), h("span", { class: "muted", style: "font-size:12.5px" }, "个任务在排队时，新任务改用有空位的兜底模型（0 = 不溢出，一直排队等自己的模型）")), "并发很小的订阅（如 Kimi）排起长队时，别让任务干等"),
    field("按厂商限并发", capEl, "同一底座下不同厂商的并发上限可以单独设（模型名「/」前的部分）。例如 Kimi 订阅只允许少量并发请求"),
    downRaw.length ? field("正在避开的模型", h("table", { class: "map-table" },
      h("tr", {}, h("th", {}, "底座 · 模型"), h("th", {}, "原因"), h("th", {}, "避开到"), h("th", {}, "")),
      downRaw.map((d) => { const [rt, m] = d.key.split("|"); return h("tr", { title: d.reason ?? "" },
        h("td", {}, `${rt}${m ? ` · ${m}` : "（默认模型）"}`),
        h("td", {}, d.kind ?? "不可用", d.strikes > 1 ? h("span", { class: "muted" }, `（一小时内第 ${d.strikes} 次）`) : null),
        h("td", {}, new Date(d.until).toLocaleString()),
        h("td", {}, h("button", { onclick: () => rpc("runtime.restoreModel", d.key).then(async () => { await refreshState(); renderSettings(); toast(`已恢复 ${rt}${m ? ` · ${m}` : ""}，兜底时会再次尝试`, "ok"); }).catch(fail) }, "恢复"))); })),
      "其他智能体兜底时不会选这些模型；配好供应商或确认恢复后点「恢复」") : null);
}
const S_STATE_DOWN = () => S.modelsDown;

/** 智能体编辑：运行底座选择 + 对应的模型设置 */
function runtimePicker(d) {
  const wrap = h("div", { class: "models" }, RUNTIME_DEFS.map((r) => {
    const ok = rtInstalled(r.id);
    return h("div", { class: "model-opt" + ((d.runtime ?? "builtin") === r.id ? " sel" : "") + (ok === false ? " warn" : ""), onclick: () => { d.runtime = r.id; touch(); renderStudio(); } },
      h("div", { class: "n" }, r.name, r.id !== "builtin" ? h("span", { class: "model-chip" }, "CLI") : null),
      h("div", { class: "d" }, r.desc),
      h("div", { class: "p" }, ok === null ? "检测中…" : ok ? (r.id === "builtin" ? "始终可用" : `已安装 ${rtState.data?.runtimes.find((x) => x.id === r.id)?.version ?? ""}`) : "服务器上未安装"));
  }));
  return wrap;
}
function cliModelField(d) {
  const r = rtDef(d.runtime);
  const el = h("input", { placeholder: r.modelHint, oninput: (e) => { d.cliModel = e.target.value; touch(); } });
  el.value = d.cliModel ?? "";
  const prob = (S.modelProblems ?? []).find((x) => x.agent === d.name && x.model === d.cliModel);
  return field("模型", h("div", {}, el,
      prob ? h("div", { class: "callout warn", style: "margin-top:6px" }, h("div", {}, h("b", {}, `本机的 ${rtDef(d.runtime).short} 没有 ${d.cliModel} 这个模型。`),
        h("div", { class: "muted", style: "font-size:12.5px;margin-top:2px" }, "运行时会直接跳到兜底模型；从下面检测到的模型里点一个即可修正。"))) : null,
      modelChips(d, d.runtime, (id) => { el.value = id; })),
    `由 ${r.name} 调用，${r.auth}。留空用该 CLI 的默认模型；也可以直接填模型名。`);
}
