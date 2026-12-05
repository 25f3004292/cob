import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareBuilds, twoApproaches, tryTwoWays, type Approach, type BuildResult, type TwoWaysDeps, type TwoWaysRecord } from "../src/core/team/two-ways";
import { CobbleService } from "../src/core/service";

const ITEM = "Proposed by research: Speed up plan reading, either cache the parsed plan in memory or read it through the git batch reader -- done when: plan reads are faster";

test("a proposal's two approaches are found", () => {
  assert.deepEqual(twoApproaches(ITEM)?.map((a) => a.text), ["cache the parsed plan in memory", "read it through the git batch reader"]);
  assert.deepEqual(twoApproaches("Option A: a worker thread for parsing; Option B: incremental parsing of changed lines -- done when: x")?.map((a) => a.label), ["A", "B"]);
  assert.equal(twoApproaches("Add a dark mode toggle -- done when: it switches"), null, "one way only: not split");
});

const build = (approach: Approach, passed: boolean, startup: number): BuildResult => ({
  approach,
  branch: `team/${approach.label.toLowerCase()}`,
  passed,
  measurement: { metrics: [{ key: "startup.first_screen", value: startup, unit: "ms" }], context: "Same fixture" },
});

function fakes(results: Record<"A" | "B", { passed: boolean; startup: number }>, options: { allowance?: number; auto?: boolean } = {}) {
  let allowance = options.allowance ?? 3;
  const built: string[] = [];
  const merged: string[] = [];
  const records: TwoWaysRecord[] = [];
  const said: string[] = [];
  const deps: TwoWaysDeps = {
    autoMode: () => options.auto ?? true,
    allowance: () => allowance,
    use: () => void allowance--,
    build: async (a) => (built.push(a.label), build(a, results[a.label].passed, results[a.label].startup)),
    merge: async (r) => (merged.push(r.branch), `commit-${r.approach.label}`),
    record: (e) => void records.push(e),
    announce: (t) => void said.push(t),
  };
  return { deps, built, merged, records, said, left: () => allowance };
}

test("both are built, the better is kept by its numbers, the other recorded", async () => {
  const f = fakes({ A: { passed: true, startup: 2400 }, B: { passed: true, startup: 1900 } });
  const out = await tryTwoWays(ITEM, f.deps);
  assert.equal(out.status, "kept-one");
  assert.deepEqual(f.built, ["A", "B"], "both built on separate branches");
  assert.deepEqual(f.merged, ["team/b"], "the faster one is merged");
  assert.equal(f.records[0]!.kept!.approach.label, "B");
  assert.equal(f.records[0]!.other!.branch, "team/a", "the other is recorded with its branch");
  assert.match(f.records[0]!.why, /approach B had the better numbers: startup\.first_screen 2400 vs 1900 ms/);
  assert.match(f.said[0]!, /tried two ways and kept approach B .* Approach A stays on team\/a\./);
  assert.equal(f.left(), 1, "two builds used from the daily limit");
});

test("passing beats failing; neither passing merges nothing", async () => {
  const f = fakes({ A: { passed: false, startup: 1000 }, B: { passed: true, startup: 9000 } });
  await tryTwoWays(ITEM, f.deps);
  assert.deepEqual(f.merged, ["team/b"]);
  assert.match(f.records[0]!.why, /approach A did not pass its checks/);
  const none = fakes({ A: { passed: false, startup: 1 }, B: { passed: false, startup: 1 } });
  assert.equal((await tryTwoWays(ITEM, none.deps)).status, "none-passed");
  assert.deepEqual(none.merged, []);
});

test("the daily limit is respected, and it only runs in auto mode", async () => {
  const one = fakes({ A: { passed: true, startup: 2000 }, B: { passed: true, startup: 1000 } }, { allowance: 1 });
  assert.equal((await tryTwoWays(ITEM, one.deps)).status, "single");
  assert.deepEqual(one.built, ["A"], "room for one build: only the first approach");
  assert.equal(one.left(), 0);
  const none = fakes({ A: { passed: true, startup: 1 }, B: { passed: true, startup: 1 } }, { allowance: 0 });
  assert.equal((await tryTwoWays(ITEM, none.deps)).status, "skipped");
  assert.deepEqual(none.built, []);
  const manual = fakes({ A: { passed: true, startup: 1 }, B: { passed: true, startup: 1 } }, { auto: false });
  assert.equal((await tryTwoWays(ITEM, manual.deps)).status, "skipped", "not in auto mode");
  assert.equal(compareBuilds(build({ label: "A", text: "a" }, true, 5), build({ label: "B", text: "b" }, true, 5)).winner.approach.label, "A", "a tie keeps the first");
});

test("the service records two-way tries and counts them against the daily limit", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-two-ways-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.store.set(`teamAutoMode:${team.id}`, true);
    const merged: string[] = [];
    const out = await service.tryTwoWays(team.id, ITEM, {
      build: async (a) => build(a, true, a.label === "A" ? 1500 : 2500),
      merge: async (r) => (merged.push(r.branch), "c1"),
    });
    assert.equal(out.status, "kept-one");
    assert.deepEqual(merged, ["team/a"]);
    assert.equal(service.twoWaysRecords(team.id)[0]!.kept!.approach.label, "A");
    const day = new Date().toISOString().slice(0, 10);
    assert.equal(service.store.setting(`teamAutomaticUpgrades:${team.id}:${day}`, 0), 2);
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /kept approach A/);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
