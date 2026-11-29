/** 分支上已经有打开的 PR（智能体自己用 gh 开过）：开 PR 时接管那条，而不是一直 422 失败 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { GitHub } from "../src/github.ts";

test("创建 PR 遇到「已存在」：查出同分支打开的 PR 并接管", async () => {
  const seen: string[] = [];
  const srv = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    if (req.method === "POST" && req.url === "/repos/x/y/pulls") { res.statusCode = 422; return res.end(JSON.stringify({ message: "Validation Failed", errors: [{ message: "A pull request already exists for x:agent/s-1." }] })); }
    if (req.method === "GET" && req.url?.startsWith("/repos/x/y/pulls?")) return res.end(JSON.stringify([{ number: 95 }]));
    res.statusCode = 404; res.end("{}");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const gh = new GitHub(() => "tok", `http://127.0.0.1:${(srv.address() as { port: number }).port}`);
  const r = await gh.createPR("x/y", { title: "t", head: "agent/s-1", base: "main", body: "" });
  srv.close();
  assert.deepEqual(r, { number: 95, adopted: true });
  assert.ok(seen.some((s) => s.includes("head=x%3Aagent%2Fs-1")));
});

test("其他 422（比如没有差异）照常报错", async () => {
  const srv = createServer((_req, res) => { res.statusCode = 422; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ message: "Validation Failed", errors: [{ message: "No commits between main and agent/s-1" }] })); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const gh = new GitHub(() => "tok", `http://127.0.0.1:${(srv.address() as { port: number }).port}`);
  await assert.rejects(gh.createPR("x/y", { title: "t", head: "agent/s-1", base: "main", body: "" }), /422/);
  srv.close();
});
