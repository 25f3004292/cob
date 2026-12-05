import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { perfHistory } from "../src/core/research/perf";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "cobble-startup-"));
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs", "guide.md"), "# Guide\nHow to run the app.\n");
  const service = new CobbleService(join(root, ".c.sqlite"), undefined, { teamWorktreeRoot: join(root, ".trees"), teamAdapters: {} });
  service.store.saveProfile("Owner", "");
  const team = service.store.createTeam("T", "Plan", root);
  service.store.set("activeTeamId", team.id);
  return { root, service, team };
}

test("background work waits for the first screen, then runs", async () => {
  const { root, service, team } = setup();
  try {
    service.waitForFirstScreen();
    const ran: string[] = [];
    service.afterFirstScreen(() => ran.push("tick"));
    service.afterFirstScreen(() => ran.push("updates"));
    assert.equal(await service.refreshDocs(team.id, true), null, "the document index is deferred");
    assert.deepEqual(ran, []);
    assert.equal(service.markFirstScreen(1234), 1234);
    assert.deepEqual(ran.slice(0, 2), ["tick", "updates"], "deferred work starts once the screen is up");
    await new Promise((r) => setTimeout(r, 300));
    const indexed = service.store.db.prepare("SELECT COUNT(*) AS n FROM team_doc_files WHERE team_id=?").get(team.id) as { n: number };
    assert.equal(indexed.n, 1, "the deferred document index ran");
    let later = false;
    service.afterFirstScreen(() => (later = true));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(later, true, "after the first screen, work runs at once");
    assert.equal(service.markFirstScreen(99), null, "measured once per start");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the startup time is kept with the performance research", async () => {
  const { root, service, team } = setup();
  try {
    service.setAppCommit("abcdef1234567890");
    service.waitForFirstScreen();
    service.markFirstScreen(1840.6, new Date("2026-11-25T10:00:00.000Z"));
    const history = perfHistory(service.store.db, team.id);
    assert.equal(history.length, 1);
    assert.deepEqual(history[0]!.metrics, [{ key: "startup.first_screen", value: 1841, unit: "ms" }]);
    assert.equal(history[0]!.version, "abcdef123456");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("without a screen (the background service, the CLI) nothing waits", async () => {
  const { root, service, team } = setup();
  try {
    let ran = false;
    service.afterFirstScreen(() => (ran = true));
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ran, true);
    assert.notEqual(await service.refreshDocs(team.id, true), null);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("panels load when first opened, and the app reports its first screen", () => {
  const panel = readFileSync("src/renderer/team-panel.tsx", "utf8");
  for (const name of ["GitPanel", "WhatsNewPanel", "AgentHealthPanel", "LogsPanel", "StagePanel"])
    assert.match(panel, new RegExp(`const ${name} = lazy\\(`), name);
  const app = readFileSync("src/renderer/app-hooks.ts", "utf8");
  assert.match(app, /window\.cobble\?\.firstScreen\?\.\(\)/);
  const main = readFileSync("src/main/main.ts", "utf8");
  assert.match(main, /service\.waitForFirstScreen\(\)/);
  assert.match(main, /service\.afterFirstScreen\(\(\) => \{\s+setTimeout\(tick/);
});
