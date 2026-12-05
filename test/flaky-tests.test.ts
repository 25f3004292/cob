import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { failedTestNames, flakyFixCandidates, knownFlaky, recordFlaky, runCheckWithRetry } from "../src/core/team/flaky";
import { parseControlCommand } from "../src/core/team/control-commands";
import { CobbleService } from "../src/core/service";

const failOutput = (...names: string[]) =>
  ["ℹ tests 10", "✖ failing tests:", ...names.map((n) => `✖ ${n} (16644.38ms)`), "ℹ fail " + names.length].join("\n");

function fakeRun(results: { passed: boolean; output: string }[]) {
  const calls: string[] = [];
  const run = (async (command: string) => {
    calls.push(command);
    return results.shift() ?? { passed: true, output: "" };
  }) as unknown as Parameters<typeof runCheckWithRetry>[2] extends { run?: infer R } ? R : never;
  return { run, calls };
}

test("failing test names are read from node:test, TAP, vitest and pytest output", () => {
  assert.deepEqual(failedTestNames(failOutput("the relay delivers fixtures")), ["the relay delivers fixtures"]);
  assert.deepEqual(failedTestNames("not ok 3 - export writes files\nok 4 - other"), ["export writes files"]);
  assert.deepEqual(failedTestNames(" × renders the panel 12ms"), ["renders the panel 12ms"]);
  assert.deepEqual(failedTestNames("FAILED tests/test_api.py::test_login - AssertionError"), ["tests/test_api.py::test_login - AssertionError"]);
  assert.deepEqual(failedTestNames("error TS2304: Cannot find name"), []);
});

test("a flaky test is retried once and reported; a real failure still fails", async () => {
  const flaky = fakeRun([{ passed: false, output: failOutput("relay test") }, { passed: true, output: "ℹ pass 10" }]);
  const ok = await runCheckWithRetry("npm test", ".", { run: flaky.run });
  assert.equal(ok.passed, true);
  assert.deepEqual(ok.flaky, ["relay test"]);
  assert.match(ok.output, /passed on retry; flaky: relay test/);
  assert.equal(flaky.calls.length, 2);

  const real = fakeRun([{ passed: false, output: failOutput("export test") }, { passed: false, output: failOutput("export test") }]);
  const bad = await runCheckWithRetry("npm test", ".", { run: real.run });
  assert.equal(bad.passed, false);
  assert.equal(bad.flaky, undefined);

  const types = fakeRun([{ passed: false, output: "error TS2304: Cannot find name 'x'" }]);
  assert.equal((await runCheckWithRetry("npm test", ".", { run: types.run })).passed, false);
  assert.equal(types.calls.length, 1, "a type error is never retried");

  const many = failOutput("a", "b", "c", "d");
  const broken = fakeRun([{ passed: false, output: many }]);
  assert.equal((await runCheckWithRetry("npm test", ".", { run: broken.run })).passed, false);
  assert.equal(broken.calls.length, 1, "many failures is a real break, not load");
  const known = fakeRun([{ passed: false, output: many }, { passed: true, output: "" }]);
  assert.equal((await runCheckWithRetry("npm test", ".", { run: known.run, known: new Set(["a", "b", "c", "d"]) })).passed, true, "known flaky tests are always retried");
});

test("flaky tests are recorded; three times in a week makes a fix item", async () => {
  const db = new DatabaseSync(":memory:");
  const now = Date.parse("2026-11-25T12:00:00Z");
  recordFlaky(db, "t", ["relay test"], "r1 T1", new Date(now - 10 * 86_400_000));
  recordFlaky(db, "t", ["relay test"], "r2 T1", new Date(now - 2 * 86_400_000));
  recordFlaky(db, "t", ["relay test"], "app update", new Date(now - 86_400_000));
  assert.deepEqual(flakyFixCandidates(db, "t", now), [], "only two this week");
  recordFlaky(db, "t", ["relay test", "export test"], "r3 T2", new Date(now));
  assert.deepEqual(flakyFixCandidates(db, "t", now), [{ name: "relay test", thisWeek: 3 }]);
  assert.deepEqual([...knownFlaky(db, "t")].sort(), ["export test", "relay test"]);
  assert.equal(knownFlaky(db, "other").size, 0);

  const root = mkdtempSync(join(tmpdir(), "cobble-flaky-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const added: unknown[][] = [];
    (service.autopilot as unknown as { addRoadmap: (...a: unknown[]) => Promise<unknown> }).addRoadmap = async (...a: unknown[]) => (added.push(a), { commit: "c", added: a[3] });
    for (let i = 0; i < 3; i++) service.teamStore.noteFlaky(team.id, ["relay test"], `r${i}`);
    assert.equal(await service.flakyFixTick(team.id), 1);
    assert.match(String((added[0]![3] as string[])[0]), /^Fix the flaky test “relay test”: it failed and then passed on a retry 3 times this week -- done when:/);
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /Flaky test added to the plan to fix: “relay test”/);
    assert.equal(await service.flakyFixTick(team.id), 0, "once per test per week");
    assert.deepEqual(parseControlCommand("which tests are flaky?"), { kind: "flaky-tests" });
    assert.match(service.flakyTestsText(team.id), /“relay test” — 3 this week, 3 in all/);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
