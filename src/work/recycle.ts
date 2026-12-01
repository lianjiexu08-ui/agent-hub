/**
 * worktree 回收：已结束的工作目录、磁盘占用、定期清扫
 * 从 core.ts 原样搬出（只搬不改），作为 Work 继承链上的一层。
 */

import { WorkOnboard } from "./onboard.ts";

import { type Issue, now } from "./core.ts";
export abstract class WorkRecycle extends WorkOnboard {
  // ======================= worktree 回收 =======================
  /** 工作项结束（完成 / 取消 / 删除）且没有在跑的运行时，删除它的 worktree 与本地分支 */
  protected recycle(i: Issue | undefined, why: string) {
    if (!i) return;
    const p = this.proj(i.projectId);
    if (!p?.repo) return;
    const key = this.key(i);
    void this.workspace.remove(p, this.hubKey(i)).then((done) => {
      if (done && this.getIssue(i.id)) this.addComment(i.id, "system", "system", `🧹 已回收工作目录（${why}）`);
    }).catch((e) => this.syncLog(p.id, "warn", `回收 ${key} 的工作目录失败：${e.message}`));
  }
  /** 磁盘占用：按项目列出 worktree、对应工作项状态与可回收量 */
  async diskUsage() {
    const rows: { id: string; name: string; key: string; total: number; reclaimable: number; items: { key: string; bytes: number; mtime: string | null; status: string | null; reclaimable: boolean }[] }[] = [];
    for (const p of this.projectsRaw().filter((x) => x.repo)) {
      const issues = new Map(this.issues().filter((i) => i.projectId === p.id).map((i) => [this.hubKey(i), i]));
      const items = (await this.workspace.usage(p)).map((u) => {
        const i = issues.get(u.key);
        const done = !i || ["done", "canceled"].includes(i.status);
        return { ...u, status: i ? i.status : null, reclaimable: done && !(i && this.activeRun(i.id)) };
      }).sort((a, b) => b.bytes - a.bytes);
      rows.push({
        id: p.id, name: p.name, key: p.key,
        total: items.reduce((s, x) => s + x.bytes, 0),
        reclaimable: items.filter((x) => x.reclaimable).reduce((s, x) => s + x.bytes, 0),
        items,
      });
    }
    return { projects: rows, lastSweep: this.workspace.lastSweep ?? null };
  }

  /** 手动清理：回收所有可回收的 worktree，返回数量与释放的字节数 */
  async cleanWorkspaces() {
    const before = await this.diskUsage();
    const removable = before.projects.flatMap((p) => p.items.filter((x) => x.reclaimable).map((x) => ({ pid: p.id, key: x.key, bytes: x.bytes })));
    let removed = 0, freed = 0;
    for (const r of removable) {
      const proj = this.proj(r.pid);
      if (!proj) continue;
      if (await this.workspace.remove(proj, r.key).catch(() => false)) { removed++; freed += r.bytes; }
    }
    this.workspace.lastSweep = { at: now(), removed };
    if (removed) this.emit("sync");
    return { removed, freed };
  }

  /** 定期清扫：工作项已结束、已删除，或已不存在的 worktree 一并回收。返回回收的数量 */
  async sweepWorkspaces(): Promise<number> {
    let n = 0;
    for (const p of this.projectsRaw().filter((x) => x.repo)) {
      const byKey = new Map(this.issues().filter((i) => i.projectId === p.id).map((i) => [this.hubKey(i), i]));
      for (const key of this.workspace.keys(p)) {
        const i = byKey.get(key);
        const live = i && !["done", "canceled"].includes(i.status);
        if (live || (i && this.activeRun(i.id)) || this.preparing.has(i?.id ?? -1) || this.dirsInUse.has(`${p.id}:${key}`)) continue;
        if (await this.workspace.remove(p, key).catch(() => false)) n++;
      }
    }
    return n;
  }

}
