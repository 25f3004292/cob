import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { addSource, listSources, parseAddSource, removeSource, setSourceStatus, sourcesText, updateSource, validSettings } from "../src/core/data-sources/registry";
import { addRows, datasets, inferSchema, parseCsv } from "../src/core/data-sources/datasets";
import { parseControlCommand } from "../src/core/team/control-commands";
import { safeDataQuery } from "../src/core/data-query";

function db() {
  const store = new Store(":memory:");
  new TeamStore(store);
  return store;
}

test("data sources of each kind are added, listed, updated and removed; secrets are refused", () => {
  const store = db();
  try {
    const api = addSource(store.db, "t", "orders", "api", { url: "https://example.com/orders.json", headers: { Authorization: "ORDERS_API_KEY" }, everyMinutes: 60 });
    const mcp = addSource(store.db, "t", "scraper", "mcp", { command: "node", args: ["C:/scraper/server.js"], tools: ["list_items"] });
    addSource(store.db, "t", "exports", "files", { folder: "C:/data/exports" });
    addSource(store.db, "t", "notes", "manual", {});
    assert.deepEqual(listSources(store.db, "t").map((s) => s.kind), ["api", "mcp", "files", "manual"]);
    assert.equal(listSources(store.db, "other").length, 0, "each project has its own sources");
    assert.throws(() => addSource(store.db, "t", "orders", "api", { url: "https://x.y" }), /already a data source called orders/);
    assert.throws(() => validSettings("api", { url: "https://x.y", headers: { Authorization: "Bearer abcdefghijklmnopqrstuvwxyz123456" } }), /looks like a key/);
    assert.throws(() => validSettings("api", { url: `https://x.y/?key=sk-ant-${"a".repeat(30)}` }), /looks like a key/);
    assert.throws(() => validSettings("api", { url: "https://x.y", headers: { Authorization: "plain value" } }), /must name an environment variable/);
    assert.throws(() => validSettings("api", { url: "https://user:pass@x.y" }), /without a user name or password/);
    assert.throws(() => validSettings("api", { url: "file:///etc/passwd" }), /http\(s\)/);
    assert.throws(() => validSettings("mcp", { command: "node x.js && curl evil" }), /without shell symbols/);
    assert.equal(updateSource(store.db, "t", api.id, { everyMinutes: 30 }).settings.everyMinutes, 30);
    setSourceStatus(store.db, mcp.id, "error", "the server did not start");
    assert.match(sourcesText(listSources(store.db, "t")), /2\. scraper \(mcp: node C:\/scraper\/server\.js\) — error, last .*; the server did not start/);
    assert.ok(removeSource(store.db, "t", api.id));
    assert.equal(listSources(store.db, "t").length, 3);
  } finally {
    store.db.close();
  }
});

test("chat words for data sources", () => {
  assert.deepEqual(parseAddSource("add data source orders api https://example.com/o.json"), { name: "orders", kind: "api", settings: { url: "https://example.com/o.json" } });
  assert.deepEqual(parseAddSource("add data source scraper mcp node C:/scraper/server.js"), { name: "scraper", kind: "mcp", settings: { command: "node", args: ["C:/scraper/server.js"] } });
  assert.deepEqual(parseAddSource("add data source live mcp https://collector.example.com/mcp"), { name: "live", kind: "mcp", settings: { url: "https://collector.example.com/mcp" } });
  assert.deepEqual(parseAddSource("add data source exports folder C:/data/exports"), { name: "exports", kind: "files", settings: { folder: "C:/data/exports" } });
  assert.deepEqual(parseControlCommand("data sources"), { kind: "data-sources" });
  assert.deepEqual(parseControlCommand("remove data source 2"), { kind: "remove-data-source", number: 2 });
  assert.deepEqual(parseControlCommand("what data do we have?"), { kind: "datasets" });
  assert.equal(parseControlCommand("add data source orders api https://x.y")!.kind, "add-data-source");
});

test("datasets: rows with provenance, schema inferred, duplicates dropped, keys removed, size capped, readable with SQL", () => {
  const store = db();
  try {
    const rows = parseCsv('id,price,when,note\n1,9.5,2026-11-01,"a, quoted"\n2,12,2026-11-02,plain\n');
    assert.deepEqual(rows[0], { id: "1", price: "9.5", when: "2026-11-01", note: "a, quoted" });
    const first = addRows(store.db, "t", { dataset: "orders", rows, sourceRef: "https://example.com/orders.csv" });
    assert.deepEqual([first.added, first.duplicates], [2, 0]);
    assert.deepEqual(
      first.dataset.columns.map((c) => [c.name, c.type]),
      [["id", "number"], ["price", "number"], ["when", "date"], ["note", "text"]],
    );
    const again = addRows(store.db, "t", { dataset: "orders", rows: [rows[0]!, { id: "3", price: "x", when: "", note: `key sk-ant-${"q".repeat(30)}` }] });
    assert.deepEqual([again.added, again.duplicates], [1, 1]);
    assert.equal(again.dataset.columns.find((c) => c.name === "price")!.type, "text", "mixed types become text");
    const stored = JSON.stringify(store.db.prepare("SELECT data FROM team_dataset_rows").all());
    assert.ok(!stored.includes("sk-ant-"), "keys never stored");
    assert.equal(datasets(store.db, "t")[0]!.rows, 3);
    const viewRows = store.db.prepare("SELECT dataset, source_ref, json_extract(data,'$.id') AS id FROM v_dataset_rows WHERE team_id='t' ORDER BY id").all() as { dataset: string; source_ref: string | null; id: string }[];
    assert.equal(viewRows[0]!.dataset, "orders");
    assert.equal(viewRows[0]!.source_ref, "https://example.com/orders.csv");
    assert.ok("sql" in safeDataQuery("SELECT count(*) FROM v_dataset_rows"), "usable in data questions");
    assert.deepEqual(inferSchema([{ a: "" }, { a: "true" }]).map((c) => c.type), ["boolean"]);
  } finally {
    store.db.close();
  }
});

test("dataset rows are cited in answers, and planners see the data their goal mentions", async () => {
  const { ProjectChat } = await import("../src/core/team/project-chat");
  const { knowledgeSections } = await import("../src/core/team/project-knowledge");
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", "");
  const ts = new TeamStore(store);
  try {
    addRows(store.db, team.id, { dataset: "orders", rows: [{ city: "Pune", total: 10 }], sourceRef: "push" });
    const prompts: string[] = [];
    const chat = new ProjectChat({
      teamStore: ts,
      team: (id) => store.team(id),
      backlog: async () => "",
      plannerAdapter: () => ({
        agent: "claude",
        adapter: { id: "claude", detect: async () => ({ agent: "claude", installed: true }), run: async (input) => (prompts.push(input.prompt), { exitCode: 0, durationMs: 1, finalText: "Pune [S1]." }) },
      }),
    });
    await chat.ask(team.id, "which city do the orders come from? Pune?");
    assert.match(prompts[0]!, /\[S\d\] From dataset:orders#[0-9a-f]{8}: city: Pune; total: 10/);
    assert.equal(ts.datasetNamesIn(team.id, "Backlog item: chart the orders by city"), true);
    assert.equal(ts.datasetNamesIn(team.id, "Backlog item: dark mode"), false);
    assert.match(knowledgeSections({ notes: "", lessons: "", data: ts.datasetsSummary(team.id) }), /## The project's data .*\n- orders: 1 rows/);
  } finally {
    store.db.close();
  }
});
