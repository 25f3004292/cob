import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { tidyTeamData } from "../src/core/data-retention";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";

const now = Date.parse("2026-06-01T00:00:00Z");
const day = 86400000;
const zero = {
  runsCompacted: 0,
  eventsRemoved: 0,
  summaryEventsCreated: 0,
  duplicatesRemoved: 0,
};
function fixture(t: { after: (fn: () => void) => void }) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE team_runs(id TEXT PRIMARY KEY,team_id TEXT,state TEXT,updated_at TEXT,data TEXT);
    CREATE TABLE team_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT,data TEXT);
    CREATE TABLE protected_data(name TEXT,data TEXT);
    INSERT INTO protected_data VALUES('decisions/chat/backlog/tasks','untouched');`);
  const run = (
    id: string,
    state = "done",
    time = new Date(now - 31 * day).toISOString(),
  ) =>
    db
      .prepare("INSERT INTO team_runs VALUES(?,'team',?,?,?)")
      .run(id, state, time, JSON.stringify({ id }));
  const add = (id: string, data: string) =>
    db
      .prepare("INSERT INTO team_events(run_id,data) VALUES(?,?)")
      .run(id, data);
  const rows = (id: string) =>
    db.prepare("SELECT * FROM team_events WHERE run_id=? ORDER BY seq").all(id);
  return { db, run, add, rows };
}
function event(
  id: string,
  message = id,
  createdAt = "2026-01-01T00:00:00Z",
  kind = "log",
) {
  return JSON.stringify({ id, runId: "run", kind, message, createdAt });
}
function snapshot(db: DatabaseSync) {
  return db
    .prepare("SELECT name,sql FROM sqlite_master ORDER BY name")
    .all()
    .map((schema) => ({
      schema,
      rows:
        schema.sql && String(schema.sql).startsWith("CREATE TABLE")
          ? db
              .prepare(
                `SELECT * FROM "${String(schema.name).replaceAll('"', '""')}"`,
              )
              .all()
          : null,
    }));
}

test("actual Store and TeamStore schema preserves protected data and clean-data search triggers", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.db.close());
  const teamStore = new TeamStore(store);
  const db = store.db;
  db.prepare("INSERT INTO teams VALUES(?,?)").run("team", '{"name":"Team"}');
  db.prepare("INSERT INTO team_runs VALUES(?,?,?,?,?)").run(
    "run",
    "team",
    "done",
    new Date(now - 31 * day).toISOString(),
    JSON.stringify({ id: "run", goal: "Retain protected records" }),
  );
  teamStore.event("run", "log", "first");
  teamStore.event("run", "log", "final");
  db.prepare("INSERT INTO team_decisions VALUES(?,?,?,?)").run(
    "decision",
    "run",
    new Date(now).toISOString(),
    JSON.stringify({
      question: "Keep history?",
      choice: "yes",
      why: "durable",
    }),
  );
  const chat = JSON.stringify({
    id: "chat",
    text: "Keep this conversation",
    createdAt: new Date(now).toISOString(),
  });
  db.prepare("INSERT INTO team_chat(run_id,data) VALUES(?,?)").run("run", chat);
  db.prepare("INSERT INTO team_project_chat(team_id,data) VALUES(?,?)").run(
    "team",
    chat,
  );
  db.prepare("INSERT INTO messages VALUES(?,?,?)").run("message", "team", chat);
  db.prepare("INSERT INTO team_tasks VALUES(?,?,?,?,?)").run(
    "task",
    "run",
    "done",
    0,
    '{"title":"Protected task"}',
  );
  const before = snapshot(db);
  // This runtime supports FTS5: verify the production triggers really ran.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM team_search").get()?.n, 5);
  const projected = tidyTeamData(db, { now, dryRun: true });
  assert.deepEqual(snapshot(db), before);
  assert.deepEqual(projected, {
    runsCompacted: 1,
    eventsRemoved: 2,
    summaryEventsCreated: 1,
    duplicatesRemoved: 0,
  });
  assert.deepEqual(tidyTeamData(db, { now }), projected);
  const protectedSnapshot = (rows: ReturnType<typeof snapshot>) =>
    rows.filter(
      ({ schema }) =>
        schema.name !== "team_events" && schema.name !== "sqlite_sequence",
    );
  assert.deepEqual(protectedSnapshot(snapshot(db)), protectedSnapshot(before));
  const summary = teamStore.events("run");
  assert.equal(summary.length, 1);
  assert.equal(summary[0].kind, "data_retention_summary");
  assert.match(summary[0].message, /2 events.*final/);
  assert.equal(
    db.prepare("SELECT kind FROM v_events").get()?.kind,
    "data_retention_summary",
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  const after = snapshot(db);
  assert.deepEqual(tidyTeamData(db, { now }), zero);
  assert.deepEqual(snapshot(db), after);
});

test("old done, failed and stopped runs compact with original counts, chronological times and final seq message", (t) => {
  const { db, run, add, rows } = fixture(t);
  for (const state of ["done", "failed", "stopped"]) {
    run(state, state);
    add(state, event("1", "first", "2026-02-01T00:00:00Z", "start"));
    add(state, event("2", "earliest", "2026-01-01T00:00:00Z"));
    add(state, event("2", "earliest", "2026-01-01T00:00:00Z"));
    add(state, event("3", "final", "invalid"));
  }
  const runsBefore = db.prepare("SELECT * FROM team_runs").all();
  assert.deepEqual(tidyTeamData(db, { now }), {
    runsCompacted: 3,
    eventsRemoved: 12,
    summaryEventsCreated: 3,
    duplicatesRemoved: 0,
  });
  for (const state of ["done", "failed", "stopped"]) {
    assert.equal(rows(state).length, 1);
    const summary = JSON.parse(rows(state)[0].data as string);
    assert.equal(summary.runId, state);
    assert.equal(typeof summary.id, "string");
    assert.equal(summary.kind, "data_retention_summary");
    assert.equal(summary.createdAt, new Date(now).toISOString());
    assert.match(summary.message, /4 events.*final/);
    assert.deepEqual(summary.retentionSummary, {
      version: 1,
      eventCount: 4,
      countsByKind: { start: 1, log: 3 },
      firstTime: "2026-01-01T00:00:00Z",
      lastTime: "2026-02-01T00:00:00Z",
      finalMessage: "final",
    });
  }
  assert.deepEqual(db.prepare("SELECT * FROM team_runs").all(), runsBefore);
  assert.equal(
    db.prepare("SELECT data FROM protected_data").get()?.data,
    "untouched",
  );
  const before = snapshot(db);
  assert.deepEqual(tidyTeamData(db, { now }), zero);
  assert.deepEqual(snapshot(db), before);
});

test("strict boundary, invalid dates, recent ordinary events, empty runs and unfinished duplicates stay unchanged", (t) => {
  const { db, run, add } = fixture(t);
  for (const state of ["running", "planning", "paused", "queued"]) {
    run(state, state);
    add(state, event("a"));
    add(state, event("a"));
  }
  for (const [id, date] of [
    ["boundary", new Date(now - 30 * day).toISOString()],
    ["recent", new Date(now).toISOString()],
    ["invalid", "bad"],
  ]) {
    run(id, "done", date);
    add(id, event(id));
  }
  run("empty");
  const before = snapshot(db);
  assert.deepEqual(tidyTeamData(db, { now }), zero);
  assert.deepEqual(snapshot(db), before);
});

test("deduplication uses exact adjacent stored strings within each terminal run", (t) => {
  const { db, run, add, rows } = fixture(t);
  const a = event("a"),
    b = event("b", "a"),
    c = event("a", "a", "2026-01-02T00:00:00Z");
  for (const state of ["done", "failed", "stopped"]) {
    run(state, state, new Date(now).toISOString());
    for (const data of [a, a, a, b, a, c, `${c} `]) add(state, data);
  }
  assert.deepEqual(tidyTeamData(db, { now }), {
    ...zero,
    eventsRemoved: 6,
    duplicatesRemoved: 6,
  });
  for (const state of ["done", "failed", "stopped"]) {
    assert.deepEqual(
      rows(state).map((r) => r.data),
      [a, b, a, c, `${c} `],
    );
  }
});

test("malformed JSON and mixed summaries skip compaction but allow exact deduplication", (t) => {
  const { db, run, add, rows } = fixture(t);
  const summary = JSON.stringify({
    kind: "data_retention_summary",
    retentionSummary: { version: 1, eventCount: 100 },
  });
  for (const [id, raw] of [
    ["malformed", "{"],
    ["null", "null"],
    ["mixed", summary],
  ]) {
    run(id);
    add(id, raw);
    add(id, raw);
    add(id, event("raw"));
  }
  assert.deepEqual(tidyTeamData(db, { now }), {
    ...zero,
    eventsRemoved: 3,
    duplicatesRemoved: 3,
  });
  assert.equal(
    JSON.parse(rows("mixed")[0].data as string).retentionSummary.eventCount,
    100,
  );
  assert.equal(rows("malformed")[0].data, "{");
  assert.deepEqual(tidyTeamData(db, { now }), zero);
});

test("missing times/messages produce nulls and unusual kinds are counted safely", (t) => {
  const { db, run, add, rows } = fixture(t);
  run("a");
  add("a", JSON.stringify({ kind: "__proto__", createdAt: "invalid" }));
  tidyTeamData(db, { now });
  assert.deepEqual(JSON.parse(rows("a")[0].data as string).retentionSummary, {
    version: 1,
    eventCount: 1,
    countsByKind: { ["__proto__"]: 1 },
    firstTime: null,
    lastTime: null,
    finalMessage: null,
  });
});

test("dry-run preserves complete database snapshot and projects applied counts", (t) => {
  const { db, run, add } = fixture(t);
  run("old");
  add("old", event("a"));
  add("old", event("a"));
  run("recent", "done", new Date(now).toISOString());
  add("recent", event("b"));
  add("recent", event("b"));
  const before = snapshot(db);
  const projected = tidyTeamData(db, { now, dryRun: true });
  assert.deepEqual(snapshot(db), before);
  assert.deepEqual(projected, {
    runsCompacted: 1,
    eventsRemoved: 3,
    summaryEventsCreated: 1,
    duplicatesRemoved: 1,
  });
  assert.deepEqual(tidyTeamData(db, { now }), projected);
});

test("invalid options fail before writes and missing tables remain absent", (t) => {
  const { db, run, add } = fixture(t);
  run("a");
  add("a", event("a"));
  const before = snapshot(db);
  for (const olderThanDays of [-1, NaN, Infinity])
    assert.throws(() => tidyTeamData(db, { olderThanDays, now }), RangeError);
  for (const invalid of [NaN, Infinity, 1e20])
    assert.throws(() => tidyTeamData(db, { now: invalid }), RangeError);
  assert.deepEqual(snapshot(db), before);
  const empty = new DatabaseSync(":memory:");
  t.after(() => empty.close());
  assert.deepEqual(tidyTeamData(empty), zero);
  assert.deepEqual(snapshot(empty), []);
  empty.exec("CREATE TABLE team_runs(id TEXT)");
  const partial = snapshot(empty);
  assert.deepEqual(tidyTeamData(empty, { dryRun: true }), zero);
  assert.deepEqual(snapshot(empty), partial);
});

test("insertion failure rolls back all deletions and works inside caller transactions", (t) => {
  const { db, run, add } = fixture(t);
  run("a");
  add("a", event("a"));
  db.exec(
    "CREATE TRIGGER reject_summary BEFORE INSERT ON team_events BEGIN SELECT RAISE(ABORT,'blocked'); END",
  );
  const before = snapshot(db);
  assert.throws(() => tidyTeamData(db, { now }), /blocked/);
  assert.deepEqual(snapshot(db), before);
  db.exec("DROP TRIGGER reject_summary; BEGIN");
  assert.equal(tidyTeamData(db, { now }).runsCompacted, 1);
  db.exec("ROLLBACK");
  assert.equal(
    db.prepare("SELECT data FROM team_events").get()?.data,
    event("a"),
  );
});
