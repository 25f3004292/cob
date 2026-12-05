import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { findStuckWork } from "../src/core/team/stuck-work";
import type { TeamRun, TeamTask } from "../src/core/team/types";

const now = Date.parse("2026-11-22T10:00:00.000Z");
const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
function run(id: string, state: string, extra: Partial<TeamRun> = {}): TeamRun {
  return { id, teamId: "t", state, goal: `Backlog item: ${id} feature — done when: x`, updatedAt: at(1), createdAt: at(100), pendingNotes: [], ...extra } as unknown as TeamRun;
}

test("each kind of stuck work is found and named plainly; healthy work is not", () => {
  const runs = [
    run("paused", "paused", { updatedAt: at(150), pausedReason: "Cobble closed." }),
    run("brief-pause", "paused", { updatedAt: at(5) }),
    run("limit-over", "paused", { retryAt: at(3), updatedAt: at(60) }),
    run("limit-wait", "paused", { retryAt: new Date(now + 30 * 60_000).toISOString(), updatedAt: at(60) }),
    run("orphan", "running", { ownerSeen: at(25) }),
    run("alive", "running", { ownerSeen: at(1) }),
    run("failing", "running", { ownerSeen: at(1) }),
    run("done", "done", { updatedAt: at(500) }),
  ];
  const tasks: Record<string, TeamTask[]> = { failing: [{ id: "T2", title: "Make the export", state: "running" } as TeamTask] };
  const events = {
    failing: [1, 2, 3].map(() => ({ kind: "check", message: "T2: check failed", taskId: "T2" })),
  } as Record<string, { kind: string; message: string; taskId?: string }[]>;
  const found = findStuckWork({
    runs,
    tasks: (id) => tasks[id] ?? [],
    events: (id) => events[id] ?? [],
    lastUpdate: { status: "failed", message: "tests (test/a.test.ts)", at: at(10) },
    now,
  });
  const byKind = Object.fromEntries(found.map((f) => [f.kind + ":" + (f.runId ?? ""), f.text]));
  assert.match(byKind["paused:paused"]!, /^“paused feature” was paused for 3 hours \(Cobble closed\); it carries on now\.$/);
  assert.match(byKind["limit-over:limit-over"]!, /waiting for a usage limit that is over now/);
  assert.match(byKind["orphaned:orphan"]!, /has not been seen for 25 minutes/);
  assert.match(byKind["check-failing:failing"]!, /T2 “Make the export” has failed its check 3 times/);
  assert.match(byKind["update-failed:"]!, /last app update did not pass its checks \(tests \(test\/a\.test\.ts\)\)/);
  for (const healthy of ["paused:brief-pause", "paused:limit-wait", "orphaned:alive", "paused:done"])
    assert.equal(byKind[healthy], undefined, healthy);
  assert.equal(found.length, 5);
});

test("the watchdog says each finding once in Your chat and tells the planner about a failing task", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-stuck-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.teamStore.saveRun({ ...run("r1", "running", { ownerSeen: new Date().toISOString() }), teamId: team.id, workspace: root, updatedAt: new Date().toISOString() });
    service.teamStore.saveTask({ id: "T2", runId: "r1", title: "Make the export", state: "running", agent: "codex", role: "coder" } as unknown as TeamTask);
    for (let i = 0; i < 3; i++) service.teamStore.event("r1", "check", "T2: check failed", "T2");
    const forwarded: string[] = [];
    (service.agentTeam as unknown as { forwardFromChat: (r: string, i: string, m: string) => void }).forwardFromChat = (_r, instruction) => forwarded.push(instruction);
    const first = await service.watchStuckWork(team.id);
    assert.equal(first.length, 1);
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /T2 “Make the export” has failed its check 3 times/);
    assert.match(forwarded[0]!, /Do not retry it the same way/);
    assert.equal((await service.watchStuckWork(team.id)).length, 0, "said once");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
