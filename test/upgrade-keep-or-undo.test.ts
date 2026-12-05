import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core/store";
import { UpgradeLoop } from "../src/core/team/upgrade-loop";
import { installUpgrades, listUpgrades } from "../src/core/team/upgrades";
import { gitRevert, judgeUpgrade, undoNote } from "../src/core/team/keep-or-undo";
import { CobbleService } from "../src/core/service";

const m = (pairs: Record<string, number>, context = "Same fixture") => ({ metrics: Object.entries(pairs).map(([key, value]) => ({ key, value, unit: key.startsWith("tests") ? "count" : key.includes("bundle") || key.includes("memory") ? "bytes" : "ms" })), context });

test("the numbers decide: worse beyond the threshold is undone, small changes and other conditions are kept", () => {
  assert.deepEqual(judgeUpgrade(m({ "startup.first_screen": 2000 }), m({ "startup.first_screen": 2200 })), { keep: true, worse: [] }, "10% slower startup is within the 15% allowance");
  const slower = judgeUpgrade(m({ "startup.first_screen": 2000 }), m({ "startup.first_screen": 2600 }));
  assert.equal(slower.keep, false);
  assert.equal(slower.worse[0]!.label, "startup time");
  assert.equal(judgeUpgrade(m({ "tests.failing": 0 }), m({ "tests.failing": 1 })).keep, false, "any new failing test undoes it");
  assert.equal(judgeUpgrade(m({ "bundle.renderer": 1000 }), m({ "bundle.renderer": 1200 })).keep, false);
  assert.equal(judgeUpgrade(m({ "source.bytes": 100 }), m({ "source.bytes": 900 })).keep, true, "source size is not judged");
  assert.equal(judgeUpgrade(m({ "startup.first_screen": 2000 }, "PC A"), m({ "startup.first_screen": 9000 }, "PC B")).keep, true, "different conditions are not compared");
  assert.equal(judgeUpgrade(null, m({ "tests.failing": 3 })).keep, true, "nothing to compare with");
  assert.match(undoNote("Cache the plan reader", slower.worse), /^Undone: Cache the plan reader\. It made things worse — startup time went from 2000 to 2600 ms \(\+30%\) — so the change was reverted and the idea is marked as tried\.$/);
});

function loopWith(after: Record<string, number>) {
  const store = new Store(":memory:");
  installUpgrades(store.db);
  const said: string[] = [];
  const reverted: string[] = [];
  const loop = new UpgradeLoop({
    db: store.db,
    transaction: (fn) => store.transaction(fn),
    announce: (_t, text) => void said.push(text),
    measure: async (_w, phase) => (phase === "before" ? m({ "startup.first_screen": 2000, "tests.failing": 0 }) : m(after)),
    revert: async (_w, commit) => (reverted.push(commit), "revert123"),
  });
  return { store, loop, said, reverted };
}

async function land(loop: UpgradeLoop, item: string) {
  loop.proposal("t", item, "faster", ["finding:1"]);
  await loop.starting("t", item, "/ws");
  loop.started("t", item, "run-1");
  const row = loop.find("t", item)!;
  loop.checked(row, [{ name: "tests", passed: true, detail: "ok" }]);
  await loop.landed(loop.find("t", item)!, "merge123", "/ws");
}

test("a worse upgrade is reverted with a plain note; a neutral one is kept", async () => {
  const bad = loopWith({ "startup.first_screen": 3000, "tests.failing": 0 });
  await land(bad.loop, "Lazy-load the planner -- done when: x");
  assert.deepEqual(bad.reverted, ["merge123"]);
  const row = listUpgrades(bad.store.db, "t")[0]!;
  assert.equal(row.status, "undone");
  assert.equal(row.change, "revert123");
  assert.match(bad.said.at(-1)!, /^Undone: Lazy-load the planner\. It made things worse — startup time went from 2000 to 3000 ms \(\+50%\)/);
  assert.equal(bad.loop.tried("t", "Lazy-load the planner -- done when: x"), true, "marked as tried");

  const neutral = loopWith({ "startup.first_screen": 2050, "tests.failing": 0 });
  await land(neutral.loop, "Cache the plan -- done when: y");
  assert.deepEqual(neutral.reverted, []);
  assert.equal(listUpgrades(neutral.store.db, "t")[0]!.status, "landed");
  assert.match(neutral.said.at(-1)!, /^Landed: cache the plan\./i);
  assert.equal(neutral.loop.tried("t", "Cache the plan -- done when: y"), false);
});

test("the revert is a real commit that undoes the merge", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-undo-"));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, encoding: "utf8" }).trim();
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(root, "a.txt"), "one\n");
    git("add", ".");
    git("commit", "-qm", "base");
    git("checkout", "-q", "-b", "upgrade");
    writeFileSync(join(root, "a.txt"), "two\n");
    git("commit", "-qam", "upgrade");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "upgrade", "-m", "merge upgrade");
    const merge = git("rev-parse", "HEAD");
    const revert = await gitRevert(root, merge, "autopilot: undone: upgrade");
    assert.equal(readFileSync(join(root, "a.txt"), "utf8").trim(), "one");
    assert.equal(git("log", "-1", "--format=%s"), "autopilot: undone: upgrade");
    assert.equal(git("rev-parse", "HEAD"), revert);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a tried idea is not proposed again", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-undo-svc-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const item = "Lazy-load the planner -- done when: startup is faster";
    const finding = { text: "Startup is slow", sources: ["perf:startup"], confidence: 0.8, createdAt: new Date().toISOString() };
    assert.notEqual(await service.researchUpgrades(team.id, [item], finding), "", "proposed the first time");
    // It was built, landed and undone by its numbers.
    const row = listUpgrades(service.store.db, team.id)[0]!;
    service.store.db.prepare("UPDATE team_upgrades SET data=json_set(data, '$.status', 'undone') WHERE id=?").run(row.id);
    assert.equal(service.teamStore.upgrades.tried(team.id, row.proposal), true);
    assert.equal(await service.researchUpgrades(team.id, [item], finding), "", "not proposed again");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
