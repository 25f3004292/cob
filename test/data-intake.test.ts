import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { addSource, listSources } from "../src/core/data-sources/registry";
import { datasets } from "../src/core/data-sources/datasets";
import { INTAKE_LIMITS, syncSource, toRows } from "../src/core/data-sources/intake";
import { startPushServer } from "../src/core/data-sources/push";
import { CobbleService } from "../src/core/service";

function db() {
  const store = new Store(":memory:");
  new TeamStore(store);
  return store;
}
const rowsOf = (store: Store, name: string) =>
  (store.db.prepare("SELECT data, source_ref FROM v_dataset_rows WHERE dataset=? ORDER BY data").all(name) as { data: string; source_ref: string }[]).map((r) => ({
    ...JSON.parse(r.data),
    _ref: r.source_ref,
  }));

const FAKE_MCP = `
let buffer = "";
const hang = process.argv.includes("--hang");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined || hang) continue;
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
    if (msg.method === "initialize") reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "scraper", version: "1" } });
    else if (msg.method === "tools/list") reply({ tools: [{ name: "list_items", description: "Scraped items", annotations: { readOnlyHint: true } }, { name: "delete_all", description: "Deletes" }] });
    else if (msg.method === "tools/call") reply({ content: [{ type: "text", text: JSON.stringify({ items: [{ title: "Lamp", price: 12 }, { title: "Desk", price: 80 }] }) }] });
  }
});
`;

test("turning fetched content into rows", () => {
  assert.deepEqual(toRows({ items: [{ a: 1 }] }), [{ a: 1 }]);
  assert.deepEqual(toRows('{"a":1}\n{"a":2}'), [{ a: 1 }, { a: 2 }]);
  assert.deepEqual(toRows([1, 2]), [{ value: 1 }, { value: 2 }]);
  assert.deepEqual(toRows("plain notes"), [{ text: "plain notes" }]);
});

test("a data collector over MCP: tools listed, the chosen one called, rows stored with provenance; a hung server is stopped", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cobble-mcp-src-"));
  const store = db();
  const saved = INTAKE_LIMITS.callMs;
  try {
    writeFileSync(join(dir, "scraper.mjs"), FAKE_MCP);
    const first = addSource(store.db, "t", "scraper", "mcp", { command: "node", args: [join(dir, "scraper.mjs")] });
    const discover = await syncSource(store.db, "t", first, { cwd: dir });
    assert.match(discover.note, /connected; tools: list_items, delete_all\. Choose which to call\./);
    const chosen = addSource(store.db, "t", "items", "mcp", { command: "node", args: [join(dir, "scraper.mjs")], tools: ["list_items"] });
    const result = await syncSource(store.db, "t", chosen, { cwd: dir });
    assert.deepEqual([result.added, result.note], [2, "called list_items"]);
    assert.deepEqual(rowsOf(store, "items").map((r) => [r.title, r._ref]), [["Desk", "mcp:list_items"], ["Lamp", "mcp:list_items"]]);
    assert.equal(listSources(store.db, "t").find((s) => s.name === "items")!.status, "ok");
    INTAKE_LIMITS.callMs = 1_500;
    const hung = addSource(store.db, "t", "hung", "mcp", { command: "node", args: [join(dir, "scraper.mjs"), "--hang"] });
    await assert.rejects(syncSource(store.db, "t", hung, { cwd: dir }), /did not answer initialize/);
    assert.equal(listSources(store.db, "t").find((s) => s.name === "hung")!.status, "error");
  } finally {
    INTAKE_LIMITS.callMs = saved;
    store.db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});

test("an MCP data collector over http", async () => {
  const store = db();
  try {
    const fakeFetch: typeof fetch = async (_url, init) => {
      const msg = JSON.parse(String(init!.body));
      const result =
        msg.method === "tools/list"
          ? { tools: [{ name: "latest" }] }
          : msg.method === "tools/call"
            ? { structuredContent: { rows: [{ city: "Pune" }] }, content: [] }
            : {};
      const body = msg.id === undefined ? "" : `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`;
      return new Response(body, { status: 200, headers: { "mcp-session-id": "s1" } });
    };
    const source = addSource(store.db, "t", "web", "mcp", { url: "https://collector.example.com/mcp", tools: ["latest"] });
    const r = await syncSource(store.db, "t", source, { cwd: ".", fetch: fakeFetch });
    assert.equal(r.added, 1);
    assert.equal(rowsOf(store, "web")[0].city, "Pune");
  } finally {
    store.db.close();
  }
});

test("an API source: JSON pages followed, CSV read, headers from environment variables, errors recorded", async () => {
  const store = db();
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.url} ${req.headers["x-api-key"] ?? ""}`);
    if (req.url === "/orders?page=1") return res.end(JSON.stringify({ data: [{ id: 1 }], next: "/orders?page=2" }));
    if (req.url === "/orders?page=2") return res.end(JSON.stringify({ data: [{ id: 2 }], next: null }));
    if (req.url === "/list.csv") {
      res.setHeader("Content-Type", "text/csv");
      return res.end("name,qty\nbolt,4\n");
    }
    res.statusCode = 500;
    res.end("down");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  try {
    const orders = addSource(store.db, "t", "orders", "api", { url: `http://127.0.0.1:${port}/orders?page=1`, headers: { "X-Api-Key": "ORDERS_KEY" } });
    await assert.rejects(syncSource(store.db, "t", orders, { cwd: ".", env: {} }), /ORDERS_KEY .* is not set/);
    const r = await syncSource(store.db, "t", orders, { cwd: ".", env: { ORDERS_KEY: "k-123" } });
    assert.deepEqual([r.added, r.note], [2, "2 pages"]);
    assert.ok(seen.includes("/orders?page=2 k-123"), "the header filled from the environment, the next page followed");
    const csv = addSource(store.db, "t", "parts", "api", { url: `http://127.0.0.1:${port}/list.csv` });
    await syncSource(store.db, "t", csv, { cwd: "." });
    assert.equal(rowsOf(store, "parts")[0].name, "bolt");
    const down = addSource(store.db, "t", "down", "api", { url: `http://127.0.0.1:${port}/x` });
    await assert.rejects(syncSource(store.db, "t", down, { cwd: "." }), /answered 500/);
    assert.match(listSources(store.db, "t").find((s) => s.name === "down")!.lastError!, /answered 500/);
  } finally {
    server.close();
    store.db.close();
  }
});

test("a folder source: read once, only changes read again, removed files dropped, broken files reported", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cobble-folder-"));
  const store = db();
  try {
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "orders.csv"), "id,total\n1,10\n2,20\n");
    writeFileSync(join(dir, "sub", "notes.md"), "# Notes\nSupplier changed.");
    writeFileSync(join(dir, "broken.json"), "{ not json");
    const source = addSource(store.db, "t", "exports", "files", { folder: dir });
    const first = await syncSource(store.db, "t", source, { cwd: "." });
    assert.equal(first.added, 3, "2 CSV rows and 1 note");
    assert.match(first.note, /could not read broken\.json/);
    assert.match(first.note, /broken\.json \(not valid JSON\)/);
    const second = await syncSource(store.db, "t", source, { cwd: "." });
    assert.equal(second.added, 0, "nothing new");
    writeFileSync(join(dir, "orders.csv"), "id,total\n1,10\n2,25\n");
    const later = new Date(Date.now() + 5000);
    utimesSync(join(dir, "orders.csv"), later, later);
    unlinkSync(join(dir, "sub", "notes.md"));
    const third = await syncSource(store.db, "t", source, { cwd: "." });
    assert.match(third.note, /^1 new or changed file, 1 removed/);
    const rows = rowsOf(store, "exports");
    assert.deepEqual(rows.map((r) => r.total).filter(Boolean).sort(), ["10", "25"], "the changed file replaced its old rows");
    assert.ok(!rows.some((r) => r.file === "sub/notes.md"), "the removed file's rows are gone");
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("push from the data collector: only with the token, only from this computer", async () => {
  const received: { name: string; rows: unknown[] }[] = [];
  await assert.rejects(startPushServer({ receive: () => ({ added: 0, duplicates: 0 }) }, { token: "short" }), /COBBLE_PUSH_TOKEN/);
  const token = "t".repeat(32);
  const { server, port } = await startPushServer({ receive: (name, rows) => (received.push({ name, rows }), { added: rows.length, duplicates: 0 }) }, { token });
  try {
    const url = `http://127.0.0.1:${port}/data/scraper`;
    assert.equal((await fetch(url, { method: "POST", body: "[]" })).status, 401);
    assert.equal((await fetch(url, { method: "POST", headers: { Authorization: "Bearer wrong" }, body: "[]" })).status, 401);
    const ok = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify([{ title: "Lamp" }, { title: "Desk" }]) });
    assert.deepEqual(await ok.json(), { source: "scraper", added: 2, duplicates: 0 });
    const csv = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/csv" }, body: "a,b\n1,2\n" });
    assert.equal(csv.status, 200);
    assert.deepEqual(received[1]!.rows, [{ a: "1", b: "2" }]);
    assert.equal((await fetch(`http://127.0.0.1:${port}/other`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "[]" })).status, 404);
  } finally {
    server.close();
  }
});

test("pushed rows land in a named source created on first use; the CLI path does the same", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-push-svc-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    assert.deepEqual(service.receiveData(team.id, "scraper", [{ title: "Lamp" }, { title: "Lamp" }]), { added: 1, duplicates: 1 });
    assert.equal(listSources(service.store.db, team.id)[0]!.kind, "manual");
    assert.equal(datasets(service.store.db, team.id)[0]!.name, "scraper");
    const port = await service.startDataPush({ token: "p".repeat(32), port: 0 });
    assert.ok(port && port > 0);
    const res = await fetch(`http://127.0.0.1:${port}/data/scraper`, { method: "POST", headers: { Authorization: `Bearer ${"p".repeat(32)}` }, body: JSON.stringify([{ title: "Desk" }]) });
    assert.deepEqual(await res.json(), { source: "scraper", added: 1, duplicates: 0 });
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
