/**
 * 研发角色路由：一张单交给一个开发智能体（developer）做完；按工作项的标签和内容判断属于哪一块，挂对应的技能。
 */
import type { Store } from "./db.ts";

export const DEV_ROLES = ["frontend-dev", "backend-dev", "devops", "developer"] as const;

const RULES: { role: string; label: RegExp; text: RegExp }[] = [
  { role: "devops", label: /^(devops|ci|infra|deploy|部署|运维)$/i, text: /\bCI\b|流水线|部署|发布|docker|k8s|kubernetes|helm|监控|告警|infra|workflow|nginx|证书/i },
  { role: "frontend-dev", label: /^(frontend|fe|ui|前端|页面|样式)$/i, text: /前端|页面|首页|组件|样式|css|布局|导航|按钮|表单|移动端|响应式|react|vue|交互|看板|弹窗|抽屉|首屏|LCP/i },
  { role: "backend-dev", label: /^(backend|be|api|后端|接口|数据库)$/i, text: /后端|接口|\bAPI\b|数据库|迁移|SQL|服务端|队列|调度|重试|鉴权|权限|缓存|定时任务|webhook|同步|导入|导出|性能/i },
];

/**
 * 工作项属于哪一块（前端 / 后端 / 运维）：先看标签，再看标题和描述；都没命中返回 null。
 * 单会话流程里只用它挂技能和判断要不要做页面验收，不再按它派给不同的智能体
 */
export function devArea(issue: { title: string; description?: string; labels?: string[] }): string | null {
  const labels = issue.labels ?? [];
  for (const r of RULES) if (labels.some((l) => r.label.test(l))) return r.role;
  const text = `${issue.title}\n${issue.description ?? ""}`;
  for (const r of RULES) if (r.text.test(text)) return r.role;
  return null;
}
/** 每一块额外挂给开发智能体的技能（正文常驻） */
export const AREA_SKILLS: Record<string, string[]> = {
  "frontend-dev": ["frontend-dev", "ui-visual-design"],
  "backend-dev": ["backend-dev"],
  devops: ["devops-release"],
};

/**
 * 选实现角色：一张单由一个开发智能体（developer）做完，按内容挂对应的技能（见 AREA_SKILLS）。
 * developer 不存在时（被删除或改名）退回按内容选旧的分角色，再退回调用方给的兜底
 */
export function pickDevRole(store: Store, issue: { title: string; description?: string; labels?: string[] }, fallback: string | null = null): string | null {
  const exists = (n: string) => !!store.getAgent(n);
  if (exists("developer")) return "developer";
  const area = devArea(issue);
  if (area && exists(area)) return area;
  return DEV_ROLES.find(exists) ?? fallback;
}

/** 哨兵改派：只有一个开发智能体时没有可换的，返回自己（调用方改为重启）；还在用旧的分角色时换一个能干同类活的 */
export function pickReassignTarget(store: Store, current: string, issue?: { title: string; description?: string; labels?: string[] }): string {
  if (current === "developer") return current;
  const exists = (n: string) => n !== current && !!store.getAgent(n);
  const preferred = issue ? pickDevRole(store, issue) : null;
  if (preferred && exists(preferred)) return preferred;
  for (const n of ["developer", ...DEV_ROLES, "orchestrator"]) if (exists(n)) return n;
  return current;
}
