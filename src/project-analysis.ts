export interface AnalysisIssue {
  id: number;
  key: string;
  hubKey?: string;
  title: string;
  status: string;
  parentId: number | null;
  dependsOn?: number[];
}

export interface AnalysisGoal {
  id: string;
  title: string;
  reason: string;
  issueIds: number[];
  dependsOn: string[];
  order: number;
}

export interface ProjectAnalysis {
  id: string;
  projectId: string;
  status: "running" | "done" | "failed";
  summary: string;
  goals: AnalysisGoal[];
  unassigned: { issueId: number; reason: string }[];
  duplicates: { issueIds: number[]; reason: string }[];
  warnings: string[];
  startedAt: string;
  doneAt?: string;
  appliedAt?: string;
  error?: string;
  agent?: string;
  taskId?: string;
}

export type ProjectAnalysisPlan = Pick<ProjectAnalysis, "summary" | "goals" | "unassigned" | "duplicates" | "warnings">;

/** Goal 内按已经存在的 Issue 依赖分批；父级包含关系本身不代表执行依赖。 */
export function analysisGoalLayers(goal: Pick<AnalysisGoal, "issueIds">, issues: Pick<AnalysisIssue, "id" | "dependsOn">[]): number[][] {
  const selected = new Set(goal.issueIds);
  const byId = new Map(issues.filter(i => selected.has(i.id)).map(i => [i.id, i]));
  const memo = new Map<number, number>();
  const depth = (id: number, path = new Set<number>()): number => {
    const cached = memo.get(id); if (cached !== undefined) return cached;
    if (path.has(id)) return 0; // 旧数据的循环不能卡死应用；保留原依赖，后续人工修正。
    path.add(id);
    const value = Math.max(0, ...(byId.get(id)?.dependsOn ?? []).filter(dep => selected.has(dep)).map(dep => depth(dep, new Set(path)) + 1));
    memo.set(id, value); return value;
  };
  const layers: number[][] = [];
  for (const id of goal.issueIds) (layers[depth(id)] ??= []).push(id);
  return layers.filter(Boolean);
}

const jsonText = (raw: string) => {
  const fenced = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].at(-1)?.[1];
  const text = fenced ?? /\{[\s\S]*\}/.exec(raw)?.[0];
  if (!text) throw new Error("项目分析没有返回 JSON");
  try { return JSON.parse(text) as Record<string, unknown>; }
  catch { throw new Error("项目分析 JSON 格式无法解析"); }
};
const strings = (v: unknown) => Array.isArray(v) ? v.map(x => String(x ?? "").trim()).filter(Boolean) : [];

/** 把模型归组绑定到真实 Issue；补全未归组项、合并既有依赖并做拓扑排序。不修改任何 Issue。 */
export function parseProjectAnalysis(raw: string, issues: AnalysisIssue[]): ProjectAnalysisPlan {
  const input = jsonText(raw);
  const aliases = new Map<string, AnalysisIssue>();
  for (const i of issues) for (const k of [i.key, i.hubKey]) if (k) aliases.set(k.toUpperCase(), i);
  const resolve = (key: string) => {
    const hit = aliases.get(key.trim().toUpperCase());
    if (!hit) throw new Error(`项目分析引用了不存在或已结束的 Issue：${key}`);
    return hit;
  };
  const rawGoals = Array.isArray(input.goals) ? input.goals : [];
  const seen = new Set<number>();
  const goals: AnalysisGoal[] = [];
  const goalIds = new Set<string>();
  const warnings: string[] = [];
  rawGoals.forEach((raw, index) => {
    const g = raw as Record<string, unknown>;
    const title = String(g.title ?? "").trim();
    if (!title) throw new Error(`第 ${index + 1} 个目标没有标题`);
    let id = String(g.id ?? "").trim() || `g${index + 1}`;
    if (goalIds.has(id)) throw new Error(`目标 id 重复：${id}`);
    goalIds.add(id);
    const keys = strings(g.issue_keys ?? g.issueKeys ?? g.issue_ids);
    if (!keys.length) throw new Error(`目标「${title}」没有包含 Issue`);
    const issueIds = keys.map(resolve).map(i => i.id);
    for (const id of issueIds) {
      if (seen.has(id)) throw new Error(`Issue ${resolve(keys[issueIds.indexOf(id)]).key} 被分配到多个目标`);
      seen.add(id);
    }
    goals.push({ id, title, reason: String(g.reason ?? "").trim(), issueIds, dependsOn: strings(g.depends_on ?? g.dependsOn), order: index });
  });
  const byId = new Map(goals.map(g => [g.id, g]));
  const goalOf = new Map(goals.flatMap(g => g.issueIds.map(id => [id, g] as const)));
  // 既有 Issue 依赖是事实，优先并入目标依赖，不能只信模型写的顺序。
  for (const g of goals) {
    const deps = new Set(g.dependsOn);
    for (const id of g.issueIds) {
      const issue = issues.find(x => x.id === id);
      for (const dep of issue?.dependsOn ?? []) {
        const owner = goalOf.get(dep);
        if (owner && owner.id !== g.id) deps.add(owner.id);
      }
    }
    for (const dep of deps) if (!byId.has(dep)) throw new Error(`目标「${g.title}」依赖了不存在的目标 ${dep}`);
    g.dependsOn = [...deps].filter(id => id !== g.id);
  }
  const ordered: AnalysisGoal[] = [];
  const remaining = [...goals];
  while (remaining.length) {
    const index = remaining.findIndex(g => g.dependsOn.every(dep => ordered.some(x => x.id === dep)));
    if (index < 0) throw new Error("目标依赖存在循环，请重新分析");
    ordered.push(remaining.splice(index, 1)[0]);
  }
  ordered.forEach((g, index) => { g.order = index + 1; });

  const rawUnassigned = Array.isArray(input.unassigned) ? input.unassigned : [];
  const unassigned = new Map<number, { issueId: number; reason: string }>();
  for (const raw of rawUnassigned) {
    const u = raw as Record<string, unknown>;
    const keys = strings(u.issue_keys ?? (u.issue_key ? [u.issue_key] : []));
    for (const key of keys) {
      const issue = resolve(key);
      if (seen.has(issue.id)) throw new Error(`Issue ${issue.key} 同时位于目标和未归组列表`);
      seen.add(issue.id);
      unassigned.set(issue.id, { issueId: issue.id, reason: String(u.reason ?? "需要人工归组").trim() });
    }
  }
  for (const i of issues) if (!seen.has(i.id)) {
    unassigned.set(i.id, { issueId: i.id, reason: "本次分析未归组，需要人工确认" });
    seen.add(i.id);
  }
  const duplicates = (Array.isArray(input.duplicates) ? input.duplicates : []).map(raw => {
    const d = raw as Record<string, unknown>;
    return { issueIds: strings(d.issue_keys ?? d.keys).map(k => resolve(k).id), reason: String(d.reason ?? "可能重复").trim() };
  });
  return {
    summary: String(input.summary ?? "").trim(), goals: ordered,
    unassigned: [...unassigned.values()], duplicates, warnings,
  };
}
