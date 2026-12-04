import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";
import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import {
  AgentSchema,
  McpServerSchema,
  ToolSchema,
  type Agent,
  type BusMessage,
  type Issue,
  type IssueComment,
  type IssueStatus,
  type McpServer,
  type Task,
  type Tool,
} from "./types.ts";

const now = () => new Date().toISOString();

export class Store {
  db: DatabaseSync;
  /**
   * 预编译语句缓存。状态接口一次要跑上千条查询，每次都 prepare 一遍要白烧几个百分点的 CPU。
   * 语句本身无状态（绑定参数每次都给），sqlite 在表结构变化时会自动重编译，缓存安全。
   */
  private stmts = new Map<string, StatementSync>();
  private prep(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) { s = this.db.prepare(sql); this.stmts.set(sql, s); }
    return s;
  }
  /** 工作项编号前缀，如 HUB-12 */
  readonly issuePrefix: string;

  constructor(path: string, issuePrefix = "HUB") {
    this.issuePrefix = issuePrefix;
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      -- WAL 下每次写入都 fsync 太贵（几十个运行同时回写时肉眼可见地慢），NORMAL 只在崩溃时可能丢最后几次事务，不会损坏库
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS agents (
        name TEXT PRIMARY KEY,
        config TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        input TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT,
        error TEXT,
        parent_id TEXT,
        root_id TEXT NOT NULL,
        depth INTEGER NOT NULL,
        hops INTEGER NOT NULL,
        source TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        turns INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        messages TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_root ON tasks(root_id);
      CREATE TABLE IF NOT EXISTS bus (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic TEXT NOT NULL,
        sender TEXT NOT NULL,
        content TEXT NOT NULL,
        task_id TEXT,
        hops INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bus_topic ON bus(topic, id);
      CREATE TABLE IF NOT EXISTS tools (name TEXT PRIMARY KEY, config TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mcp_servers (name TEXT PRIMARY KEY, config TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS issues (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        assignee TEXT,
        labels TEXT NOT NULL DEFAULT '[]',
        parent_id INTEGER REFERENCES issues(id) ON DELETE SET NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_issues_status ON issues(status);
      CREATE INDEX IF NOT EXISTS idx_issues_parent ON issues(parent_id);
      CREATE TABLE IF NOT EXISTS issue_comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
        author TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        run_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_comments_issue ON issue_comments(issue_id, id);
    `);
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(`CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (col, id))`);
    // 高风险异步事件的持久化回执：同一 Hub 数据库内，同一事件只能被消费一次（包括重启后）。
    this.db.exec(`CREATE TABLE IF NOT EXISTS event_receipts (
      kind TEXT NOT NULL, id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (kind, id)
    )`);
    const tcols = this.db.prepare(`PRAGMA table_info(tasks)`).all() as { name: string }[];
    if (!tcols.some((c) => c.name === "cost")) this.db.exec(`ALTER TABLE tasks ADD COLUMN cost REAL NOT NULL DEFAULT 0`);
    // 旧库迁移：tasks 增加 issue_id
    const cols = this.db.prepare(`PRAGMA table_info(tasks)`).all() as { name: string }[];
    if (!cols.some((c) => c.name === "issue_id")) this.db.exec(`ALTER TABLE tasks ADD COLUMN issue_id INTEGER`);
    if (!cols.some((c) => c.name === "priority")) this.db.exec(`ALTER TABLE tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0`);
    // 每次运行实际用的底座和模型（兜底、升级后可能与智能体配置不同）
    if (!cols.some((c) => c.name === "board_scope")) this.db.exec(`ALTER TABLE tasks ADD COLUMN board_scope TEXT`);
    if (!cols.some((c) => c.name === "collaboration")) this.db.exec(`ALTER TABLE tasks ADD COLUMN collaboration TEXT`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_board_active_tasks ON tasks(created_at,id) WHERE status IN ('running','pending')`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_active_collaborations ON tasks(status) WHERE collaboration IS NOT NULL AND status IN ('running','pending')`);
    if (!cols.some((c) => c.name === "route")) this.db.exec(`ALTER TABLE tasks ADD COLUMN route TEXT`);
    if (!cols.some((c) => c.name === "runtime")) this.db.exec(`ALTER TABLE tasks ADD COLUMN runtime TEXT`);
    if (!cols.some((c) => c.name === "model")) {
      this.db.exec(`ALTER TABLE tasks ADD COLUMN model TEXT`);
      // 老数据：从上下文回执里补（回执一直记着每次运行的底座和模型）
      this.db.exec(`UPDATE tasks SET runtime = (SELECT json_extract(d.data, '$.runtime') FROM docs d WHERE d.col = 'receipts' AND d.id = tasks.id),
        model = (SELECT replace(json_extract(d.data, '$.model'), '（CLI 默认）', '') FROM docs d WHERE d.col = 'receipts' AND d.id = tasks.id) WHERE runtime IS NULL`);
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_issue ON tasks(issue_id)`);
    // 交接记录：每张工作项「现在在等谁」，一条未结束的是当前记录，其余是历史（见 docs/handoff-design.md）
    this.db.exec(`CREATE TABLE IF NOT EXISTS handoffs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, issue_id INTEGER NOT NULL, seq INTEGER NOT NULL,
        to_kind TEXT NOT NULL, owner TEXT NOT NULL, code TEXT NOT NULL, reason TEXT NOT NULL,
        at TEXT NOT NULL, due TEXT, rescue TEXT, handled INTEGER NOT NULL DEFAULT 0, ended_at TEXT, outcome TEXT);
      CREATE INDEX IF NOT EXISTS idx_handoffs_issue ON handoffs(issue_id, seq);
      CREATE INDEX IF NOT EXISTS idx_handoffs_open ON handoffs(ended_at);`);
  }

  /** 认领一次事件；已有人消费过时返回 false。插入本身由 SQLite 主键保证原子性。 */
  claimEvent(kind: string, id: string): boolean {
    return this.prep("INSERT OR IGNORE INTO event_receipts(kind, id, created_at) VALUES (?, ?, ?)")
      .run(kind, id, now()).changes > 0;
  }

  // ---------- agents ----------
  upsertAgent(agent: Agent): Agent {
    const parsed = AgentSchema.parse(agent);
    this.db
      .prepare(
        `INSERT INTO agents(name, config, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at`,
      )
      .run(parsed.name, JSON.stringify(parsed), now());
    return parsed;
  }

  getAgent(name: string): Agent | undefined {
    const row = this.db.prepare(`SELECT config FROM agents WHERE name = ?`).get(name) as
      | { config: string }
      | undefined;
    return row ? AgentSchema.parse(JSON.parse(row.config)) : undefined;
  }

  listAgents(): Agent[] {
    const rows = this.db.prepare(`SELECT config FROM agents ORDER BY name`).all() as { config: string }[];
    return rows.map((r) => AgentSchema.parse(JSON.parse(r.config)));
  }

  deleteAgent(name: string): boolean {
    return this.db.prepare(`DELETE FROM agents WHERE name = ?`).run(name).changes > 0;
  }

  // ---------- tools / mcp servers（同构的「名称 -> 配置」表） ----------
  private upsertConfig(table: string, name: string, config: unknown) {
    this.db
      .prepare(
        `INSERT INTO ${table}(name, config, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at`,
      )
      .run(name, JSON.stringify(config), now());
  }
  private getConfig(table: string, name: string): unknown {
    const row = this.db.prepare(`SELECT config FROM ${table} WHERE name = ?`).get(name) as { config: string } | undefined;
    return row ? JSON.parse(row.config) : undefined;
  }
  private listConfigs(table: string): unknown[] {
    return (this.db.prepare(`SELECT config FROM ${table} ORDER BY name`).all() as { config: string }[]).map((r) =>
      JSON.parse(r.config),
    );
  }
  private deleteConfig(table: string, name: string): boolean {
    return this.db.prepare(`DELETE FROM ${table} WHERE name = ?`).run(name).changes > 0;
  }

  upsertTool(tool: Tool): Tool {
    const parsed = ToolSchema.parse(tool);
    this.upsertConfig("tools", parsed.name, parsed);
    return parsed;
  }
  getTool(name: string): Tool | undefined {
    const c = this.getConfig("tools", name);
    return c ? ToolSchema.parse(c) : undefined;
  }
  listTools(): Tool[] {
    return this.listConfigs("tools").map((c) => ToolSchema.parse(c));
  }
  deleteTool(name: string) {
    return this.deleteConfig("tools", name);
  }

  upsertMcpServer(server: McpServer): McpServer {
    const parsed = McpServerSchema.parse(server);
    this.upsertConfig("mcp_servers", parsed.name, parsed);
    return parsed;
  }
  getMcpServer(name: string): McpServer | undefined {
    const c = this.getConfig("mcp_servers", name);
    return c ? McpServerSchema.parse(c) : undefined;
  }
  listMcpServers(): McpServer[] {
    return this.listConfigs("mcp_servers").map((c) => McpServerSchema.parse(c));
  }
  deleteMcpServer(name: string) {
    return this.deleteConfig("mcp_servers", name);
  }

  // ---------- 交接记录 ----------
  handoffOpen(issueId: number): HandoffRow | undefined {
    const r = this.db.prepare(`SELECT * FROM handoffs WHERE issue_id = ? AND ended_at IS NULL ORDER BY seq DESC LIMIT 1`).get(issueId) as any;
    return r ? rowToHandoff(r) : undefined;
  }
  /** 结束当前记录（如果有）并写入新的一条，返回新记录 */
  handoffPush(issueId: number, h: { to: string; owner: string; code: string; reason: string; due: string | null; rescue: string | null }, outcome = "moved"): HandoffRow {
    const ts = now();
    const last = this.db.prepare(`SELECT MAX(seq) AS s FROM handoffs WHERE issue_id = ?`).get(issueId) as { s: number | null };
    this.db.prepare(`UPDATE handoffs SET ended_at = ?, outcome = COALESCE(outcome, ?) WHERE issue_id = ? AND ended_at IS NULL`).run(ts, outcome, issueId);
    this.db.prepare(`INSERT INTO handoffs(issue_id, seq, to_kind, owner, code, reason, at, due, rescue) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(issueId, (last.s ?? 0) + 1, h.to, h.owner, h.code, h.reason, ts, h.due, h.rescue);
    return this.handoffOpen(issueId)!;
  }
  handoffClose(issueId: number, outcome: string) {
    this.db.prepare(`UPDATE handoffs SET ended_at = ?, outcome = ? WHERE issue_id = ? AND ended_at IS NULL`).run(now(), outcome, issueId);
  }
  handoffPatch(id: number, p: { handled?: number; outcome?: string; reason?: string; due?: string }) {
    if (p.due !== undefined) this.db.prepare(`UPDATE handoffs SET due = ? WHERE id = ? AND ended_at IS NULL`).run(p.due, id);
    if (p.handled !== undefined) this.db.prepare(`UPDATE handoffs SET handled = ? WHERE id = ?`).run(p.handled, id);
    if (p.outcome !== undefined) this.db.prepare(`UPDATE handoffs SET outcome = ? WHERE id = ?`).run(p.outcome, id);
    if (p.reason !== undefined) this.db.prepare(`UPDATE handoffs SET reason = ? WHERE id = ?`).run(p.reason, id);
  }
  handoffList(issueId: number, limit = 200): HandoffRow[] {
    return (this.db.prepare(`SELECT * FROM handoffs WHERE issue_id = ? ORDER BY seq DESC LIMIT ?`).all(issueId, limit) as any[]).map(rowToHandoff).reverse();
  }
  /** 所有未结束的记录（每张工作项至多一条） */
  handoffsOpen(): HandoffRow[] {
    return (this.db.prepare(`SELECT * FROM handoffs WHERE ended_at IS NULL`).all() as any[]).map(rowToHandoff);
  }
  /** since 之后各张工作项、各类等待累计的分钟数（未结束的算到现在） */
  handoffMinutes(since: string): { issueId: number; to: string; code: string; minutes: number; n: number }[] {
    return this.db.prepare(`SELECT issue_id AS issueId, to_kind AS "to", code, COUNT(*) AS n,
        SUM((julianday(COALESCE(ended_at, ?)) - julianday(at)) * 1440.0) AS minutes
      FROM handoffs WHERE at >= ? GROUP BY issue_id, to_kind, code`).all(now(), since) as any[];
  }

  // ---------- tasks ----------
  insertTask(t: Omit<Task, "createdAt" | "updatedAt" | "turns" | "inputTokens" | "outputTokens" | "cost" | "runtime" | "model">): Task {
    this.taskVersion++;
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO tasks(id, agent, input, status, result, error, parent_id, root_id, depth, hops, source, issue_id, priority, created_at, updated_at, collaboration, board_scope)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(t.id, t.agent, t.input, t.status, t.result, t.error, t.parentId, t.rootId, t.depth, t.hops, t.source, t.issueId, t.priority, ts, ts, t.collaboration ? JSON.stringify(t.collaboration) : null, t.boardScope ? JSON.stringify(t.boardScope) : null);
    return this.getTask(t.id)!;
  }

  updateTask(
    id: string,
    patch: Partial<Pick<Task, "status" | "result" | "error" | "turns" | "inputTokens" | "outputTokens" | "cost" | "runtime" | "model" | "route">>,
  ): Task {
    this.taskVersion++;
    const cols: Record<string, string> = {
      status: "status",
      result: "result",
      error: "error",
      turns: "turns",
      inputTokens: "input_tokens",
      outputTokens: "output_tokens",
      cost: "cost",
      route: "route",
      runtime: "runtime",
      model: "model",
    };
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(patch)) {
      sets.push(`${cols[k]} = ?`);
      vals.push(k === "route" ? JSON.stringify(v) : v as string | number | null);
    }
    sets.push(`updated_at = ?`);
    vals.push(now(), id);
    this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
    return this.getTask(id)!;
  }

  saveMessages(id: string, messages: BetaMessageParam[]) {
    this.db.prepare(`UPDATE tasks SET messages = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(messages), now(), id);
  }

  /** 任务表写过几次：调用方据此判断自己的缓存还新不新（按时间过期会读到旧花销） */
  taskVersion = 0;
  /** 每个根任务（含它的子任务）的花销合计：一次聚合查询，代替按任务逐个查 */
  costByRoot(): Map<string, number> {
    const rows = this.db.prepare(`SELECT root_id, SUM(cost) AS c FROM tasks GROUP BY root_id`).all() as { root_id: string; c: number }[];
    return new Map(rows.map((r) => [r.root_id, r.c ?? 0]));
  }
  getMessages(id: string): BetaMessageParam[] {
    const row = this.prep(`SELECT messages FROM tasks WHERE id = ?`).get(id) as { messages: string } | undefined;
    return row ? JSON.parse(row.messages) : [];
  }

  taskStatus(id:string):Task['status']|undefined {
    return (this.db.prepare('SELECT status FROM tasks WHERE id=?').get(id) as {status:Task['status']}|undefined)?.status;
  }
  getTask(id: string): Task | undefined {
    const row = this.db.prepare(`SELECT ${TASK_COLS} FROM tasks WHERE id = ?`).get(id);
    return row ? rowToTask(row) : undefined;
  }

  /** 花销统计用：只取需要的几列（不带提示词和结果正文，几千条也很快） */
  /** One narrow row per active task. Never load prompts, tool output or transcripts to build column headers. */
  activeBoardTasks() {
    const rows = this.db.prepare(`SELECT t.id, t.agent, t.status, t.runtime, t.model, t.parent_id AS parentId, t.root_id AS rootId,
      coalesce(t.issue_id,json_extract(t.collaboration,'$.issueId'),r.issue_id,json_extract(r.collaboration,'$.issueId')) AS issueId,
      coalesce(json_extract(t.collaboration,'$.activity'),json_extract(r.collaboration,'$.activity')) AS activity,
      coalesce(t.board_scope,r.board_scope) AS scope, r.source AS rootSource
      FROM tasks t LEFT JOIN tasks r ON r.id=t.root_id WHERE t.status IN ('running','pending')
      AND (issueId IS NOT NULL OR scope IS NOT NULL OR r.source='qa') ORDER BY t.created_at,t.id`).all() as unknown as {
        id:string;agent:string;status:'running'|'pending';runtime:string|null;model:string|null;parentId:string|null;rootId:string;
        issueId:number|null;activity:string|null;scope:string|null;rootSource:string|null;
      }[];
    return rows.map(({scope,...row}) => ({...row, boardScope: scope ? JSON.parse(scope) as NonNullable<Task['boardScope']> : null}));
  }
  /** Only positively identified queue timeouts; older generic leases are intentionally not reclassified. */
  flowScanQueueRetries() {
    return this.db.prepare(`SELECT CAST(m.id AS INTEGER) id, json_extract(m.data,'$.queue.projectId') projectId,
        json_extract(m.data,'$.retryAt') AS at FROM docs m JOIN docs i ON i.col='issues' AND i.id=m.id
      WHERE m.col='flow_scan_marks' AND json_extract(m.data,'$.queue.projectId')=json_extract(i.data,'$.projectId')
        AND json_extract(m.data,'$.queue.stage')=json_extract(i.data,'$.status') ORDER BY at,id`).all() as unknown as {id:number;projectId:string;at:number}[];
  }
  activeIssueIds(runningOnly = false): Set<number> {
    const status = runningOnly ? "status='running'" : "status IN ('running','pending')";
    const rows = this.db.prepare(`SELECT DISTINCT issue_id AS id FROM tasks WHERE parent_id IS NULL AND issue_id IS NOT NULL AND ${status}`).all();
    return new Set(rows.map(row => Number(row.id)));
  }
  lastIssueRun(issueId: number) {
    return this.db.prepare(`SELECT id, status, error FROM tasks WHERE issue_id=? AND parent_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(issueId) as {id:string;status:string;error:string|null} | undefined;
  }
  activeCollaborations() {
    return this.db.prepare(`SELECT id, agent, status, json_extract(collaboration,'$.issueId') AS issueId, json_extract(collaboration,'$.activity') AS activity FROM tasks WHERE collaboration IS NOT NULL AND status IN ('running','pending') ORDER BY created_at, id`).all() as {id:string;agent:string;status:'running'|'pending';issueId:number;activity:string}[];
  }
  listTaskCosts(limit: number): { id: string; agent: string; status: string; parentId: string | null; rootId: string; issueId: number | null; cost: number; runtime: string | null; model: string | null; createdAt: string }[] {
    return (this.db.prepare(`SELECT id, agent, status, parent_id, root_id, issue_id, cost, runtime, model, created_at FROM tasks ORDER BY created_at DESC LIMIT ?`).all(limit) as any[])
      .map((r) => ({ id: r.id, agent: r.agent, status: r.status, parentId: r.parent_id, rootId: r.root_id, issueId: r.issue_id ?? null, cost: r.cost ?? 0, runtime: r.runtime ?? null, model: r.model ?? null, createdAt: r.created_at }));
  }
  /**
   * 列 task。lean：不要 input / result 两个大字段——看板给每张单查历次运行时，
   * 一个运行光 input（整份任务书）就几十 KB，几百张单一遍就是几百 MB 的字符串，纯粹白烧 CPU 和 GC。
   */
  listTasks(
    filter: { status?: string; rootId?: string; parentId?: string; rootsOnly?: boolean; issueId?: number; limit?: number; lean?: boolean } = {},
  ): Task[] {
    const where: string[] = [];
    const vals: (string | number)[] = [];
    if (filter.issueId !== undefined) (where.push("issue_id = ?"), vals.push(filter.issueId));
    if (filter.rootsOnly) where.push("parent_id IS NULL");
    if (filter.status) (where.push("status = ?"), vals.push(filter.status));
    if (filter.rootId) (where.push("root_id = ?"), vals.push(filter.rootId));
    if (filter.parentId) (where.push("parent_id = ?"), vals.push(filter.parentId));
    vals.push(filter.limit ?? 100);
    const cols = filter.lean ? TASK_COLS.split(", ").filter((c) => c !== "input" && c !== "result").join(", ") : TASK_COLS;
    const sql = `SELECT ${cols} FROM tasks ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT ?`;
    return this.prep(sql).all(...vals).map(rowToTask);
  }

  /** 启动时把上次进程中断的任务标记为失败；keep 里的（上一个进程交接过来、接着跑的 CLI 运行）除外 */
  failInterrupted(keep: string[] = []): number {
    const marks = keep.map(() => "?").join(",");
    return Number(
      this.db
        .prepare(
          `UPDATE tasks SET status = 'failed', error = 'interrupted by service restart', updated_at = ?
           WHERE status IN ('pending', 'running')${keep.length ? ` AND id NOT IN (${marks})` : ""}`,
        )
        .run(now(), ...keep).changes,
    );
  }

  // ---------- issues ----------
  issueKey(id: number) {
    return `${this.issuePrefix}-${id}`;
  }

  /** 接受 "HUB-12"、"12" 或 12 */
  resolveIssueId(ref: string | number): number | undefined {
    if (typeof ref === "number") return ref;
    const m = /^(?:[A-Za-z]+-)?(\d+)$/.exec(ref.trim());
    return m ? Number(m[1]) : undefined;
  }

  insertIssue(i: Omit<Issue, "id" | "key" | "createdAt" | "updatedAt">): Issue {
    const ts = now();
    const res = this.db
      .prepare(
        `INSERT INTO issues(title, description, status, priority, assignee, labels, parent_id, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(i.title, i.description, i.status, i.priority, i.assignee, JSON.stringify(i.labels), i.parentId, i.createdBy, ts, ts);
    return this.getIssue(Number(res.lastInsertRowid))!;
  }

  updateIssueRow(
    id: number,
    patch: Partial<Pick<Issue, "title" | "description" | "status" | "priority" | "assignee" | "labels" | "parentId">>,
  ): Issue {
    const cols: Record<string, string> = {
      title: "title",
      description: "description",
      status: "status",
      priority: "priority",
      assignee: "assignee",
      labels: "labels",
      parentId: "parent_id",
    };
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      sets.push(`${cols[k]} = ?`);
      vals.push(k === "labels" ? JSON.stringify(v) : (v as string | number | null));
    }
    sets.push("updated_at = ?");
    vals.push(now(), id);
    this.db.prepare(`UPDATE issues SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
    return this.getIssue(id)!;
  }

  getIssue(id: number): Issue | undefined {
    const row = this.db.prepare(`SELECT * FROM issues WHERE id = ?`).get(id);
    return row ? this.rowToIssue(row) : undefined;
  }

  listIssues(
    filter: { status?: IssueStatus[]; assignee?: string; parentId?: number; q?: string; limit?: number } = {},
  ): Issue[] {
    const where: string[] = [];
    const vals: (string | number)[] = [];
    if (filter.status?.length) {
      where.push(`status IN (${filter.status.map(() => "?").join(",")})`);
      vals.push(...filter.status);
    }
    if (filter.assignee) (where.push("assignee = ?"), vals.push(filter.assignee));
    if (filter.parentId !== undefined) (where.push("parent_id = ?"), vals.push(filter.parentId));
    if (filter.q) (where.push("(title LIKE ? OR description LIKE ?)"), vals.push(`%${filter.q}%`, `%${filter.q}%`));
    vals.push(filter.limit ?? 500);
    // 优先级：紧急(1) 最前，无(0) 最后
    const sql = `SELECT * FROM issues ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY CASE priority WHEN 0 THEN 5 ELSE priority END, updated_at DESC LIMIT ?`;
    return this.db.prepare(sql).all(...vals).map((r) => this.rowToIssue(r));
  }

  deleteIssue(id: number): boolean {
    return this.db.prepare(`DELETE FROM issues WHERE id = ?`).run(id).changes > 0;
  }

  addComment(c: Omit<IssueComment, "id" | "createdAt">): IssueComment {
    const res = this.db
      .prepare(`INSERT INTO issue_comments(issue_id, author, kind, body, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(c.issueId, c.author, c.kind, c.body, c.runId, now());
    return rowToComment(this.db.prepare(`SELECT * FROM issue_comments WHERE id = ?`).get(res.lastInsertRowid));
  }

  listComments(issueId: number, limit = 500): IssueComment[] {
    return this.db
      .prepare(`SELECT * FROM (SELECT * FROM issue_comments WHERE issue_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id`)
      .all(issueId, limit)
      .map(rowToComment);
  }

  /** 每个工作项的评论数与活跃运行数（看板卡片用） */
  issueStats(): Map<number, { comments: number; activeRuns: number; runs: number }> {
    const out = new Map<number, { comments: number; activeRuns: number; runs: number }>();
    const get = (id: number) => out.get(id) ?? (out.set(id, { comments: 0, activeRuns: 0, runs: 0 }), out.get(id)!);
    for (const r of this.db.prepare(`SELECT issue_id, COUNT(*) AS n FROM issue_comments GROUP BY issue_id`).all() as any[])
      get(r.issue_id).comments = r.n;
    for (const r of this.db
      .prepare(
        `SELECT issue_id, COUNT(*) AS n, SUM(status IN ('pending','running')) AS active FROM tasks WHERE issue_id IS NOT NULL GROUP BY issue_id`,
      )
      .all() as any[]) {
      get(r.issue_id).runs = r.n;
      get(r.issue_id).activeRuns = Number(r.active);
    }
    return out;
  }

  private rowToIssue(r: any): Issue {
    return {
      id: Number(r.id),
      key: this.issueKey(Number(r.id)),
      title: r.title,
      description: r.description,
      status: r.status,
      priority: r.priority,
      assignee: r.assignee,
      labels: JSON.parse(r.labels),
      parentId: r.parent_id,
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  // ---------- 通用文档（项目、工作项、评论、测试记录、设置等） ----------
  docGet<T = any>(col: string, id: string | number): T | undefined {
    const r = this.prep(`SELECT data FROM docs WHERE col = ? AND id = ?`).get(col, String(id)) as { data: string } | undefined;
    return r ? JSON.parse(r.data) : undefined;
  }
  /**
   * 状态接口的缓存版本号：内容相关的列被写入就 +1，缓存立刻作废。
   * 日志、会话、序号这类高频又不进看板的列不算，否则一秒钟就变几十次，缓存等于没有
   * （滞后由状态接口自己的 5 秒 TTL 兜底）。
   */
  writeVersion = 0;
  private static readonly NO_STATE_COLS = new Set(["seq", "autolog", "sessions", "session_msgs", "meta", "uploads", "receipts"]);
  private bumpWrite(col: string) {
    this.colVersion.set(col, (this.colVersion.get(col) ?? 0) + 1);
    if (!Store.NO_STATE_COLS.has(col)) this.writeVersion++;
  }
  /** 每一列的写入次数：docList 按它判定缓存是否还能用 */
  private colVersion = new Map<string, number>();
  private colRows = new Map<string, { v: number; rows: unknown[] }>();
  docPut(col: string, id: string | number, data: unknown) {
    this.bumpWrite(col);
    this.prep(`INSERT INTO docs(col, id, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(col, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`).run(col, String(id), JSON.stringify(data), now());
  }
  /**
   * 整列读取。看板状态接口一次要读 500 张单、2 万条评论、4000 个任务，
   * 每次都重新 JSON.parse 一遍要 600ms 以上，所以整列结果按列版本号缓存：
   * 这一列没被写过就直接复用（返回的是浅拷贝，调用方怎么排序/删元素都不影响缓存）。
   * 注意：里面的对象是共享的，改它等于改缓存——要改就走 docPut。
   */
  docList<T = any>(col: string): T[] {
    const v = this.colVersion.get(col) ?? 0;
    const hit = this.colRows.get(col);
    if (hit && hit.v === v) return (hit.rows as T[]).slice();
    const rows = (this.prep(`SELECT data FROM docs WHERE col = ? ORDER BY rowid`).all(col) as { data: string }[]).map((r) => JSON.parse(r.data)) as T[];
    this.colRows.set(col, { v, rows });
    return rows.slice();
  }
  docDelete(col: string, id: string | number) {
    this.bumpWrite(col);
    this.prep(`DELETE FROM docs WHERE col = ? AND id = ?`).run(col, String(id));
  }
  docDeleteWhere(col: string, pred: (d: any) => boolean) {
    for (const d of this.docList(col)) if (pred(d)) this.docDelete(col, d.id);
  }
  nextSeq(name: string): number {
    const n = (this.docGet<{ id: string; n: number }>("seq", name)?.n ?? 0) + 1;
    this.docPut("seq", name, { id: name, n });
    return n;
  }

  // ---------- bus ----------
  publish(m: Omit<BusMessage, "id" | "createdAt">): BusMessage {
    const res = this.db
      .prepare(`INSERT INTO bus(topic, sender, content, task_id, hops, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(m.topic, m.sender, m.content, m.taskId, m.hops, now());
    const row = this.db.prepare(`SELECT * FROM bus WHERE id = ?`).get(res.lastInsertRowid);
    return rowToBus(row);
  }

  readTopic(topic: string, opts: { afterId?: number; limit?: number } = {}): BusMessage[] {
    const rows = this.db
      .prepare(`SELECT * FROM (SELECT * FROM bus WHERE topic = ? AND id > ? ORDER BY id DESC LIMIT ?) ORDER BY id`)
      .all(topic, opts.afterId ?? 0, opts.limit ?? 50);
    return rows.map(rowToBus);
  }

  listTopics(): { topic: string; count: number; lastId: number }[] {
    return this.db
      .prepare(`SELECT topic, COUNT(*) AS count, MAX(id) AS lastId FROM bus GROUP BY topic ORDER BY topic`)
      .all() as { topic: string; count: number; lastId: number }[];
  }
}

/** 任务表里除 messages 之外的列。messages 动辄几十 MB，而 Task 里没有这个字段，SELECT * 等于白读一遍 */
const TASK_COLS = "id, agent, input, status, result, error, parent_id, root_id, depth, hops, source, priority, turns, input_tokens, output_tokens, cost, runtime, model, route, issue_id, created_at, updated_at, collaboration, board_scope";

export interface HandoffRow { id: number; issueId: number; seq: number; to: string; owner: string; code: string; reason: string; at: string; due: string | null; rescue: string | null; handled: number; endedAt: string | null; outcome: string | null }
function rowToHandoff(r: any): HandoffRow {
  return { id: r.id, issueId: r.issue_id, seq: r.seq, to: r.to_kind, owner: r.owner, code: r.code, reason: r.reason, at: r.at, due: r.due ?? null, rescue: r.rescue ?? null, handled: r.handled ?? 0, endedAt: r.ended_at ?? null, outcome: r.outcome ?? null };
}
function rowToTask(r: any): Task {
  return {
    id: r.id,
    agent: r.agent,
    input: r.input ?? "",
    status: r.status,
    result: r.result ?? null,
    error: r.error,
    parentId: r.parent_id,
    rootId: r.root_id,
    depth: r.depth,
    hops: r.hops,
    source: r.source,
    issueId: r.issue_id ?? null,
    priority: r.priority ?? 0,
    turns: r.turns,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cost: r.cost ?? 0,
    route: r.route ? JSON.parse(r.route) : null,
    collaboration: r.collaboration ? JSON.parse(r.collaboration) : null,
    boardScope: r.board_scope ? JSON.parse(r.board_scope) : null,
    runtime: r.runtime ?? null,
    model: r.model ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function rowToBus(r: any): BusMessage {
  return {
    id: Number(r.id),
    topic: r.topic,
    sender: r.sender,
    content: r.content,
    taskId: r.task_id,
    hops: r.hops,
    createdAt: r.created_at,
  };
}

function rowToComment(r: any): IssueComment {
  return {
    id: Number(r.id),
    issueId: r.issue_id,
    author: r.author,
    kind: r.kind,
    body: r.body,
    runId: r.run_id,
    createdAt: r.created_at,
  };
}
