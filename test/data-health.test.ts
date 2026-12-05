import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import {
  checkDataHealth,
  checkDataHealthDaily,
  formatDataHealthSummary,
  DATA_HEALTH_BACKUP_KEY,
  DATA_HEALTH_LAST_CHECK_KEY,
} from "../src/core/data-health";

function fixture(file = ":memory:") {
  const store = new Store(file);
  new TeamStore(store);
  store.db.exec(`
    INSERT INTO teams VALUES('team','{}');
    INSERT INTO team_runs VALUES('run','team','running','now','{}');
    INSERT INTO team_events(run_id,data) VALUES('run','{}'),('run','{}');
    INSERT INTO team_chat(run_id,data) VALUES('run','{}');
    INSERT INTO team_project_chat(team_id,data) VALUES('team','{}'),('team','{}');
  `);
  return store;
}

test("healthy actual schema, counts, deterministic summary and read-only explicit checks", () => {
  const store = fixture();
  try {
    store.db.exec("PRAGMA query_only=ON");
    const before = store.db.prepare("SELECT total_changes() AS n").get()!.n;
    const report = checkDataHealth(store.db, { now: 123 });
    assert.equal(report.healthy, true);
    assert.equal(report.checkedAt, 123);
    assert.deepEqual(report.counts, { events: 2, chatMessages: 3 });
    assert.equal(
      formatDataHealthSummary(report),
      "Database healthy: 2 events, 3 chat messages.",
    );
    assert.equal(
      store.db.prepare("SELECT total_changes() AS n").get()!.n,
      before,
    );
    assert.equal(
      store.db
        .prepare("SELECT value FROM settings WHERE key=?")
        .get(DATA_HEALTH_LAST_CHECK_KEY),
      undefined,
    );
    report.counts = { events: 1317, chatMessages: 692 };
    assert.equal(
      formatDataHealthSummary(report),
      "Database healthy: 1,317 events, 692 chat messages.",
    );
  } finally {
    store.db.close();
  }
});

test("real malformed JSON and foreign keys locate rows without leaking payloads", () => {
  const store = fixture();
  try {
    const secret = '{"private-secret":';
    store.db.prepare("UPDATE team_events SET data=? WHERE seq=1").run(secret);
    store.db.prepare("UPDATE teams SET data=? WHERE id='team'").run(secret);
    store.db.exec("PRAGMA foreign_keys=OFF");
    store.db
      .prepare("INSERT INTO team_chat(run_id,data) VALUES(?,?)")
      .run("private-missing-run", "{}");
    store.db.exec("PRAGMA foreign_keys=ON");
    const report = checkDataHealth(store.db);
    assert.equal(report.healthy, false);
    assert.ok(
      report.issues.some(
        (i) =>
          i.kind === "json" &&
          i.table === "team_events" &&
          i.rowId === "1" &&
          i.column === "data",
      ),
    );
    assert.ok(
      report.issues.some(
        (i) => i.kind === "json" && i.table === "teams" && i.rowId === "1",
      ),
    );
    assert.ok(
      report.issues.some(
        (i) =>
          i.kind === "foreign-key" &&
          i.table === "team_chat" &&
          i.rowId === "2",
      ),
    );
    assert.ok(
      formatDataHealthSummary(report).includes("No backup is recorded."),
    );
    assert.ok(!JSON.stringify(report).includes("private-"));
    assert.ok(!formatDataHealthSummary(report).includes("private-"));
    assert.equal(
      store.db.prepare("SELECT data FROM team_events WHERE seq=1").get()!.data,
      secret,
    );
    store.set(DATA_HEALTH_BACKUP_KEY, "C:/backups/candidate.db");
    const summary = formatDataHealthSummary(checkDataHealth(store.db));
    assert.match(
      summary,
      /Recorded backup candidate: C:\/backups\/candidate.db/,
    );
    assert.match(summary, /not been validated/);
  } finally {
    store.db.close();
  }
});

test("all existing team data tables are inspected and missing core tables fail", () => {
  const store = fixture();
  try {
    store.db.exec(
      "CREATE TABLE team_extra(data TEXT); INSERT INTO team_extra VALUES('broken'); DROP TABLE team_inbox",
    );
    const report = checkDataHealth(store.db);
    assert.equal(report.healthy, false);
    assert.ok(
      report.issues.some((i) => i.table === "team_extra" && i.kind === "json"),
    );
    assert.ok(
      report.issues.some((i) => i.table === "team_inbox" && i.kind === "query"),
    );
  } finally {
    store.db.close();
  }
});

test("failed PRAGMA probes remain unhealthy and other checks continue", () => {
  const store = fixture();
  try {
    const prepare = store.db.prepare.bind(store.db);
    store.db.prepare = ((sql: string) => {
      if (
        sql.startsWith("PRAGMA integrity_check") ||
        sql.startsWith("PRAGMA foreign_key_check")
      )
        throw new Error("private-error-payload");
      return prepare(sql);
    }) as typeof store.db.prepare;
    const report = checkDataHealth(store.db);
    assert.equal(report.healthy, false);
    assert.equal(report.issues.filter((i) => i.kind === "query").length, 2);
    assert.equal(report.counts.events, 2);
    assert.ok(!JSON.stringify(report).includes("private-error-payload"));
  } finally {
    store.db.close();
  }
});

test("SQLite integrity failures are collected without echoing diagnostic contents", () => {
  const store = fixture();
  try {
    // SQLite checks declared constraints even on rows inserted while checks were disabled.
    store.db.exec(
      "CREATE TABLE team_checked(data TEXT CHECK(length(data)>5)); PRAGMA ignore_check_constraints=ON; INSERT INTO team_checked VALUES('{}'); PRAGMA ignore_check_constraints=OFF",
    );
    const report = checkDataHealth(store.db);
    assert.equal(report.healthy, false);
    assert.ok(report.issues.some((i) => i.kind === "integrity"));
  } finally {
    store.db.close();
  }
});

test("rolling daily claim persists across handles and reopen; explicit check bypasses allowance", () => {
  const dir = mkdtempSync(join(tmpdir(), "cobble-health-"));
  const file = join(dir, "data.db");
  let db: DatabaseSync | undefined;
  try {
    const store = fixture(file);
    db = store.db;
    const now = 1_000_000;
    assert.equal(checkDataHealthDaily(db, { now })?.healthy, true);
    const second = new DatabaseSync(file);
    try {
      assert.equal(checkDataHealthDaily(second, { now }), null);
    } finally {
      second.close();
    }
    assert.equal(checkDataHealth(db, { now: now + 1 }).healthy, true);
    assert.equal(checkDataHealthDaily(db, { now: now + 86_400_000 - 1 }), null);
    db.close();
    db = new DatabaseSync(file);
    assert.equal(checkDataHealthDaily(db, { now: now + 2 }), null);
    assert.equal(
      checkDataHealthDaily(db, { now: now + 86_400_000 })?.healthy,
      true,
    );
    assert.equal(
      JSON.parse(
        String(
          db
            .prepare("SELECT value FROM settings WHERE key=?")
            .get(DATA_HEALTH_LAST_CHECK_KEY)!.value,
        ),
      ),
      now + 86_400_000,
    );
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("malformed daily timestamps are due and valid future timestamps suppress checks", () => {
  const store = fixture();
  try {
    for (const value of ["broken", '"123"', "null", "{}", "1e999"]) {
      store.db
        .prepare("INSERT OR REPLACE INTO settings VALUES(?,?)")
        .run(DATA_HEALTH_LAST_CHECK_KEY, value);
      assert.equal(checkDataHealthDaily(store.db, { now: 100 })?.healthy, true);
      assert.equal(checkDataHealthDaily(store.db, { now: 100 }), null);
    }
    store.set(DATA_HEALTH_LAST_CHECK_KEY, 100_000);
    assert.equal(checkDataHealthDaily(store.db, { now: 100 }), null);
    assert.equal(checkDataHealthDaily(store.db, { now: 100_000 }), null);
    assert.equal(
      checkDataHealthDaily(store.db, { now: 100_000 + 86_400_000 })?.healthy,
      true,
    );
  } finally {
    store.db.close();
  }
});

test("missing or unwritable settings reports claim failures without losing scan defects", () => {
  const store = fixture();
  try {
    store.db.exec(
      "UPDATE team_events SET data='broken' WHERE seq=1; PRAGMA query_only=ON",
    );
    let report = checkDataHealthDaily(store.db)!;
    assert.equal(report.healthy, false);
    assert.ok(report.issues.some((i) => i.kind === "json"));
    assert.ok(
      report.issues.some(
        (i) => i.table === "settings" && i.message.includes("claim"),
      ),
    );
    store.db.exec("PRAGMA query_only=OFF; DROP TABLE settings");
    report = checkDataHealthDaily(store.db)!;
    assert.equal(report.healthy, false);
    assert.ok(
      report.issues.some(
        (i) => i.table === "settings" && i.message.includes("claim"),
      ),
    );
    assert.ok(report.issues.some((i) => i.kind === "json"));
  } finally {
    store.db.close();
  }
});

test("explicit check works against a database opened read-only", () => {
  const dir = mkdtempSync(join(tmpdir(), "cobble-health-readonly-"));
  const file = join(dir, "data.db");
  try {
    fixture(file).db.close();
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(checkDataHealth(db).healthy, true);
      assert.equal(
        db
          .prepare("SELECT value FROM settings WHERE key=?")
          .get(DATA_HEALTH_LAST_CHECK_KEY),
        undefined,
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("simultaneous startup processes share one atomic daily claim", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cobble-health-concurrent-"));
  const file = join(dir, "data.db");
  try {
    fixture(file).db.close();
    const moduleUrl = new URL("../src/core/data-health.ts", import.meta.url)
      .href;
    const source = `
      import { DatabaseSync } from 'node:sqlite';
      import { checkDataHealthDaily } from ${JSON.stringify(moduleUrl)};
      const db = new DatabaseSync(${JSON.stringify(file)});
      db.exec('PRAGMA busy_timeout=3000');
      const report = checkDataHealthDaily(db, { now: 1000 });
      console.log(report === null ? 'skip' : report.healthy ? 'claimed' : 'unhealthy');
      db.close();
    `;
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        promisify(execFile)(process.execPath, [
          "--input-type=module",
          "-e",
          source,
        ]),
      ),
    );
    assert.deepEqual(results.map((r) => r.stdout.trim()).sort(), [
      "claimed",
      "skip",
      "skip",
      "skip",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
