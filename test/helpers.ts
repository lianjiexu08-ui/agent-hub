/**
 * 测试共用的小工具。
 *
 * tmpWs()：每次给一个新的临时目录当工作区根目录。node --test 会并行跑多个测试文件，
 * 以前大家共用 /tmp/agent-hub-test-ws，一个文件建的 worktree 会被另一个文件看到或清掉。
 *
 * setupWork()：搭一套完整的服务端（Store + Settings + Runtime + Work……）。
 * 以前三十多个测试文件各抄了一份这段代码，加一个构造参数要改三十多处。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { Store } from "../src/db.ts";
import { Runtime, type LLM } from "../src/runtime.ts";
import { Settings } from "../src/settings.ts";
import { Notifier } from "../src/notify.ts";
import { GitHub } from "../src/github.ts";
import { Linear } from "../src/linear.ts";
import { Workspace } from "../src/workspace.ts";
import { Work } from "../src/work.ts";
import { QA } from "../src/qa.ts";
import { simulatedLLM } from "../src/simulate.ts";
import { AgentSchema, type Agent } from "../src/types.ts";

const made: string[] = [];
process.on("exit", () => { for (const d of made) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 清不掉就算了 */ } } });

export function tmpWs(prefix = "hub-test-ws-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}

/** REST 假服务不会接管 git：绑定仓库后 ONBOARD 仍会后台 clone。
 * 默认测试工作区禁止回落到 GitHub；要测 git 的用例可显式指定本地 remoteUrl。 */
export class OfflineWorkspace extends Workspace {
  override remoteUrl = (_p: Parameters<NonNullable<Workspace["remoteUrl"]>>[0]): string => {
    throw new Error("测试没有配置本地 Git 远端");
  };
}

/** 智能体：只给名字（description 跟名字一样），或给一份完整配置 */
export type AgentSpec = string | (Partial<Agent> & { name: string });

export interface SetupOpts {
  /** 要建的智能体；默认一个都不建 */
  agents?: AgentSpec[];
  /** 自定义模型。不给就用脚本化模型（simulatedLLM） */
  llm?: LLM;
  /** 脚本化模型的参数（llm 另给时忽略） */
  delayMs?: [number, number];
  reviewFailRate?: number;
  /** Runtime 的并发与派发深度，缺省 8 / 3 / 3 */
  maxConcurrency?: number;
  maxDepth?: number;
  maxHops?: number;
  /** GitHub：给现成的，或给令牌和地址现建 */
  github?: GitHub;
  githubToken?: string | null;
  githubBase?: string;
  /** Linear：同上 */
  linear?: Linear;
  linearToken?: string | null;
  linearEndpoint?: string;
  /** 工作区：给现成的，或给根目录；都不给就开一个临时目录 */
  workspace?: Workspace;
  wsRoot?: string;
  /** 演示模式（脚本化模型跑完整生命周期）；缺省 false */
  simulate?: boolean;
  /** 工作项编号前缀，缺省 HUB */
  issuePrefix?: string;
  /** 建一个验收队列接到 work 上；测试结束自动 stop */
  qa?: boolean | { stepMs?: number; forceFail?: boolean | null };
}

export interface SetupResult {
  store: Store;
  settings: Settings;
  runtime: Runtime;
  notify: Notifier;
  github: GitHub;
  linear: Linear;
  workspace: Workspace;
  work: Work;
  /** 只有传了 qa 才有 */
  qa: QA | null;
}

/** 搭一套服务端。只传需要跟默认值不一样的那几项 */
export function setupWork(opts: SetupOpts = {}): SetupResult {
  const store = new Store(":memory:", opts.issuePrefix);
  for (const a of opts.agents ?? []) {
    const spec = typeof a === "string" ? { name: a, description: a } : { description: a.name, ...a };
    store.upsertAgent(AgentSchema.parse(spec));
  }
  const settings = new Settings(store);
  const llm = opts.llm ?? simulatedLLM({ delayMs: opts.delayMs ?? [5, 15], reviewFailRate: opts.reviewFailRate ?? 0 });
  const runtime = new Runtime(store, llm, {
    maxConcurrency: opts.maxConcurrency ?? 8,
    maxDepth: opts.maxDepth ?? 3,
    maxHops: opts.maxHops ?? 3,
  });
  const notify = new Notifier(store, () => settings.get().notify);
  const github = opts.github ?? new GitHub(() => opts.githubToken ?? null, opts.githubBase);
  const linear = opts.linear ?? new Linear(() => opts.linearToken ?? null, opts.linearEndpoint);
  const workspace = opts.workspace ?? new OfflineWorkspace(opts.wsRoot ?? tmpWs(), () => null);
  const work = new Work(store, runtime, { notify, settings, github, linear, workspace, simulate: opts.simulate ?? false });
  // 普通流程测试不能随开发机的可用内存波动而随机被开工闸门拦截；内存专项测试会显式替换它。
  work.memAvailable = () => null;
  let qa: QA | null = null;
  if (opts.qa) {
    const o = typeof opts.qa === "object" ? opts.qa : {};
    qa = new QA(store, runtime, settings, (id) => work.proj(id), true, { stepMs: o.stepMs ?? 2 });
    qa.forceFail = o.forceFail ?? false;
    work.qa = qa;
    // after 属于当前测试作用域，每个队列都要注册自己的清理。
    after(qa.stop.bind(qa));
  }
  return { store, settings, runtime, notify, github, linear, workspace, work, qa };
}
