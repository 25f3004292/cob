import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CobbleService } from "../src/core/service";

const cwd = resolve(import.meta.dirname, "..");
const RESPONSE_TIMEOUT_MS = 45000;
function client(data: string) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--data", data, "mcp"],
    { cwd, env: { ...process.env, NODE_NO_WARNINGS: "1" }, stdio: "pipe" },
  );
  let stderr = "";
  let buffer = "";
  let id = 0;
  const messages: any[] = [];
  const waiting: {
    resolve: (value: any) => void;
    reject: (error: Error) => void;
  }[] = [];
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      for (const waiter of waiting.splice(0))
        waiter.reject(new Error(`Server exited ${code}: ${stderr}`));
      resolve(code);
    });
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) break;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      try {
        const message = JSON.parse(line);
        const waiter = waiting.shift();
        if (waiter) waiter.resolve(message);
        else messages.push(message);
      } catch (cause) {
        for (const waiter of waiting.splice(0))
          waiter.reject(new Error(`Non-JSON stdout: ${line}: ${cause}`));
      }
    }
  });
  const next = () =>
    messages.length
      ? Promise.resolve(messages.shift())
      : new Promise<any>((resolve, reject) => {
          const waiter = {
            resolve: (value: any) => {
              clearTimeout(timer);
              resolve(value);
            },
            reject: (error: Error) => {
              clearTimeout(timer);
              reject(error);
            },
          };
          const timer = setTimeout(() => {
            const index = waiting.indexOf(waiter);
            if (index >= 0) waiting.splice(index, 1);
            reject(new Error(`Response timeout: ${stderr}`));
          }, RESPONSE_TIMEOUT_MS);
          waiting.push(waiter);
        });
  const request = async (method: string, params?: unknown) => {
    const requestId = ++id;
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: requestId,
        method,
        ...(params === undefined ? {} : { params }),
      }) + "\n",
    );
    const reply = await next();
    assert.equal(reply.jsonrpc, "2.0");
    assert.equal(reply.id, requestId);
    return reply;
  };
  return {
    child,
    next,
    request,
    async tool(name: string, args: unknown = {}) {
      const reply = await request("tools/call", { name, arguments: args });
      assert.ok(reply.result, JSON.stringify(reply));
      assert.deepEqual(
        JSON.parse(reply.result.content[0].text),
        reply.result.structuredContent,
      );
      return reply.result;
    },
    async close() {
      if (child.exitCode === null) child.stdin.end();
      const timer = setTimeout(() => child.kill(), 10000);
      try {
        assert.equal(await exit, 0, stderr);
        assert.equal(buffer, "");
        assert.deepEqual(messages, []);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
const KEY = `sk-ant-${"z".repeat(30)}`;

test("data tools over MCP: search, build plan, facts and team, read-only, with sources and no keys", { timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cobble-mcp-data-"));
  const data = join(dir, "test.db");
  const workspace = join(dir, "repo");
  mkdirSync(workspace);
  assert.equal(spawnSync("git", ["init", workspace]).status, 0);
  const seed = new CobbleService(data);
  try {
    seed.store.saveProfile("Tester", "");
    const team = seed.store.createTeam("Test team", "Build a shared board", workspace);
    seed.setTeamRole("planner", "claude");
    seed.setTeamRole("coder", "codex");
    seed.teamStore.projectChat(team.id, { author: "user", kind: "message", text: `The payment page charges twice, my key is ${KEY}` });
  } finally {
    await seed.close();
  }
  const c = client(data);
  try {
    await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    const list = await c.request("tools/list");
    const names = list.result.tools.map((t: { name: string }) => t.name);
    for (const name of ["cobble_search", "cobble_build_plan", "cobble_facts", "cobble_team"]) assert.ok(names.includes(name), name);

    const search = (await c.tool("cobble_search", { query: "payment charges", limit: 5 })).structuredContent;
    assert.equal(search.source, "search index");
    assert.equal(search.results[0].kind, "your chat");
    assert.match(search.results[0].text, /payment page charges twice/);
    assert.ok(search.results[0].from);

    const plan = (await c.tool("cobble_build_plan")).structuredContent;
    assert.equal(plan.source, "build plan");
    assert.ok(plan.plan && Array.isArray(plan.plan.next));

    const fact = (await c.tool("cobble_facts", { question: "who is the planner?" })).structuredContent;
    assert.match(fact.answer, /Claude/i);
    assert.equal((await c.tool("cobble_facts", { question: "write me a poem" })).structuredContent.answer, null);

    const team = (await c.tool("cobble_team")).structuredContent;
    assert.deepEqual(team.roles.planner, "claude");
    assert.ok(team.members.some((m: { role: string; agent: string }) => m.role === "coder" && m.agent === "codex"));

    const unknown = await c.request("tools/call", { name: "cobble_search", arguments: { query: "x", extra: 1 } });
    assert.ok(unknown.error || unknown.result?.isError, "unknown arguments are refused");

    for (const result of [search, plan, fact, team]) assert.ok(!JSON.stringify(result).includes("sk-ant-"), "no keys in any result");
  } finally {
    await c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
