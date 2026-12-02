# Agent Hub

AI 驱动的多智能体研发协作平台。人只负责**提出和确认需求**、**验收最终成果**，中间的理解、计划、编码、测试、评审、合并都由智能体完成。

- **以项目为工作空间**：一个项目绑定一个 GitHub 仓库（Token 认证），工作项与 Issue 双向同步
- **单会话交付**：一张工作项由一个执行会话负责理解、计划、编码和自查；Hub 编排检查、独立评审和交付，检查没过时带着结果退回修复。
- **目标**：提出目标、确认拆分计划并跟踪各批交付。待确认计划独立于聊天记录，重复确认返回同一批工作项。
- **管家**（首页）：多轮对话讨论需求、拆分任务、调整优先级、汇总进展
- **项目负责人**：每个项目一个，可设为 关闭 / 按需 / 持续迭代；负责分诊、流转、审核、合并策略，持续迭代模式下会主动提出改进项
- **运行与洞察 → 运行诊断**：查看执行、检查、交付流水线，切换调用记录或总线消息排查问题。新运行保存角色默认模型、路由步骤及原因，以及本地执行主机名；这些是运行时快照，不随角色配置更改。主机名指启动 CLI 或内置循环的 Hub 节点，不是模型推理服务器。日常进度在目标和工作项中查看。
- **测试板块**：[浏览器验收](#浏览器验收)（内置驱动，本分支预览）+ 单元测试 / 检查 / 健康检查；排队执行，不冲突的用例并行
- **Hotfix**：创建即进入执行，跳过需求门禁，测试通过后由 AI 验收并合并
- **自动化**：哨兵巡检（阶段超时、心跳、卡住自动重启 / 改派 / 上报）+ cron 定时任务
- **运行底座**：内置（Claude API 工具循环）、Claude Code CLI、Codex CLI、Gemini CLI、pi
- **治理**：每日 / 单工作项预算熔断，受保护路径不自动合并，密钥只存在服务端，通知渠道（站内、飞书、企业微信、Slack、Webhook）

## 快速开始

需要 Node.js 24+（直接运行 TypeScript，无需构建）。

```bash
npm install

# 演示模式：模型回复由脚本生成，其余全部是真实的服务端逻辑，不需要 API Key
npm run demo            # 打开 http://127.0.0.1:18790
npm run demo:lan        # 同上，但监听 0.0.0.0，便于从内网访问（未设置 HUB_TOKEN 时仅供演示）

# 正式运行
npm start               # 在「设置 → 模型服务」里填 Anthropic API Key，在「集成」里填 GitHub Token
```

### 服务器状态与内存保护

在「运行与洞察 → 服务器状态」查看节点 ID（默认主机名，可设置 `HUB_NODE_ID`）、整机 CPU 使用率和空闲率、内存、负载、任务数、系统盘和数据目录所在文件系统的可用容量，以及 Linux 下 Hub 进程的磁盘读写速率。两目录位于同一分区时容量相同，不能相加；进程 I/O 不含智能体子进程。页面每 5 秒刷新；即使关掉页面，服务端仍执行内存保护。默认使用率达到 90%，或可用内存低于 4096 MiB，就暂缓启动新智能体。小内存机器应按实际容量调整保留值。Linux 主机按 `MemAvailable` 计算，检测到更小的容器内存限额时按容器计算。规则保存后无需再重启。

内存恢复后排队任务会重试；不主动终止已有运行。这是启动保护，不是单进程内存硬限额，仍建议配合底座并发上限和系统资源隔离使用。

### Multica 工作项来源

1. 推荐 HTTP 直连：在「平台设置 → 集成与通知 → Multica」粘贴自部署项目链接（使用其 origin）或 API 地址，输入服务账号的 Personal Access Token 并测试保存。优先用 HTTPS；HTTP 会明文传输凭据。无需 CLI 或 daemon。
2. 备用 CLI 方式（仅未配置 HTTP 时）：安装官方 `multica` CLI，在 Hub 服务账号下用 `multica config set server_url https://你的API域名` 和 `multica config set app_url https://你的前端域名` 指定实例，再 `multica login`。Hub 在容器里时须在容器内配置，`localhost` 不指向另一个容器。
3. 在「设置 → 项目设置 → 工作项来源」选 Multica，点「读取工作区」，按空间、项目名称选择并保存（也可手动填写 UUID）。同一 Multica 项目只能绑定一个 Hub 项目；绑定 GitHub 仓库仍可用于 PR。
4. 点击「立即导入」或看板同步按钮；启用同步定时任务后也会定期同步。按远端 UUID 去重；Hub 默认只拉取，新单不复制 Multica 指派关系。`backlog/todo/in_progress/in_review/done` 同名映射，`cancelled` 对应 `canceled`；`blocked` 和自定义状态跳过，在同步记录里列出。
5. 只有显式勾选「允许写回已关联工作项的状态」，才会在同步时写回本地状态；若读取时发现远端状态也变了则优先采用远端。本地新建单不会自动推送，标题、描述和优先级仅在首次导入时复制。不支持的状态不会被写回覆盖。

## 配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `18790` | HTTP 端口 |
| `HOST` | `127.0.0.1` | 监听地址；部署到服务器时改为 `0.0.0.0` 并务必设置 `HUB_TOKEN` |
| `HUB_TOKEN` | 无 | 访问令牌。设置后所有 API 需 `Authorization: Bearer <token>`（网页右下角「令牌」处填写） |
| `HUB_DATA` | `./data` | 数据目录：SQLite 数据库、仓库工作区 |
| `HUB_DB` | `$HUB_DATA/agent-hub.db` | 数据库路径 |
| `HUB_SIMULATE` | 无 | 设为 `1` 进入演示模式（脚本化模型 + 模拟 GitHub） |
| `HUB_SEED` | `./agents.seed.json` | 首次启动时导入的智能体 |
| `HUB_MAX_CONCURRENCY` | `4` | 同时运行的智能体任务数 |
| `HUB_MAX_DEPTH` / `HUB_MAX_HOPS` | `4` / `3` | 委派深度、消息总线跳数上限 |

模型 API Key 与 GitHub Token 在网页「设置」中填写，保存在服务端数据库，接口只返回掩码。

## 部署到服务器

```bash
HOST=0.0.0.0 HUB_TOKEN=$(openssl rand -hex 24) HUB_DATA=/var/lib/agent-hub npm start
```

- 在前面放一层 HTTPS 反向代理（Caddy / Nginx），SSE 接口 `/events` 需关闭缓冲
- 智能体会在服务器上 clone 仓库、修改代码、执行命令：请用独立的低权限用户运行，GitHub Token 只授予目标仓库的权限
- 使用 CLI 底座时，需要在服务器上安装并登录对应 CLI（`claude`、`codex`、`gemini`、`pi`），「设置 → 运行底座」会自动检测

## 架构

```
public/index.html      单页前端（无构建），通过 /api/state 拉快照、/api/rpc 修改、/events SSE 刷新
src/index.ts           启动与组装
src/server.ts          HTTP 路由、鉴权、SSE、供 CLI 智能体回调的 /internal 接口
src/api.ts             状态快照与 RPC 白名单
src/runtime.ts         智能体运行时：工具循环、委派、消息总线、取消、心跳、费用
src/work.ts            项目 / 工作项 / 生命周期 / PR / 负责人 / 哨兵动作
src/qa.ts              测试板块：用例生成、队列与冲突调度、浏览器验收
src/preview.ts         工作项预览环境：在 worktree 里按端口起本分支前后端
src/browser.ts         浏览器驱动：内置（playwright-core + 本机 Chrome），可选 DevEye
src/automation.ts      哨兵与 cron 定时任务
src/assistant.ts       管家对话与「用 AI 创建智能体」
src/cli.ts, mcp-task.ts  CLI 底座：启动外部 CLI，并通过 MCP 桥把 Hub 工具暴露给它
src/github.ts, workspace.ts  GitHub REST 客户端；git worktree 工作区（每个工作项一个分支）
src/settings.ts        模型、密钥、预算、护栏、通知、技能、项目知识
src/mcp.ts             把 Hub 作为 MCP 服务提供给 Claude Code 等客户端
```

数据存在 SQLite（`node:sqlite`，WAL 模式）。

### 优先级

工作项优先级为 0 无 · 1 紧急 · 2 高 · 3 中 · 4 低。调度统一按 **紧急 → 高 → 中 → 低 → 无**：
运行槽位、测试队列、项目负责人分诊与失败重试、任务中心与测试板块的展示顺序都遵循这一规则。

### 生命周期是怎么驱动的

执行会话在代码就绪后调用 `report_phase(phase="do")`，不逐阶段汇报理解和计划。Hub 按项目策略提交代码、执行检查，把失败记录返回给执行会话。通过后再按策略评审、合并和验收。PR 已合并不一定代表页面验收已完成；工作项的交接记录显示当前在等谁。

### 浏览器验收

测试智能体通过受限的 `browser` 工具操作浏览器、逐条汇报用例结果：

```
navigate goto <url> [--wait-for <css>]     snapshot [--interactive-only]
click --uid eN    type --uid eN "文本" [--enter]    select --uid eN "选项"
wait --text "文字" | --selector <css> | --url-contains <s>
console [--level error]    network [--status 5xx]    screenshot [--full]    eval "<表达式>"
```

`snapshot` 给页面上可见的可交互元素编号（e1、e2…），点击、输入后直接返回新的快照。

- **浏览器驱动**：默认用 Hub 内置驱动（[playwright-core](https://playwright.dev)，Apache-2.0），驱动本机已安装的 Chrome / Chromium / Edge，不下载浏览器、不依赖其他工具。每次验收一个独立的浏览器会话（cookie、存储隔离），可并行。找不到 Chrome 时在「测试 → 环境」里填写路径（或设环境变量 `HUB_CHROME_PATH`）。也可以改用 DevEye（需单独安装）。
- **本分支预览**：项目的测试环境里配置「本地预览命令」（如 `scripts/preview.sh`）后，每次验收前 Hub 在该工作项的 worktree 里执行它，传入 `PREVIEW_PORT`、`PREVIEW_API_PORT`、`HUB_ISSUE_SLUG`，等前端地址可访问后交给测试智能体，验收结束关闭整个进程组。
- 没有浏览器、也没有测试地址时只运行非浏览器用例。

## 作为 MCP 服务使用

```bash
claude mcp add agent-hub -e HUB_URL=http://127.0.0.1:18790 -e HUB_TOKEN=<token> -- node /path/to/agent-hub/src/mcp.ts
```

提供 `hub_*` 工具：列出智能体、提交任务、查询结果等。

## 开发

```bash
npm test          # 运行时与工作项生命周期的集成测试（脚本化模型，不访问网络）
npm run typecheck
```

## 许可

MIT
