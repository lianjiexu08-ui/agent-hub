/** GitHub REST 客户端（Personal Access Token）。Token 只保存在服务端。 */
export interface GhIssue { number: number; title: string; body: string | null; state: string; state_reason?: string | null; labels: (string | { name: string })[]; pull_request?: unknown }

export interface CiStatus { state: "passing" | "failing" | "pending" | "none" | "unknown"; sha: string; failed: string[]; pending: string[]; checkedAt: string; /** 失败 job 的页面链接（交回开发修复时附上） */ failedUrls?: string[]; /** state = unknown 时读不到的原因 */ error?: string; /** PR 与主干冲突，GitHub 没有跑 CI */ conflict?: boolean; /** 结果来自哪个接口 */ source?: "checks" | "actions" | "local"; /** 本地验证失败时的日志摘录 */ log?: string; /** job 根本没启动（账户付款失败 / 花费上限 / 没有 runner）：不是代码问题，改代码修不了 */ infra?: string }
/** 汇总 check runs：cancelled / timed_out / action_required 也算失败（需要人看） */
export function summarizeChecks(sha: string, runs: { name: string; status: string; conclusion: string | null; html_url?: string }[]): CiStatus {
  const ok = new Set(["success", "neutral", "skipped"]);
  const bad = runs.filter((r) => r.status === "completed" && !ok.has(r.conclusion ?? ""));
  const failed = bad.map((r) => r.name);
  const failedUrls = bad.map((r) => r.html_url).filter((u): u is string => !!u);
  const pending = runs.filter((r) => r.status !== "completed").map((r) => r.name);
  const state = !runs.length ? "none" : failed.length ? "failing" : pending.length ? "pending" : "passing";
  return { state, sha, failed, pending, checkedAt: new Date().toISOString(), ...(failedUrls.length ? { failedUrls } : {}) };
}

/** GitHub 没有启动 job 的典型原因：账户付款失败、花费上限、额度用完 */
export const INFRA_CI = /not started because|spending limit|payments have failed|billing|minutes.*(exhausted|exceeded)|no runner/i;

export class GitHub {
  private token: () => string | null;
  private base: string;
  constructor(token: () => string | null, base = "https://api.github.com") {
    this.token = token;
    this.base = base;
  }
  available() { return !!this.token(); }
  async req<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const t = this.token();
    if (!t) throw new Error("未配置 GitHub Token");
    const res = await fetch(this.base + path, {
      method,
      headers: { authorization: `Bearer ${t}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "agent-hub", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`GitHub ${method} ${path} → ${res.status}: ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : null) as T;
  }
  user() { return this.req<{ login: string }>("GET", "/user"); }
  /** 一个 Actions job 的原始日志（纯文本，GitHub 会重定向到临时下载地址） */
  async jobLog(full: string, jobId: string): Promise<string> {
    const t = this.token();
    if (!t) throw new Error("未配置 GitHub Token");
    const res = await fetch(`${this.base}/repos/${full}/actions/jobs/${jobId}/logs`, { headers: { authorization: `Bearer ${t}`, "user-agent": "agent-hub" }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`读取 job 日志 → ${res.status}`);
    return res.text();
  }

  /**
   * 当前令牌的身份与权限范围。
   * classic token 会在 x-oauth-scopes 头里返回实际勾选的 scope；
   * 细粒度令牌没有这个头（null），表示权限由"选中的仓库 + 仓库权限"决定。
   */
  async viewer(): Promise<{ login: string; scopes: string[] | null }> {
    const t = this.token();
    if (!t) throw new Error("未配置 GitHub Token");
    const res = await fetch(`${this.base}/user`, {
      headers: { authorization: `Bearer ${t}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "agent-hub" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`GitHub GET /user → ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const body = (await res.json()) as { login: string };
    const header = res.headers.get("x-oauth-scopes");
    return { login: body.login, scopes: header == null ? null : header.split(",").map((x) => x.trim()).filter(Boolean) };
  }

  /**
   * 可见的仓库：个人、协作者、以及**所在组织的仓库**都会返回（取决于令牌授权）。
   * 分页取全，避免仓库多时后面的组织仓库被截断。
   */
  async repos(maxPages = 10): Promise<string[]> {
    const out: string[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const list = await this.req<{ full_name: string }[]>("GET", `/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member&page=${page}`);
      out.push(...list.map((r) => r.full_name));
      if (list.length < 100) break;
    }
    return [...new Set(out)];
  }
  /** 令牌可见的组织（新建仓库时可选的归属） */
  async orgs(): Promise<string[]> {
    const list = await this.req<{ login: string }[]>("GET", "/user/orgs?per_page=100");
    return list.map((o) => o.login);
  }
  /**
   * 新建仓库。auto_init 会生成带 README 的初始提交：Hub 给工作项开分支要基于默认分支，
   * 完全空的仓库没有默认分支，第一次运行就会失败。
   */
  createRepo(input: { org?: string | null; name: string; private: boolean; description?: string }) {
    const body = { name: input.name, private: input.private, description: input.description ?? "", auto_init: true };
    return this.req<{ full_name: string; default_branch: string }>("POST", input.org ? `/orgs/${encodeURIComponent(input.org)}/repos` : "/user/repos", body);
  }
  repo(full: string) { return this.req<{ default_branch: string; full_name: string }>("GET", `/repos/${full}`); }
  /** 分页读取 issue（不含 PR）。state=all 时用于拉回远端的关闭 / 重新打开；since 只取此后有更新的 */
  async listIssues(full: string, opts: { state?: "open" | "all"; since?: string | null; maxPages?: number } = {}): Promise<GhIssue[]> {
    const out: GhIssue[] = [];
    const q = `state=${opts.state ?? "open"}&per_page=100${opts.since ? `&since=${encodeURIComponent(opts.since)}` : ""}`;
    for (let page = 1; page <= (opts.maxPages ?? 20); page++) {
      const list = await this.req<GhIssue[]>("GET", `/repos/${full}/issues?${q}&page=${page}`);
      out.push(...list.filter((i) => !i.pull_request));
      if (list.length < 100) break;
    }
    return out;
  }
  createIssue(full: string, title: string, body: string, labels: string[] = []) { return this.req<GhIssue>("POST", `/repos/${full}/issues`, { title, body, labels }); }
  setIssueState(full: string, n: number, state: "open" | "closed", reason?: "completed" | "not_planned") { return this.req("PATCH", `/repos/${full}/issues/${n}`, { state, ...(state === "closed" && reason ? { state_reason: reason } : {}) }); }
  comment(full: string, n: number, body: string) { return this.req("POST", `/repos/${full}/issues/${n}/comments`, { body }); }
  /** 给 issue 打标签（不存在的标签会自动创建） */
  addLabels(full: string, n: number, labels: string[]) { return this.req("POST", `/repos/${full}/issues/${n}/labels`, { labels }); }
  /** 移除标签；标签本来就不存在时 GitHub 返回 404，调用方忽略即可 */
  removeLabel(full: string, n: number, label: string) { return this.req("DELETE", `/repos/${full}/issues/${n}/labels/${encodeURIComponent(label)}`); }
  /** 开 PR；该分支已经有打开的 PR（比如智能体自己用 gh 开过）时直接接管那条，不报 422 */
  async createPR(full: string, o: { title: string; head: string; base: string; body: string }): Promise<{ number: number; adopted?: boolean }> {
    try { return await this.req<{ number: number }>("POST", `/repos/${full}/pulls`, o); }
    catch (e) {
      if (!/→ 422/.test(String((e as Error).message)) || !/already exists/i.test(String((e as Error).message))) throw e;
      const owner = full.split("/")[0];
      const list = await this.req<{ number: number }[]>("GET", `/repos/${full}/pulls?state=open&head=${encodeURIComponent(`${owner}:${o.head}`)}`);
      if (!list[0]) throw e;
      return { number: list[0].number, adopted: true };
    }
  }
  /** 重跑某次 workflow run 里失败的 job */
  rerunFailed(full: string, runId: string) { return this.req("POST", `/repos/${full}/actions/runs/${runId}/rerun-failed-jobs`); }
  mergePR(full: string, n: number) { return this.req("PUT", `/repos/${full}/pulls/${n}/merge`, { merge_method: "squash" }); }
  /** 基线分支上最近一次工作流运行的结论（success / failure / … ；没有运行过为 null） */
  async lastRunConclusion(full: string, branch: string): Promise<string | null> {
    const d = await this.req<{ workflow_runs?: { conclusion: string | null; status: string }[] }>("GET", `/repos/${full}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=5`);
    return d.workflow_runs?.find((r) => r.status === "completed")?.conclusion ?? null;
  }
  /** 仓库是否配置了 GitHub Actions 工作流 */
  async hasWorkflows(full: string): Promise<boolean> {
    const d = await this.req<{ total_count: number }>("GET", `/repos/${full}/actions/workflows?per_page=1`);
    return (d.total_count ?? 0) > 0;
  }
  /** base 比 head 多出几个提交（head 落后主干多少） */
  async behindBy(full: string, base: string, head: string): Promise<number> {
    const d = await this.req<{ behind_by: number }>("GET", `/repos/${full}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);
    return d.behind_by ?? 0;
  }
  /** 把最新主干合进 PR 分支（GitHub 的「Update branch」）；有冲突时 GitHub 返回 422 */
  updateBranch(full: string, n: number, expectedHead: string) { return this.req("PUT", `/repos/${full}/pulls/${n}/update-branch`, { expected_head_sha: expectedHead }); }
  pr(full: string, n: number) { return this.req<{ merge_commit_sha: string | null; base: { ref: string }; head: { sha: string }; mergeable?: boolean | null; mergeable_state?: string }>("GET", `/repos/${full}/pulls/${n}`); }
  /**
   * PR 最新提交的 CI 结果（GitHub Actions 等 check runs）。
   * 任何一个失败 → failing；还有没跑完的 → pending；全部成功 / 跳过 → passing；没有配置 CI → none。
   */
  async ciStatus(full: string, n: number): Promise<CiStatus> {
    const { head } = await this.pr(full, n);
    try {
      const d = await this.req<{ check_runs: { id?: number; name: string; status: string; conclusion: string | null; html_url?: string; output?: { annotations_count?: number } }[] }>("GET", `/repos/${full}/commits/${head.sha}/check-runs?per_page=100`);
      const st: CiStatus = { ...summarizeChecks(head.sha, d.check_runs), source: "checks" };
      // 失败的 job 带注释时看一眼：GitHub 因账户原因没启动 job 时，原因只写在注释里
      const bad = d.check_runs.find((r) => r.status === "completed" && r.conclusion === "failure" && r.id && (r.output?.annotations_count ?? 0) > 0);
      if (st.state === "failing" && bad) {
        const notes = await this.req<{ message: string }[]>("GET", `/repos/${full}/check-runs/${bad.id}/annotations`).catch(() => []);
        const hit = notes.find((a) => INFRA_CI.test(a.message));
        if (hit) st.infra = hit.message.slice(0, 300);
      }
      return st;
    } catch (e) {
      // 细粒度令牌读不了 check runs（403 Resource not accessible）：改读 GitHub Actions 的运行与 job（需要 Actions: Read）
      if (!/→ (403|404)/.test((e as Error).message)) throw e;
    }
    const runs = await this.req<{ workflow_runs: { id: number; name: string; run_attempt?: number; created_at: string }[] }>("GET", `/repos/${full}/actions/runs?head_sha=${head.sha}&per_page=50`);
    // 同一个工作流可能被重跑：每个工作流只看最新的一次
    const latest = new Map<string, { id: number; created_at: string }>();
    for (const r of runs.workflow_runs) { const cur = latest.get(r.name); if (!cur || r.created_at > cur.created_at) latest.set(r.name, r); }
    const jobs: { name: string; status: string; conclusion: string | null; html_url?: string }[] = [];
    for (const r of latest.values()) {
      const d = await this.req<{ jobs: { name: string; status: string; conclusion: string | null; html_url?: string }[] }>("GET", `/repos/${full}/actions/runs/${r.id}/jobs?per_page=100`);
      jobs.push(...d.jobs);
    }
    return { ...summarizeChecks(head.sha, jobs), source: "actions" };
  }
  async prFiles(full: string, n: number): Promise<string[]> {
    const files = await this.req<{ filename: string }[]>("GET", `/repos/${full}/pulls/${n}/files?per_page=100`);
    return files.map((f) => f.filename);
  }
}

/**
 * 从 CI 日志里挑出最能说明失败原因的几十行：报错、失败的用例、断言、退出码，附带少量上下文。
 * 去掉时间戳前缀；GitHub Actions 的分组标记也去掉。
 */
export function failureExcerpt(log: string, max = 60): string {
  const lines = log.split("\n").map((l) => l.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, "").replace(/\r$/, "")).filter((l) => !/^##\[(group|endgroup)\]/.test(l));
  const hit = /(error|failed|failure|✘|✖|FAIL|assert|exception|traceback|timeout|exit code [1-9]|expected|received|^\s*>\s+\d+\s*\|)/i;
  const keep = new Set<number>();
  lines.forEach((l, i) => { if (hit.test(l)) for (let k = Math.max(0, i - 1); k <= Math.min(lines.length - 1, i + 2); k++) keep.add(k); });
  const picked = [...keep].sort((a, b) => a - b).map((i) => lines[i]);
  const out = picked.length ? picked : lines.slice(-max);
  return out.slice(-max).join("\n").slice(-6000);
}
