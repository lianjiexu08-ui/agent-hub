import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
export interface MulticaBinding { workspace: string; project: string; writeBack: boolean }
export interface MulticaIssue { id: string; identifier?: string; project_id: string; title: string; description?: string | null; status: string; priority?: string }
export const validMulticaId = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);
const statuses = new Set(["backlog", "todo", "in_progress", "in_review", "done", "cancelled"]);
export const fromMultica = (s: string) => statuses.has(s) ? (s === "cancelled" ? "canceled" : s) : null;
export interface MulticaConnection { origin: string; token: string }
export function multicaOrigin(input: string) {
  let u: URL;
  try { u = new URL(input.trim()); } catch { throw new Error("请填写完整的 Multica 实例地址或项目链接"); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error("Multica 地址必须是无内嵌凭据的 HTTP(S) 地址");
  return u.origin;
}
async function request(c: MulticaConnection, path: string, body?: object) {
  let res: Response;
  try { res = await fetch(c.origin + path, { redirect: "error", signal: AbortSignal.timeout(15000), method: body ? "PUT" : "GET", headers: { Authorization: `Bearer ${c.token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined }); }
  catch { throw new Error("Hub 无法直连 Multica API：请检查网络、地址、证书或重定向"); }
  if (!res.ok) throw new Error(res.status === 401 ? "Multica Token 无效或已过期" : res.status === 403 ? "Multica 权限不足" : `Multica API 返回 HTTP ${res.status}`);
  if (body) return null;
  try { return await res.json(); } catch { throw new Error("Multica API 未返回 JSON，请检查 API 地址"); }
}
/**
 * CLI 调用失败的说法：没配 HTTP 直连时 CLI 是唯一通路，缺 CLI 要指回「去设置里连 Multica」，
 * 而不是让人上服务器装 CLI（装 CLI 还要配登录，比填一次地址和 Token 麻烦得多）。
 */
export const cliErrorText = (e: unknown, connected: boolean) =>
  (e as NodeJS.ErrnoException)?.code !== "ENOENT" ? "Multica CLI 请求失败：请检查登录、工作区权限和网络"
    : connected ? "Hub 服务器未安装 multica CLI"
    : "还没有连接 Multica：到「设置 → 集成与通知 → Multica」填实例地址和 Token（Hub 服务器上也没有 multica CLI 可以兜底）";
export class Multica {
  private readonly connection: () => MulticaConnection | null;
  constructor(connection: () => MulticaConnection | null = () => null) { this.connection = connection; }
  /** 兼容已有 CLI 绑定。 */
  async command(args: string[]) {
    try { return (await exec("multica", args, { timeout: 30000, maxBuffer: 12 * 1024 * 1024 })).stdout; }
    catch (e) { throw new Error(cliErrorText(e, !!this.connection())); }
  }
  async directory(workspace?: string): Promise<{ id: string; name: string }[]> {
    if (workspace !== undefined && !validMulticaId(workspace)) throw new Error("无效的 Multica 工作区 UUID");
    const kind = workspace ? "project" : "workspace";
    const conn = this.connection();
    if (conn && workspace) {
      const projects: {id:string;name:string}[] = [], seen = new Set<string>();
      for (let offset = 0; offset < 100000;) {
        const page = await request(conn, `/api/projects?workspace_id=${workspace}&limit=100&offset=${offset}`);
        const rows = this.rows(page, kind, workspace);
        for (const row of rows) { if (seen.has(row.id)) throw new Error("Multica 项目分页重复"); seen.add(row.id); projects.push(row); }
        if (page.has_more === false || (page.has_more !== true && rows.length < 100 && !(page.total > projects.length))) return projects;
        if (!rows.length) throw new Error("Multica 项目分页没有前进");
        offset += rows.length;
      }
      throw new Error("Multica 项目过多");
    }
    const raw = conn ? await request(conn, "/api/workspaces") : JSON.parse(await this.command([kind, "list", ...(workspace ? ["--workspace-id", workspace] : []), "--output", "json"]));
    return this.rows(raw, kind, workspace);
  }
  private rows(raw: any, kind: string, workspace?: string): {id:string;name:string}[] {
    const rows = Array.isArray(raw) ? raw : raw?.[`${kind}s`];
    if (!Array.isArray(rows)) throw new Error(`无法识别 multica ${kind} list 的响应，请检查 CLI 版本或手动填写 UUID`);
    return rows.map((r) => {
      const name = kind === "project" ? r?.title ?? r?.name : r?.name;
      if (!validMulticaId(r?.id) || typeof name !== "string" || (workspace && r.workspace_id && r.workspace_id !== workspace)) throw new Error("Multica 返回了无效的目录项");
      return { id: r.id, name };
    });
  }
  async list(b: MulticaBinding) {
    if (!validMulticaId(b.project) || !validMulticaId(b.workspace)) throw new Error("Multica 绑定需要有效 UUID");
    const conn = this.connection();
    const out = new Map<string, MulticaIssue>();
    for (let offset = 0; offset < 100000;) {
      const page = conn ? await request(conn, `/api/issues?workspace_id=${b.workspace}&project_id=${b.project}&sort=created_at&direction=asc&limit=100&offset=${offset}`) : JSON.parse(await this.command(["issue", "list", "--workspace-id", b.workspace, "--project", b.project, "--output", "json", "--sort", "created_at", "--direction", "asc", "--limit", "100", "--offset", String(offset)]));
      if (!Array.isArray(page.issues) || page.issues.length > 100) throw new Error("Multica issue list 响应格式不符");
      for (const i of page.issues) {
        if (!validMulticaId(i.id) || i.project_id !== b.project || typeof i.title !== "string" || typeof i.status !== "string" || out.has(i.id)) throw new Error("Multica 分页重复或返回了非绑定项目的数据，请重试");
        out.set(i.id, i as MulticaIssue);
      }
      if (page.has_more === false || (page.has_more !== true && page.issues.length < 100 && !(page.total > out.size))) return [...out.values()];
      if (!page.issues.length) throw new Error("Multica 分页游标没有前进");
      offset += page.issues.length;
    }
    throw new Error("Multica 项目超过同步上限");
  }
  async setStatus(b: MulticaBinding, id: string, local: string) {
    const status = local === "canceled" ? "cancelled" : local;
    if (!b.writeBack || !validMulticaId(b.workspace) || !validMulticaId(id) || !statuses.has(status)) throw new Error("不能写回该 Multica 状态");
    const conn = this.connection();
    if (conn) { await request(conn, `/api/issues/${id}`, { status }); return; }
    await this.command(["issue", "status", id, status, "--workspace-id", b.workspace]);
  }
}
