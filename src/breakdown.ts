/**
 * 目标拆单（docs/goal-breakdown-design.md）：把一个目标拆成能并行、能独立验证的工作项。
 * 这里是不依赖 Hub 状态的部分：给拆单会话的提示、解析它交回的计划、按规则校验、算出哪些单能同时开始、
 * 把一项计划写成工作项描述。调用模型、读仓库、重拆的循环在 Work.breakdown。
 */

export type CheckKind = "cmd" | "test" | "page" | "judge";
export const CHECK_LABEL: Record<CheckKind, string> = { cmd: "命令", test: "测试", page: "页面操作", judge: "评审判断" };

export interface PlanCriterion {
  text: string;
  check: CheckKind;
  /** 命令本身 / 测试名（文件::用例）/ 页面操作步骤 / 评审要看什么 */
  how: string;
}
export interface PlanScope {
  /** 会改的已有文件或目录 */
  modify: string[];
  /** 会新增的文件 */
  add: string[];
  /** 明确不动的部分（给开发和评审看的说明，不参与校验） */
  keep: string[];
}
export interface PlanItem {
  title: string;
  /** 一句话：这张单交付什么 */
  goal: string;
  /** 补充说明（背景、做法上的约束），可为空 */
  notes: string;
  scope: PlanScope;
  criteria: PlanCriterion[];
  /** 预计改动行数（不含测试与生成文件） */
  size: number;
  /** 依赖计划里的第几项（从 1 开始） */
  dependsOn: number[];
}

/** 单张单的预计改动上限（行，不含测试和生成文件） */
export const MAX_ITEM_LINES = 400;
/** 一次计划最多多少张单：再多就该先把目标拆成几个阶段 */
export const MAX_ITEMS = 12;

const MARK = "【目标拆单】";
export const isBreakdownPrompt = (text: string) => text.startsWith(MARK);

export function breakdownPrompt(o: { project: string; repo: string; dir: string; base: string; goal: string; knowledge?: string; testCmd?: string }): string {
  return [
    `${MARK}把下面这个目标拆成项目「${o.project}」（仓库 ${o.repo}，基线分支 ${o.base}）的工作项。`,
    `代码在 ${o.dir}（已同步到最新的 ${o.base}）。先读代码再拆：看清楚这个目标要动哪些模块、哪些文件，已有的接口、数据结构、测试放在哪、怎么写。**只读，不要修改任何文件，不要运行安装、构建或测试命令。**`,
    `## 目标\n${o.goal}`,
    o.knowledge ? `## 项目知识\n${o.knowledge}` : "",
    o.testCmd ? `## 项目的验证命令\n\`${o.testCmd}\`（合并前 Hub 会在每张单的工作目录里跑它；你写的「测试」类检查要能被它跑到）` : "",
    [
      "## 拆分规则",
      "1. 按能独立交付的结果拆，不按层拆：一个功能前后端一起改，做成一张单，不要拆成「后端接口」「前端页面」两张。",
      "2. 好几张单都要用的底层改动（接口定义、数据结构、数据库迁移、公共组件），先单独拆成一张基础单，其他单依赖它。",
      "3. 没有依赖关系的单（会同时开发），「会改」和「新增」的文件不能重叠。重叠就二选一：合成一张，或者加依赖排先后。",
      `4. 每张单预计改动不超过 ${MAX_ITEM_LINES} 行（不含测试和生成文件），一个开发会话两小时内能做完；超过就继续拆。`,
      "5. 目标本身很小、一张单能做完的，就只出一张，不要为拆而拆。",
      `6. 最多 ${MAX_ITEMS} 张。目标更大时，只拆第一阶段，在最后一张的 notes 里写明后续阶段要做什么。`,
      "7. 每条验收标准都写检查方式，只有四种，优先用前两种（能自动跑、不花钱）：",
      "   - cmd：一条 shell 命令，在工作项目录里执行，退出码 0 为通过。how 写命令本身。",
      "   - test：开发要写的测试。how 写测试文件路径和用例名（如 backend/tests/test_x.py::test_y），这个文件要列在 scope.add 或 scope.modify 里。",
      "   - page：只有界面上才能看到的行为。how 写操作步骤和期望看到的结果。",
      "   - judge：确实没法用代码判断的（如样式是否和现有页面一致）。how 写评审要看什么。",
      "8. 文件路径写相对仓库根目录的路径，要能在仓库里找到（新增的放 add）。",
    ].join("\n"),
    [
      "## 输出",
      "最后输出一个 ```json 代码块，格式：",
      '{"items":[{"title":"…","goal":"一句话说明交付什么","notes":"可为空","scope":{"modify":["路径"],"add":["路径"],"keep":["不动的部分"]},"criteria":[{"text":"标准","check":"cmd|test|page|judge","how":"…"}],"size":200,"depends_on":[1]}]}',
      "depends_on 写依赖计划里的第几项（从 1 开始，只能依赖排在前面的项）。",
    ].join("\n"),
  ].filter(Boolean).join("\n\n");
}

/** 校验不过时让它重拆：带上上次的计划和问题 */
export function retryPrompt(prev: string, errors: string[]): string {
  return [
    `${MARK}你上次交回的拆分计划没有通过 Hub 的检查，请修正后重新输出完整的计划（同样的 json 格式）。`,
    `## 问题\n${errors.map((e) => `- ${e}`).join("\n")}`,
    `## 上次的计划\n\`\`\`json\n${prev.slice(0, 20000)}\n\`\`\``,
  ].join("\n\n");
}

const strs = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x ?? "").trim()).filter(Boolean) : []);
const normPath = (p: string) => p.replace(/^\.\//, "").replace(/\/+$/, "");

/** 取最后一个 ```json 代码块（没有代码块时找最外层的 {…}），解析成计划；格式不对返回 null */
export function parsePlan(text: string): { items: PlanItem[]; raw: string } | null {
  const raw = [...text.matchAll(/```json\s*([\s\S]*?)```/g)].at(-1)?.[1] ?? /\{[\s\S]*\}/.exec(text)?.[0];
  if (!raw) return null;
  let obj: { items?: unknown };
  try { obj = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(obj?.items)) return null;
  const items = (obj.items as Record<string, any>[]).map((x): PlanItem => ({
    title: String(x?.title ?? "").trim(),
    goal: String(x?.goal ?? "").trim(),
    notes: String(x?.notes ?? "").trim(),
    scope: { modify: strs(x?.scope?.modify).map(normPath), add: strs(x?.scope?.add).map(normPath), keep: strs(x?.scope?.keep) },
    criteria: (Array.isArray(x?.criteria) ? x.criteria : []).map((c: Record<string, unknown>) => ({
      text: String(c?.text ?? "").trim(),
      check: (["cmd", "test", "page", "judge"].includes(String(c?.check)) ? String(c.check) : "") as CheckKind,
      how: String(c?.how ?? "").trim(),
    })),
    size: Math.max(0, Math.round(Number(x?.size) || 0)),
    dependsOn: [...new Set((Array.isArray(x?.depends_on) ? x.depends_on : Array.isArray(x?.dependsOn) ? x.dependsOn : []).map(Number).filter((n: number) => Number.isInteger(n)))] as number[],
  }));
  return { items, raw };
}

/** 两个路径是否指向重叠的范围（同一个文件，或其中一个是另一个所在的目录） */
const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** 每一项依赖的所有前置项（含间接依赖），序号从 1 开始 */
function ancestors(items: PlanItem[]): Set<number>[] {
  const memo: (Set<number> | null)[] = items.map(() => null);
  const visit = (n: number, seen: Set<number>): Set<number> => {
    if (memo[n - 1]) return memo[n - 1]!;
    const out = new Set<number>();
    for (const d of items[n - 1]?.dependsOn ?? []) {
      if (d < 1 || d > items.length || seen.has(d)) continue;
      out.add(d);
      for (const x of visit(d, new Set([...seen, d]))) out.add(x);
    }
    memo[n - 1] = out;
    return out;
  };
  return items.map((_, k) => visit(k + 1, new Set([k + 1])));
}

export interface PlanCheck {
  /** 不通过，需要重拆的问题 */
  errors: string[];
  /** 只提示的问题，按项（从 1 开始）记 */
  warnings: Record<number, string[]>;
}

/**
 * 按规则校验拆分计划（不调模型）。exists 判断路径在仓库里是否存在；不传则不查文件存在性。
 */
export function validatePlan(items: PlanItem[], exists?: (path: string) => boolean): PlanCheck {
  const errors: string[] = [];
  const warnings: Record<number, string[]> = {};
  const warn = (n: number, w: string) => (warnings[n] ??= []).push(w);
  if (!items.length) return { errors: ["计划是空的"], warnings };
  if (items.length > MAX_ITEMS) errors.push(`拆了 ${items.length} 张，超过上限 ${MAX_ITEMS} 张：只拆第一阶段，后续阶段写进最后一张的 notes`);
  items.forEach((x, k) => {
    const n = k + 1, name = `第 ${n} 项「${x.title || "（无标题）"}」`;
    if (!x.title) errors.push(`第 ${n} 项没有标题`);
    if (!x.criteria.length) errors.push(`${name} 没有验收标准`);
    for (const d of x.dependsOn) if (d < 1 || d >= n) errors.push(`${name} 依赖第 ${d} 项：只能依赖排在它前面的项`);
    if (x.size > MAX_ITEM_LINES) errors.push(`${name} 预计改动 ${x.size} 行，超过上限 ${MAX_ITEM_LINES} 行，继续拆`);
    if (!x.size) warn(n, "没有写预计改动行数");
    if (!x.scope.modify.length && !x.scope.add.length) errors.push(`${name} 没有写会改或新增哪些文件`);
    const files = [...x.scope.modify, ...x.scope.add];
    x.criteria.forEach((c, j) => {
      const cn = `${name} 的第 ${j + 1} 条验收标准`;
      if (!c.text) errors.push(`${cn} 是空的`);
      if (!c.check) errors.push(`${cn}（${c.text.slice(0, 40)}）没有写检查方式（cmd / test / page / judge）`);
      else if (!c.how) errors.push(`${cn}（${c.text.slice(0, 40)}）检查方式是 ${c.check}，但没有写具体怎么检查`);
      else if (c.check === "test") {
        const file = normPath(c.how.split("::")[0].trim());
        if (!files.some((f) => overlaps(f, file))) errors.push(`${cn} 要写的测试 ${file} 不在这张单的会改或新增文件里`);
      }
    });
    if (exists) for (const f of x.scope.modify) if (!exists(f)) warn(n, `会改的 ${f} 在仓库里不存在（是新文件的话应放在新增里）`);
  });
  // 没有依赖关系（直接或间接）的两张单会同时开发：改动的文件不能重叠
  const anc = ancestors(items);
  for (let a = 0; a < items.length; a++) for (let b = a + 1; b < items.length; b++) {
    if (anc[b].has(a + 1) || anc[a].has(b + 1)) continue;
    const fa = [...items[a].scope.modify, ...items[a].scope.add], fb = [...items[b].scope.modify, ...items[b].scope.add];
    const both = fa.filter((x) => fb.some((y) => overlaps(x, y)));
    if (both.length) errors.push(`第 ${a + 1} 项和第 ${b + 1} 项会同时开发，但都要改 ${both.slice(0, 4).join("、")}：合成一张，或者让第 ${b + 1} 项依赖第 ${a + 1} 项`);
  }
  return { errors, warnings };
}

/** 按依赖分批：同一批的单会同时开始。返回每批的序号（从 1 开始） */
export function planLayers(items: { dependsOn: number[] }[]): number[][] {
  const depth: number[] = [];
  items.forEach((x, k) => { depth[k] = Math.max(0, ...x.dependsOn.filter((d) => d >= 1 && d <= k).map((d) => depth[d - 1] + 1)); });
  const out: number[][] = [];
  depth.forEach((d, k) => (out[d] ??= []).push(k + 1));
  return out.filter(Boolean);
}

/** 一项计划写成工作项描述：开发会话、检查、评审都读它。「## 验收标准」下的列表项会被当成验收标准逐条验 */
export function planDescription(x: PlanItem): string {
  const list = (xs: string[]) => xs.map((f) => `- \`${f}\``).join("\n");
  return [
    x.goal,
    x.notes ? `\n${x.notes}` : "",
    "\n## 范围",
    x.scope.modify.length ? `会改：\n${list(x.scope.modify)}` : "",
    x.scope.add.length ? `新增：\n${list(x.scope.add)}` : "",
    x.scope.keep.length ? `不动：${x.scope.keep.join("；")}` : "",
    "只改上面列出的文件；确实需要改别的文件时，在汇报里说明改了什么、为什么。",
    "\n## 验收标准",
    ...x.criteria.map((c) => `- ${c.text}（检查：${CHECK_LABEL[c.check]}${c.how ? ` · ${c.how}` : ""}）`),
  ].filter(Boolean).join("\n").trim();
}

/** 一条验收标准最近一次的检查结果（下标与工作项的 checks 对应） */
export interface CheckResult {
  status: "pass" | "fail" | "pending";
  /** 依据：命令输出、测试位置、评审理由、验收记录编号 */
  note: string;
  at: string;
  /** 由谁给出：Hub 跑命令 / Hub 核对测试 / 独立评审 / 页面验收 */
  by: "cmd" | "test" | "review" | "page";
}

/** 测试类检查的 how：「文件::用例」或「文件::类::用例」，只有文件时用例为空 */
export function testRef(how: string): { file: string; name: string } {
  const [file, ...rest] = how.split("::").map((x) => x.trim());
  return { file: normPath(file ?? ""), name: (rest.at(-1) ?? "").replace(/\(.*\)$/, "").trim() };
}

/** 独立评审逐条给出的结论：「标准 N：通过 / 不通过 — 理由」 */
export function parseJudgements(text: string): Map<number, { pass: boolean; why: string }> {
  const out = new Map<number, { pass: boolean; why: string }>();
  for (const m of text.matchAll(/标准\s*(\d+)\s*[:：]\s*(通过|不通过)\s*[—\-–:：]*\s*(.*)/g)) out.set(Number(m[1]), { pass: m[2] === "通过", why: m[3].trim().slice(0, 500) });
  return out;
}
