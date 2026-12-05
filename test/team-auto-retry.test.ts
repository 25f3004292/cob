import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { retryAppHubTarget } from "../src/core/team/app-hub";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { DEFAULT_BUDGET, type TeamRun, type TeamTask } from "../src/core/team/types";

const now = new Date().toISOString();
function run(teamId: string, extra: Partial<TeamRun> = {}): TeamRun {
  return { id: "r1", teamId, state: "paused", goal: "Backlog item: The upgrade loop — done when: x", budget: { ...DEFAULT_BUDGET, maxAttempts: 2 }, pendingNotes: [], createdAt: now, updatedAt: now, ...extra } as unknown as TeamRun;
}
function task(extra: Partial<TeamTask> = {}): TeamTask {
  return { id: "T3", runId: "r1", role: "coder", agent: "claude", title: "Wire it", state: "failed", attempt: 2, error: "Exited with code 1", createdAt: now, ...extra } as unknown as TeamTask;
}

test("a retry you ask for always works, even after the automatic tries are used up", async () => {
  const store = new Store(":memory:");
  const ts = new TeamStore(store);
  try {
    store.saveProfile("Owner", "");
    const team = store.createTeam("T", "Plan", "");
    ts.saveRun(run(team.id));
    ts.saveTask(task());
    const resumed: string[] = [];
    await retryAppHubTarget(ts, team.id, "r1", () => false, async (id) => void resumed.push(id));
    const t = ts.tasks("r1")[0]!;
    assert.deepEqual([t.state, t.attempt, t.error], ["queued", 0, undefined]);
    assert.deepEqual(resumed, ["r1"]);
  } finally {
    store.db.close();
  }
});

test("a task that failed because of its agent is retried by itself on a working agent, at most twice a day", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-auto-retry-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.setTeamRole("coder", "codex");
    service.signedOut.add("claude");
    const resumed: string[] = [];
    (service as unknown as { teamRunCommand: (id: string, c: string) => Promise<void> }).teamRunCommand = async (id, c) => void (c === "resume" && resumed.push(id));
    service.teamStore.saveRun({ ...run(team.id), workspace: root } as TeamRun);
    service.teamStore.saveTask(task());
    assert.equal(await service.autoRetryFailedTasks(team.id), 1);
    const t = service.teamStore.tasks("r1")[0]!;
    assert.deepEqual([t.state, t.agent, t.attempt], ["queued", "codex", 0], "moved off the signed-out agent");
    assert.deepEqual(resumed, ["r1"]);
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /“The upgrade loop” had a task fail because of the agent \(T3 on Claude\); retried by itself on Codex\./);
    // It fails again, twice: the third time waits for tomorrow.
    for (const expected of [1, 0]) {
      service.teamStore.saveTask({ ...service.teamStore.tasks("r1")[0]!, state: "failed", error: "Timed out" });
      service.teamStore.saveRun({ ...service.teamStore.run("r1")!, state: "paused" });
      assert.equal(await service.autoRetryFailedTasks(team.id), expected);
    }
    // A task that failed on its own merits (a real bug) is left to the planner.
    service.teamStore.saveTask({ ...task({ id: "T4", error: "The check failed: 3 tests" }), agent: "codex" });
    assert.equal(await service.autoRetryFailedTasks(team.id, Date.now() + 86_400_000), 1, "T3 again the next day, T4 not");
    assert.equal(service.teamStore.tasks("r1").find((t) => t.id === "T4")!.state, "failed");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the fallback never hands roles to a signed-out agent", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-signed-out-"));
  const fake = (id: "claude" | "codex" | "gemini") => ({ id, detect: async () => ({ agent: id, installed: true }), run: async () => ({ exitCode: 0, durationMs: 1, finalText: "" }) });
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: { claude: fake("claude"), codex: fake("codex"), gemini: fake("gemini") } });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.setTeamRole("planner", "codex");
    service.setTeamRole("coder", "codex");
    service.store.set(`teamLimitFallback:${team.id}`, "claude");
    service.signedOut.add("claude");
    (service as unknown as { askAboutLimit: (t: string, a: string) => void }).askAboutLimit(team.id, "codex");
    assert.equal(service.teamStore.roles(team.id).coder, "gemini", "not switched to a signed-out Claude; an agent that can work takes over");
    assert.doesNotMatch(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /Claude is now/i);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
