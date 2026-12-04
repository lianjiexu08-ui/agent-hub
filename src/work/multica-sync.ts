import { Multica, fromMultica } from "../multica.ts";
import { WorkLinear } from "./linear-sync.ts";
import { WorkError } from "./model.ts";

export abstract class WorkMultica extends WorkLinear {
  readonly multicaClient = new Multica(() => this.settings.multicaConnection());
  private syncingMultica = new Set<string>();
  async syncMultica(id: string) {
    const p = this.proj(id), b = p?.multica;
    if (!p || !b || this.sourceOf(p) !== "multica") throw new WorkError("请先保存 Multica 项目绑定与工作项来源");
    if (this.syncingMultica.has(id)) throw new WorkError("此项目正在同步 Multica");
    const current = () => {
      const v = this.proj(id);
      if (v?.sync.source !== "multica" || v.multica?.workspace !== b.workspace || v.multica.project !== b.project || v.multica.writeBack !== b.writeBack) throw new WorkError("同步过程中绑定已变更，请重新同步");
    };
    this.syncingMultica.add(id);
    try {
      const remote = await this.multicaClient.list(b);
      const linked = new Map(this.issues().filter((i) => i.projectId === id && i.multica?.project === b.project && i.multica.workspace === b.workspace).map((i) => [i.multica!.id, i.id]));
      let imported = 0, pulled = 0, pushed = 0;
      const skipped = new Map<string, number>();
      for (const r of remote) {
        current();
        const status = fromMultica(r.status);
        const iid = linked.get(r.id);
        const i = iid == null ? undefined : this.getIssue(iid);
        if (!status) {
          skipped.set(r.status, (skipped.get(r.status) ?? 0) + 1);
          // 记录看到的远端状态，但不强行改变本地流程。远端离开 blocked 时应重新拉回。
          if (i?.multica && i.multica.status !== r.status) { i.multica.status = r.status; this.save(i); }
          continue;
        }
        if (!i?.multica) {
          const fresh = this.newIssue(this.proj(id)!, { title: r.title, description: r.description ?? "", status, priority: ({ urgent: 1, high: 2, medium: 3, low: 4 } as Record<string, number>)[r.priority ?? ""] ?? 0, createdBy: "Multica 导入" });
          fresh.multica = { id: r.id, identifier: r.identifier || r.id, project: b.project, workspace: b.workspace, status: r.status };
          this.save(fresh); imported++;
        } else if (i.multica.status !== r.status) {
          // 双方都改过时优先本次读取的远端变化。未变化的只读快照不能撤销本地运行。
          delete i.multica.scanLocalStatus;
          i.multica.status = r.status;
          if(i.status==='in_review' && i.pr?.state==='merged' && i.assignee && i.lifecycleDone && (status==='todo' || status==='in_progress')) {
            this.save(i);
            await this.bounceBack(i.id,`Multica ${i.multica.identifier} 被改回 ${r.status}`);
          } else this.applyRemoteStatus(i,status,`Multica ${i.multica.identifier}`);
          pulled++;
        } else if (b.writeBack && i.status !== status && i.multica.scanLocalStatus !== i.status) {
          const sent = i.status;
          await this.multicaClient.setStatus(b, r.id, sent);
          const latest = this.getIssue(i.id);
          if (latest?.multica?.id === r.id) { latest.multica.status = sent === "canceled" ? "cancelled" : sent; this.save(latest); }
          pushed++;
        }
      }
      const text = `Multica：导入 ${imported}、拉回状态 ${pulled}、写回状态 ${pushed}` + (skipped.size ? `；未映射状态，跳过：${[...skipped].map(([s, n]) => `${s} (${n})`).join("、")}` : "");
      this.syncLog(id, "ok", text); this.emit("sync"); return text;
    } catch (e) { this.syncLog(id, "warn", `Multica：${(e as Error).message}`); throw e; }
    finally { this.syncingMultica.delete(id); }
  }
}
