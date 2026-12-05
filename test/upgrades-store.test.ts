import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  createUpgrade, getUpgrade, installUpgrades, listUpgrades, updateUpgrade,
  type UpgradeCheck, type UpgradeMeasurement, type UpgradeStage, type UpgradeStatus,
} from "../src/core/team/upgrades";

const input = { proposalKey: "research:cache-results", why: "Reduce repeated work", evidence: ["Local benchmark"], proposal: "Cache repeated results" };

test("upgrades install idempotently, deduplicate in SQLite and survive reopening", () => {
  const dir = mkdtempSync(join(tmpdir(), "cobble-upgrades-"));
  const path = join(dir, "team.db");
  let db = new DatabaseSync(path);
  try {
    installUpgrades(db);
    installUpgrades(db);
    const first = createUpgrade(db, "team-a", input);
    const duplicate = createUpgrade(db, "team-a", { ...input, proposal: "Different wording" });
    assert.deepEqual(duplicate, first);
    assert.throws(() => db.prepare("INSERT INTO team_upgrades SELECT 'other-id', team_id, proposal_key, data, created_at, updated_at FROM team_upgrades").run(), /UNIQUE/);
    const updated = updateUpgrade(db, "team-a", first.id, {
      planItem: "Cache repeated results", runId: "run-1", stage: "measure", status: "landed",
      change: "Added cache", checks: [{ name: "unit tests", passed: true, detail: "Passed locally" }],
      before: { metrics: [{ key: "duration", value: 12.5, unit: "ms" }], context: "Same fixture" },
      after: { metrics: [{ key: "duration", value: 0, unit: "ms" }], context: "Same fixture" },
      mergeCommit: "abc123", failure: null, announcedAt: new Date().toISOString(),
    });
    assert.equal(updated.createdAt, first.createdAt);
    db.close();
    db = new DatabaseSync(path);
    assert.deepEqual(getUpgrade(db, "team-a", first.id), updated);
    assert.deepEqual(listUpgrades(db, "team-a"), [updated]);
    assert.deepEqual(createUpgrade(db, "team-a", input), updated);
    assert.deepEqual(updateUpgrade(db, "team-a", first.id, { before: null }).before, null);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("upgrades are isolated by team for reads, updates and deduplication", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const a = createUpgrade(db, "team-a", input);
    const b = createUpgrade(db, "team-b", input);
    assert.notEqual(a.id, b.id);
    assert.equal(getUpgrade(db, "team-b", a.id), null);
    assert.throws(() => updateUpgrade(db, "team-b", a.id, { status: "landed" }), /not found/);
    assert.deepEqual(listUpgrades(db, "team-b"), [b]);
    assert.deepEqual(getUpgrade(db, "team-a", a.id), a);
    assert.throws(() => createUpgrade(db, "token=private-team", input), /identity/);
    assert.throws(() => createUpgrade(db, "team-a", { ...input, proposalKey: "x".repeat(513) }), /identity/);
  } finally { db.close(); }
});

test("all stored text, including nested values, is sanitized and bounded", () => {
  const db = new DatabaseSync(":memory:");
  const secret = "password=private-value";
  const long = `${secret} ${"x".repeat(10_000)}`;
  try {
    const record = createUpgrade(db, "team-a", { ...input, why: long, proposal: long, evidence: Array(100).fill(long) });
    const updated = updateUpgrade(db, "team-a", record.id, {
      planItem: long, runId: long, mergeCommit: long, failure: long, announcedAt: long, change: long,
      checks: Array(100).fill({ name: long, passed: false, detail: long }),
      before: { metrics: Array(100).fill({ key: long, value: -2.5, unit: long }), context: long, unavailableReason: long },
      after: { metrics: [], context: long, unavailableReason: long },
    });
    const raw = (db.prepare("SELECT data FROM team_upgrades").get() as { data: string }).data;
    assert.ok(!raw.includes("private-value"));
    assert.ok(raw.includes("[redacted]"));
    assert.equal(updated.why.length, 4_000);
    assert.equal(updated.evidence.length, 32);
    assert.equal(updated.evidence[0].length, 2_000);
    assert.equal(updated.checks.length, 64);
    assert.equal(updated.checks[0].name.length, 200);
    assert.equal(updated.before?.metrics.length, 64);
    assert.equal(updated.before?.metrics[0].key.length, 120);
    assert.equal(updated.before?.metrics[0].unit.length, 80);
    assert.deepEqual(getUpgrade(db, "team-a", record.id), updated);
  } finally { db.close(); }
});

test("invalid measurements and nested check data never modify the record", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const record = createUpgrade(db, "team-a", input);
    for (const value of [NaN, Infinity, -Infinity, "12", null]) {
      assert.throws(() => updateUpgrade(db, "team-a", record.id, {
        change: "Must not persist",
        before: { metrics: [{ key: "time", value, unit: "ms" }], context: "fixture" } as UpgradeMeasurement,
      }), /finite/);
    }
    assert.throws(() => updateUpgrade(db, "team-a", record.id, { after: { metrics: [], context: "fixture" } }), /reason/);
    assert.throws(() => updateUpgrade(db, "team-a", record.id, { stage: "remote" as UpgradeStage }), /stage/);
    assert.throws(() => updateUpgrade(db, "team-a", record.id, { status: "done" as UpgradeStatus }), /status/);
    assert.throws(() => updateUpgrade(db, "team-a", record.id, { checks: [{ name: "test", passed: "false", detail: "" } as unknown as UpgradeCheck] }), /boolean/);
    assert.deepEqual(getUpgrade(db, "team-a", record.id), record);
    assert.deepEqual(updateUpgrade(db, "team-a", record.id, {
      after: { metrics: [], context: "No local target", unavailableReason: "No measurement target configured" },
    }).after, { metrics: [], context: "No local target", unavailableReason: "No measurement target configured" });
  } finally { db.close(); }
});
