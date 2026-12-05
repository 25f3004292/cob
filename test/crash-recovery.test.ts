import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanUiState, markCleanExit, markerFile, previousCrash, readRunning, writeRunning } from "../src/core/crash-recovery";
import { CobbleService } from "../src/core/service";
import { DEFAULT_BUDGET, type TeamRun } from "../src/core/team/types";

const dead = () => false;

test("a clean quit leaves nothing to recover; a crash leaves the marker", () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-crash-"));
  const data = join(root, "c.sqlite");
  try {
    assert.equal(previousCrash(data, dead), null, "first start: nothing");
    writeRunning(data, { pid: 999_999, startedAt: "2026-11-25T10:00:00Z", ui: { tab: "Agents" }, doing: "idle" });
    markCleanExit(data);
    assert.equal(previousCrash(data, dead), null, "clean quit: nothing");
    writeRunning(data, { pid: 999_999, startedAt: "2026-11-25T10:00:00Z", ui: { tab: "Teams" }, doing: "checking a task" });
    assert.equal(previousCrash(data, () => true), null, "another Cobble that is still running is not a crash");
    const crash = previousCrash(data, dead);
    assert.equal(crash?.doing, "checking a task");
    assert.deepEqual(crash?.ui, { tab: "Teams" });
    assert.deepEqual(cleanUiState({ tab: "Nope", panels: ["git", "evil", "git"] }), { panels: ["git"] }, "only known screens");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("after a crash: the state is restored, runs go on in the background service, and the crash is logged", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-crash-"));
  const data = join(root, "c.sqlite");
  let launched = 0;
  const before = new CobbleService(data, undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  let after: CobbleService | undefined;
  try {
    before.store.saveProfile("Owner", "");
    const team = before.store.createTeam("T", "Plan", root);
    before.store.set("activeTeamId", team.id);
    const now = new Date().toISOString();
    before.teamStore.saveRun({ id: "r1aaaaaa-1", teamId: team.id, state: "running", goal: "Backlog item: Export — done when: x", budget: DEFAULT_BUDGET, pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun);
    before.recoverFromCrash(dead);
    before.setUiState({ tab: "Teams", panels: ["logs", "git"] });
    before.doing = "merging a task";
    before.setUiState({});
    const marker = readRunning(data)!;
    assert.equal(marker.doing, "merging a task");
    assert.deepEqual(marker.runs?.map((r) => r.id), ["r1aaaaaa-1"]);
    // Crash: the process is gone without a clean quit (no markCleanExit), and
    // the marker names a process that no longer exists.
    await before.close();
    const text = readFileSync(markerFile(data), "utf8").replace(`"pid":${process.pid}`, '"pid":999999');
    writeFileSync(markerFile(data), text);

    after = new CobbleService(data, undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {}, launchTeamDaemon: () => void launched++ } as never);
    const crash = after.recoverFromCrash(dead);
    assert.ok(crash, "the crash is noticed");
    assert.equal(launched, 1, "the background service takes over the run that was going");
    assert.deepEqual(after.uiState(), { tab: "Teams", panels: ["logs", "git"] }, "the screen reopens where it was");
    const log = readFileSync(`${data}.app.log`, "utf8");
    assert.match(log, /\[error\] Cobble closed unexpectedly/);
    assert.match(log, /It was doing: merging a task\. Screen: Teams with logs, git open\. Runs: Export \(r1aaaaaa, running\)/);
    assert.match(after.teamStore.projectChatMessages(team.id).at(-1)!.text, /Cobble closed unexpectedly around .*the run that was going carries on/);
    assert.equal(readRunning(data)?.pid, process.pid, "this start is now the running one");
    assert.equal(after.recoverFromCrash(() => true), null, "no crash to report twice");
    markCleanExit(data);
    assert.equal(existsSync(markerFile(data)), false);
  } finally {
    await after?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
