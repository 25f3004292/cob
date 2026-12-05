import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UpgradeLoop, upgradeKey } from "../src/core/team/upgrade-loop";
import { installUpgrades } from "../src/core/team/upgrades";
import { Autopilot } from "../src/core/team/autopilot";
import type { TeamRun } from "../src/core/team/types";
import type { TeamOrchestrator } from "../src/core/team/orchestrator";

const item = { line: 0, text: "Cache results ? done when: repeated reads use cached results" };
function fixture(measure?: ConstructorParameters<typeof UpgradeLoop>[0]["measure"]) {
  const db = new DatabaseSync(":memory:");
  installUpgrades(db);
  const notes: string[] = [];
  const loop = new UpgradeLoop({ db, measure, announce: (_team, text) => { notes.push(text); }, transaction: fn => {
    db.exec("BEGIN");
    try { fn(); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; }
  } });
  return { db, loop, notes };
}

test("upgrade hooks persist evidence, stable identity, measurements and one landing note", async () => {
  const order: string[] = [];
  const f = fixture(async (_cwd, phase) => {
    order.push(phase);
    return { metrics: [{ key: "duration", value: phase === "before" ? 12 : 8, unit: "ms" }], context: "Identical fake fixture" };
  });
  try {
    const first = f.loop.proposal("team", item.text, "Avoid duplicate work", ["local benchmark"]);
    assert.equal(f.loop.proposal("team", item.text, "Duplicate", []).id, first.id);
    assert.equal(upgradeKey(`- [ ] ${item.text}`), upgradeKey(item.text));
    f.loop.planned("team", item.text);
    assert.equal(f.loop.find("team", item.text)?.stage, "plan_item");
    await f.loop.starting("team", item.text, "fixture");
    f.loop.started("team", item.text, "run");
    let row = f.loop.find("team", item.text)!;
    assert.equal(row.runId, "run");
    assert.equal(row.before?.metrics[0].value, 12);
    f.loop.testing(row);
    assert.equal(f.loop.find("team", item.text)?.stage, "local_test");
    assert.equal(f.loop.checked(row, [{ name: "tests", passed: true, detail: "fake check" }]), true);
    await f.loop.landed(row, "commit", "fixture");
    await f.loop.landed(row, "commit", "fixture");
    row = f.loop.find("team", item.text)!;
    assert.equal(row.status, "landed");
    assert.equal(row.mergeCommit, "commit");
    assert.equal(row.after?.metrics[0].value, 8);
    assert.deepEqual(row.evidence, ["local benchmark"]);
    assert.deepEqual(order, ["before", "after"]);
    assert.equal(f.notes.length, 1);
    assert.doesNotMatch(f.notes[0], /[\r\n]/);
  } finally { f.db.close(); }
});

test("measurement failures are explicit and do not repeat after a merge", async () => {
  let attempts = 0;
  const f = fixture(async () => { attempts++; throw new Error("Missing target"); });
  try {
    f.loop.proposal("team", item.text, "Research", []);
    await f.loop.starting("team", item.text, "fixture");
    f.loop.started("team", item.text, "run");
    const row = f.loop.find("team", item.text)!;
    f.loop.checked(row, [{ name: "tests", passed: true, detail: "passed" }]);
    await f.loop.landed(row, "commit", "fixture");
    await f.loop.landed(row, "commit", "fixture");
    assert.equal(attempts, 2);
    assert.deepEqual(f.loop.find("team", item.text)?.after?.metrics, []);
    assert.match(f.loop.find("team", item.text)?.after?.unavailableReason ?? "", /Missing target/);
    assert.match(f.notes[0], /unavailable/);
  } finally { f.db.close(); }
});

for (const mode of ["pass", "fail", "stopped", "changed"]) test(`production Autopilot completion gates merge on local checks: ${mode}`, async () => {
  const passed = mode === "pass";
  const dir = await mkdtemp(join(tmpdir(), "upgrade-unit-"));
  const f = fixture(async () => ({ metrics: [{ key: "size", value: 2, unit: "bytes" }], context: "Fake fixture" }));
  const calls: string[] = [];
  try {
    const file = join(dir, "BACKLOG.md");
    await writeFile(file, `- [ ] ${item.text}\n`);
    f.loop.proposal("team", item.text, "Research", ["test evidence"]);
    f.loop.planned("team", item.text);
    await f.loop.starting("team", item.text, dir);
    f.loop.started("team", item.text, "run");
    const pilot = new Autopilot({
      orchestrator: { snapshot: () => ({ tasks: [], ...(mode === "stopped" && calls.includes("check") ? { run: { state: "stopped" } } : {}) }) } as unknown as TeamOrchestrator,
      upgradeLoop: f.loop, worktreeRoot: dir, team: () => null,
      checkUpgrade: async (_command, cwd) => { assert.equal(cwd, join(dir, "run", "_run")); calls.push("check"); return { passed: mode !== "fail", output: "Fake local check" }; },
    });
    // Replace external Git/filesystem boundary only; exercise production completeItem.
    const internals = pilot as unknown as { git: (cwd: string, ...args: string[]) => Promise<string>; backlogFile: () => Promise<string>; path: () => string; flag: () => Promise<{ status: string; message: string }> };
    internals.path = () => dir;
    internals.backlogFile = async () => file;
    internals.flag = async () => ({ status: "check_failed", message: "Checks failed" });
    internals.git = async (_cwd, ...args) => {
      if (args.includes("rev-list")) return "1";
      if (args.includes("status")) return "";
      if (mode === "changed" && calls.includes("check") && args.includes("rev-parse")) return "changed-revision";
      if (args.includes("diff")) return "src/cache.ts";
      if (args.includes("commit")) calls.push("commit");
      if (args.includes("merge") && args.includes("--no-commit")) calls.push("candidate");
      if (args.includes("--abort")) calls.push("abort");
      return "commit-id";
    };
    const run = { id: "run", state: "done", workspace: dir, runBranch: "run-branch", checkCommand: "fake-check" } as TeamRun;
    const result = await pilot.complete("team", run, item, "BACKLOG.md");
    assert.equal(result.status, passed ? "merged" : "check_failed");
    if (passed) {
      assert.deepEqual(calls, ["check", "candidate", "commit"]);
      await pilot.complete("team", run, item, "BACKLOG.md");
      assert.deepEqual(calls, ["check", "candidate", "commit"]);
      assert.equal(f.notes.length, 1);
    } else {
      assert.deepEqual(calls, ["check"]);
      assert.equal(f.loop.find("team", item.text)?.status, "failed");
      assert.equal(f.notes.length, 0);
      assert.equal(f.loop.find("team", item.text)?.mergeCommit, null);
    }
  } finally { f.db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("a proposal alone keeps consent; failed checks cannot land", async () => {
  const f = fixture();
  try {
    const row = f.loop.proposal("team", item.text, "Research", ["finding"]);
    assert.equal(row.stage, "proposal");
    assert.equal(row.planItem, null);
    assert.equal(row.runId, null);
    assert.equal(f.loop.checked(row, [{ name: "test", passed: false, detail: "failed" }]), false);
    await assert.rejects(f.loop.landed(row, "commit", "fixture"), /passing local checks/);
    assert.equal(f.loop.find("team", item.text)?.mergeCommit, null);
    assert.equal(f.notes.length, 0);
  } finally { f.db.close(); }
});

test("the default bounded measurement records source bytes and missing targets honestly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "upgrade-measure-"));
  const f = fixture();
  try {
    f.loop.proposal("team", item.text, "Research", []);
    await f.loop.starting("team", item.text, dir);
    const missing = f.loop.find("team", item.text)!.before!;
    assert.deepEqual(missing.metrics, []);
    assert.ok(missing.unavailableReason);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "src/example.ts"), "12345");
    const other = "Other work ? done when: the source size is captured";
    f.loop.proposal("team", other, "Research", []);
    await f.loop.starting("team", other, dir);
    const measured = f.loop.find("team", other)!.before!;
    assert.deepEqual(measured.metrics, [{ key: "source.bytes", value: 5, unit: "bytes" }]);
    assert.match(measured.context, /does not measure runtime performance/);
  } finally { f.db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("adopted runs persist their identity without inventing a before measurement", () => {
  const f = fixture();
  try {
    f.loop.proposal("team", item.text, "Research", []);
    f.loop.adopted("team", item.text, "unaccepted");
    assert.equal(f.loop.find("team", item.text)?.runId, null);
    f.loop.planned("team", item.text);
    f.loop.adopted("team", item.text, "existing-run");
    f.loop.adopted("team", item.text, "other-run");
    const row = f.loop.find("team", item.text)!;
    assert.equal(row.runId, "existing-run");
    assert.deepEqual(row.before?.metrics, []);
    assert.match(row.before?.unavailableReason ?? "", /already running/);
    assert.equal(f.notes.length, 0);
  } finally { f.db.close(); }
});
