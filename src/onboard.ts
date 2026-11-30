/**
 * 新项目自动接入（issue #11）：检查仓库，给出配置初稿。
 * 这里是不调模型的部分：识别技术栈、候选的安装 / 验证命令、受保护路径建议。
 * 试跑在 Work 里做（在工作项目录、写入隔离下执行）；项目知识初稿由负责人撰写。
 */
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

export interface OnboardCmd { cmd: string; why: string; kind: "install" | "check"; ok?: boolean; secs?: number; tail?: string; skipped?: string }
export interface OnboardItem { id: string; kind: "testCmd" | "ci" | "path" | "knowledge" | "previewCmd"; label: string; value: string; why: string; status: "pending" | "applied" | "ignored" }
export interface Onboard {
  id: string; projectId: string; at: string;
  status: "inspected" | "trying" | "tried" | "failed";
  stack: string[];
  /** 子项目（单仓库里前后端分开时） */
  parts: { dir: string; stack: string[] }[];
  commands: OnboardCmd[];
  items: OnboardItem[];
  problems: string[];
  ci: { workflows: boolean; lastConclusion: string | null } | null;
  error?: string;
}

const read = (f: string) => { try { return readFileSync(f, "utf8"); } catch { return ""; } };
const json = (f: string): any => { try { return JSON.parse(read(f)); } catch { return null; } };

/** 一个目录（仓库根或子项目）的技术栈和候选命令 */
export function detectDir(root: string, rel = ""): { stack: string[]; commands: OnboardCmd[] } {
  const d = join(root, rel);
  const at = (c: string) => (rel ? `cd ${rel} && ${c}` : c);
  const stack: string[] = [];
  const commands: OnboardCmd[] = [];
  const pkg = json(join(d, "package.json"));
  if (pkg) {
    const pm = existsSync(join(d, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(d, "yarn.lock")) ? "yarn" : existsSync(join(d, "bun.lockb")) || existsSync(join(d, "bun.lock")) ? "bun" : "npm";
    stack.push(`Node（${pm}）`);
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const [k, v] of [["vue", "Vue"], ["react", "React"], ["svelte", "Svelte"], ["next", "Next.js"], ["vite", "Vite"], ["typescript", "TypeScript"], ["@playwright/test", "Playwright"], ["vitest", "Vitest"], ["jest", "Jest"]]) if (deps?.[k]) stack.push(v);
    const install = { pnpm: "pnpm install --frozen-lockfile", yarn: "yarn install --frozen-lockfile", bun: "bun install --frozen-lockfile", npm: existsSync(join(d, "package-lock.json")) ? "npm ci --no-audit --no-fund" : "npm install --no-audit --no-fund" }[pm];
    commands.push({ cmd: at(install), why: `${pm} 安装依赖`, kind: "install" });
    const run = pm === "npm" ? "npm run" : `${pm} run`;
    const scripts = Object.keys(pkg.scripts ?? {});
    // 常见的验证脚本：有总的 verify / check 就只用它，否则逐个
    const total = scripts.find((s) => /^(verify|check|ci|validate)$/.test(s));
    const pick = total ? [total] : scripts.filter((s) => /^(lint|typecheck|type-check|tsc|test|test:unit|unit)$/.test(s));
    for (const s of pick) commands.push({ cmd: at(`${run} ${s}`), why: `package.json 里的 ${s} 脚本`, kind: "check" });
    for (const s of scripts.filter((x) => /^(smoke|e2e|test:e2e)$/.test(x))) commands.push({ cmd: at(`${run} ${s}`), why: `package.json 里的 ${s} 脚本（端到端，可能较慢）`, kind: "check" });
  }
  const py = read(join(d, "pyproject.toml"));
  if (py || existsSync(join(d, "requirements.txt"))) {
    const uv = existsSync(join(d, "uv.lock"));
    stack.push(uv ? "Python（uv）" : "Python");
    if (uv) commands.push({ cmd: at("uv sync"), why: "uv 安装依赖", kind: "install" });
    else if (existsSync(join(d, "requirements.txt"))) commands.push({ cmd: at("python3 -m pip install -r requirements.txt"), why: "pip 安装依赖", kind: "install" });
    const runner = uv ? "uv run " : "";
    if (/ruff/.test(py)) commands.push({ cmd: at(`${runner}ruff check .`), why: "pyproject 里配置了 ruff", kind: "check" });
    if (/pytest/.test(py) || existsSync(join(d, "tests"))) commands.push({ cmd: at(`${runner}pytest -q`), why: "pytest 测试", kind: "check" });
  }
  if (existsSync(join(d, "go.mod"))) { stack.push("Go"); commands.push({ cmd: at("go vet ./... && go test ./..."), why: "Go 测试", kind: "check" }); }
  if (existsSync(join(d, "Cargo.toml"))) { stack.push("Rust"); commands.push({ cmd: at("cargo test"), why: "Rust 测试", kind: "check" }); }
  return { stack, commands };
}

/** Makefile 里看起来是验证用的目标 */
export function makeTargets(root: string): string[] {
  const mk = read(join(root, "Makefile"));
  const all = [...new Set([...mk.matchAll(/^([a-zA-Z][\w-]*):/gm)].map((m) => m[1]).filter((t) => /^(lint|test|check|verify|typecheck|ci)([-_][\w-]+)?$/.test(t)))];
  // 有细分目标（test-backend）就不要总目标（test），免得同样的检查跑两遍；端到端放到最后
  const agg = (t: string) => !/[-_]/.test(t) && all.some((x) => x.startsWith(`${t}-`) || x.startsWith(`${t}_`));
  const e2e = (t: string) => /e2e|smoke/.test(t);
  return [...all.filter((t) => !agg(t) && !e2e(t)), ...all.filter((t) => !agg(t) && e2e(t))];
}

/** 受保护路径建议：仓库里实际存在的迁移、鉴权、支付、CI、基础设施目录 */
export function suggestPaths(files: string[]): { glob: string; why: string }[] {
  const dirs = new Set(files.flatMap((f) => f.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"))));
  const out: { glob: string; why: string }[] = [];
  const rules: [RegExp, string][] = [[/(^|\/)(migrations|alembic|db\/migrate)$/, "数据库迁移"], [/(^|\/)(auth|authn|authz|security)$/, "鉴权与权限"], [/(^|\/)(payment|payments|billing)$/, "支付与计费"], [/^\.github$/, "CI 配置"], [/(^|\/)(infra|terraform|k8s|deploy|helm)$/, "基础设施与部署"]];
  for (const d of [...dirs].sort()) for (const [re, why] of rules) if (re.test(d) && !out.some((o) => d.startsWith(o.glob.replace(/\/\*\*$/, "") + "/"))) out.push({ glob: `${d}/**`, why: `${why}（${d}）` });
  return out.slice(0, 12);
}

/** 静态检查整个仓库：根目录 + 一层子目录里的子项目 */
export function inspectDir(root: string): Pick<Onboard, "stack" | "parts" | "commands" | "problems"> & { files: string[]; paths: { glob: string; why: string }[] } {
  let files: string[] = [];
  try { files = execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n").filter(Boolean); } catch { /* 不是 git 目录 */ }
  const top = detectDir(root);
  const parts: { dir: string; stack: string[] }[] = [];
  const commands = [...top.commands];
  const subdirs = [...new Set(files.filter((f) => /^[^/]+\/(package\.json|pyproject\.toml|go\.mod|Cargo\.toml|requirements\.txt)$/.test(f)).map((f) => f.split("/")[0]))];
  for (const sd of subdirs) {
    const r = detectDir(root, sd);
    if (!r.stack.length) continue;
    parts.push({ dir: sd, stack: r.stack });
    commands.push(...r.commands);
  }
  // Makefile 里有现成的验证目标：优先用它（项目自己定义的验证方式最可靠），安装命令仍然保留
  const mt = makeTargets(root);
  const checks = mt.length ? [{ cmd: `make ${mt.join(" ")}`, why: `Makefile 里的验证目标：${mt.join("、")}`, kind: "check" as const }] : commands.filter((c) => c.kind === "check");
  const problems: string[] = [];
  if (!files.length) problems.push("仓库里没有任何文件，或者不是 git 仓库");
  if (!checks.length) problems.push("没有找到测试或检查命令：Hub 只能靠模型验收，没有不花钱的门禁");
  if (!files.some((f) => /^readme/i.test(f))) problems.push("没有 README：智能体只能靠读代码理解项目");
  if (!files.some((f) => /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z]+$|_test\.(go|py)$/.test(f))) problems.push("没有找到测试文件");
  return { stack: [...new Set([...top.stack, ...parts.flatMap((p) => p.stack.map((s) => `${p.dir}: ${s}`))])], parts, commands: [...commands.filter((c) => c.kind === "install"), ...checks], problems, files, paths: suggestPaths(files) };
}
