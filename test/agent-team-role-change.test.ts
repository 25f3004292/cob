import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { TeamOrchestrator } from "../src/core/team/orchestrator";
import type { TeamRun, TeamTask } from "../src/core/team/types";

test("a role change reaches running work: new planner takes over, queued tasks move", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-roles-"));
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", root);
  const ts = new TeamStore(store);
  ts.setRole(team.id, "planner", "codex");
  ts.setRole(team.id, "coder", "codex");
  const orchestrator = new TeamOrchestrator({
    teamStore: ts,
    adapters: {},
    worktreeRoot: join(root, "trees"),
    team: (id) => store.team(id),
  });
  const run = {
    id: "run1",
    teamId: team.id,
    goal: "Build",
    state: "paused",
    plannerTurns: 3,
    plannerSessionId: "codex-thread-1",
    pendingNotes: [],
    wakeRequested: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as unknown as TeamRun;
  ts.saveRun(run);
  const task = (id: string, state: string, agent = "codex") =>
    ({ id, runId: "run1", role: "coder", member: "coder1", agent, title: id, instructions: "", acceptance: [], dependsOn: [], state, attempt: 0, createdAt: "", sessionId: "s" }) as unknown as TeamTask;
  ts.saveTask(task("T1", "queued"));
  ts.saveTask(task("T2", "running"));
  ts.saveTask(task("T3", "done"));
  try {
    ts.setRole(team.id, "planner", "claude");
    assert.equal(orchestrator.roleChanged(team.id, "planner", "claude", "codex"), 1);
    const after = ts.run("run1")!;
    assert.equal(after.plannerAgent, "claude");
    assert.equal(after.plannerSwitchedFrom, "codex");
    assert.equal(after.plannerSessionId, undefined, "the old agent's session is not reused");
    assert.match(after.pendingNotes.at(-1)!, /taking over as planner: the user moved the planner role from codex to you/);
    assert.equal(after.wakeRequested, true);
    assert.equal(orchestrator.roleChanged(team.id, "planner", "claude", "claude"), 0, "no change, no note");

    assert.equal(orchestrator.roleChanged(team.id, "coder", "claude", "codex"), 1);
    const tasks = Object.fromEntries(ts.tasks("run1").map((t) => [t.id, t]));
    assert.equal(tasks.T1!.agent, "claude");
    assert.equal(tasks.T1!.sessionId, undefined);
    assert.equal(tasks.T2!.agent, "codex", "a running task finishes on its agent");
    assert.equal(tasks.T3!.agent, "codex");
  } finally {
    await orchestrator.close();
    store.db.close();
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* Windows locks */
    }
  }
});
