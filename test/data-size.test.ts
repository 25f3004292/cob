import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyRetention, databaseSize, sizeLine, vacuumIfIdle } from "../src/core/data-size";
import { installDatasets } from "../src/core/data-sources/datasets";
import { installVectors } from "../src/core/team/clean-data";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { parseControlCommand } from "../src/core/team/control-commands";
import { CobbleService } from "../src/core/service";

test("retention removes orphan vectors and rows of datasets not updated for 180 days", () => {
  const store = new Store(":memory:");
  new TeamStore(store);
  try {
    const db = store.db;
    installDatasets(db);
    installVectors(db);
    const now = Date.parse("2026-11-25T00:00:00Z");
    db.prepare("INSERT INTO team_datasets VALUES (?,?,?,?,?,?,?)").run("old", "t", null, "old", "{}", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    db.prepare("INSERT INTO team_datasets VALUES (?,?,?,?,?,?,?)").run("new", "t", null, "new", "{}", "2026-11-01T00:00:00Z", "2026-11-20T00:00:00Z");
    for (const [id, hash] of [["old", "a"], ["old", "b"], ["new", "c"]])
      db.prepare("INSERT INTO team_dataset_rows VALUES (?,?,?,?,?,?)").run(id, "t", hash, "{}", null, "2026-01-01T00:00:00Z");
    // team_search may or may not exist yet; make one row and two vectors (one orphan).
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS team_search USING fts5(text, kind UNINDEXED, team_id UNINDEXED, run_id UNINDEXED, ref UNINDEXED, created_at UNINDEXED)");
    db.prepare("INSERT INTO team_search(rowid, text, kind, team_id, run_id, ref, created_at) VALUES (1, 'x', 'k', 't', '', 'r', '')").run();
    db.prepare("INSERT INTO team_vectors VALUES (1, 't', '[1]')").run();
    db.prepare("INSERT INTO team_vectors VALUES (999, 't', '[1]')").run();
    const result = applyRetention(store, now);
    assert.equal(result.datasetRowsRemoved, 2);
    assert.equal(result.vectorsRemoved, 1);
    assert.deepEqual((db.prepare("SELECT hash FROM team_dataset_rows").all() as { hash: string }[]).map((r) => r.hash), ["c"]);
    assert.ok(db.prepare("SELECT 1 FROM team_datasets WHERE id='old'").get(), "the dataset itself stays, so it can be synced again");
    assert.deepEqual(applyRetention(store, now), { eventsRemoved: 0, vectorsRemoved: 0, datasetRowsRemoved: 0, undoBatchesRemoved: 0 }, "nothing left to remove");
  } finally {
    store.db.close();
  }
});

test("VACUUM runs only when idle, at most once a week", () => {
  const store = new Store(":memory:");
  try {
    const now = Date.parse("2026-11-25T00:00:00Z");
    assert.equal(vacuumIfIdle(store.db, { idle: false, lastVacuumAt: null, now }), false, "never while working");
    assert.equal(vacuumIfIdle(store.db, { idle: true, lastVacuumAt: "2026-11-22T00:00:00Z", now }), false, "not again within a week");
    assert.equal(vacuumIfIdle(store.db, { idle: true, lastVacuumAt: "2026-11-10T00:00:00Z", now }), true);
    assert.equal(vacuumIfIdle(store.db, { idle: true, lastVacuumAt: null, now }), true);
  } finally {
    store.db.close();
  }
});

test("the size is reported in the data health check, and the service tidies on its own schedule", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-data-size-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const size = databaseSize(service.store.db);
    assert.ok(size.bytes > 0);
    assert.match(sizeLine({ bytes: 121 * 1024 * 1024, freeBytes: 3 * 1024 * 1024, largest: [{ name: "analysis_batches", bytes: 59 * 1024 * 1024 }] }), /^Database size: 121 MB; 3\.0 MB reclaimable; largest: analysis_batches 59 MB\.$/);
    assert.deepEqual(parseControlCommand("data health"), { kind: "data-health" });
    assert.deepEqual(parseControlCommand("how big is the database?"), { kind: "data-health" });
    assert.match(service.dataHealthText(), /^Database healthy: .*\nDatabase size: [\d.]+ MB/);
    const now = Date.now();
    assert.deepEqual(service.tidyDataTick(now), { retention: true, vacuum: true });
    assert.deepEqual(service.tidyDataTick(now + 60_000), { retention: false, vacuum: false }, "once a day, VACUUM once a week");
    assert.deepEqual(service.tidyDataTick(now + 86_400_000 + 1), { retention: true, vacuum: false });
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
