// Read-only view helpers for the project blueprint. No RPC or lifecycle writes.
export function analysisTree(goal, issues) {
  const byId = new Map(issues.map(i => [i.id, i]));
  const selected = goal.issueIds.map(id => byId.get(id)).filter(Boolean);
  const selectedIds = new Set(selected.map(i => i.id));
  const children = new Map();
  const roots = [];
  for (const issue of selected) {
    if (issue.parentId != null && selectedIds.has(issue.parentId)) {
      const list = children.get(issue.parentId) ?? [];
      list.push(issue); children.set(issue.parentId, list);
    } else roots.push(issue);
  }
  const out = [], visited = new Set();
  const visit = (issue, depth, path) => {
    if (path.has(issue.id) || visited.has(issue.id)) return;
    path.add(issue.id); visited.add(issue.id);
    out.push({ issue, depth });
    for (const child of children.get(issue.id) ?? []) visit(child, depth + 1, new Set(path));
  };
  for (const root of roots) visit(root, 0, new Set());
  // Corrupt legacy parent cycles still show every card once.
  for (const issue of selected) if (!visited.has(issue.id)) visit(issue, 0, new Set());
  return out;
}

export function analysisStats(analysis, issues) {
  const byId = new Map(issues.map(i => [i.id, i]));
  const ids = new Set([
    ...analysis.goals.flatMap(g => g.issueIds),
    ...(analysis.unassigned ?? []).map(x => x.issueId),
  ]);
  const selected = [...ids].map(id => byId.get(id)).filter(Boolean);
  return {
    goals: analysis.goals.length,
    issues: selected.length,
    done: selected.filter(i => i.status === 'done' || i.pr?.state === 'merged' || i.leadAccepted).length,
  };
}
