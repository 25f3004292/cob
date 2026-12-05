import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFactQuestion, factAnswer } from "../src/core/team/facts";
import { parseControlCommand } from "../src/core/team/control-commands";
import { CobbleService } from "../src/core/service";
import type { TeamRun } from "../src/core/team/types";

test("questions about the build plan get the plan, not a status line", () => {
  for (const text of [
    "what's the build plan?",
    "what features are left?",
    "what are you working on next?",
    "tell me what features are not completed from our build plan",
    "what will you build next?",
    "what's next?",
  ])
    assert.deepEqual(parseFactQuestion(text), { topic: "plan" }, text);
  assert.equal(parseFactQuestion("add dark mode to the build plan"), null, "work requests still go to Cobble");
  const plan = {
    running: [{ label: "Accept suggestions by typing" }],
    next: [{ label: "Pebble holds clashing work" }, { label: "Clean data export" }],
    attention: [{ label: "Deploy preview", note: "needs a sign-in" }],
    done: [{ label: "A" }, { label: "B" }],
  };
  assert.equal(
    factAnswer({ topic: "plan" }, { plan, members: [], doneItems: [], doneRuns: [] }),
    [
      "Working on now: Accept suggestions by typing.",
      "Next in the build plan (2): 1. Pebble holds clashing work  2. Clean data export.",
      "Needs attention: Deploy preview (needs a sign-in).",
      "Done so far: 2 items.",
    ].join("\n"),
  );
  assert.match(
    factAnswer({ topic: "plan" }, { plan: { running: [], next: [], attention: [], done: [{ label: "A" }] }, members: [], doneItems: [], doneRuns: [] }),
    /^Everything in the build plan is done \(1 items\)\. Tell me what to build next, or say “auto mode on”/,
  );
});

test("plain words switch Keep building on and off", () => {
  for (const text of ["Turn on Auto Pilot.", "turn on autopilot", "autopilot on", "keep building", "start working"])
    assert.deepEqual(parseControlCommand(text), { kind: "keep-building", on: true }, text);
  for (const text of ["turn off autopilot", "autopilot off", "stop building"])
    assert.deepEqual(parseControlCommand(text), { kind: "keep-building", on: false }, text);
  assert.equal(parseControlCommand("start autopilot 2 at a time")!.kind, "autopilot", "the explicit form still works");
});

test("Keep building: stays on, finished runs get merged, and it says plainly when it cannot start", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-keep-"));
  const work = join(root, "work");
  mkdirSync(join(work, "docs"), { recursive: true });
  const item = "Footer links — done when: test passes in test/footer.test.ts";
  writeFileSync(join(work, "docs", "BACKLOG.md"), `- [ ] ${item}\n- [x] Old thing\n`);
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", work);
    service.store.set("activeTeamId", team.id);
    const now = new Date().toISOString();
    service.teamStore.saveRun({ id: "finished", teamId: team.id, state: "done", goal: `Backlog item: ${item}\n\nThis item comes from docs/BACKLOG.md.`, pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun);
    service.teamStore.saveRun({ id: "old", teamId: team.id, state: "done", goal: "Backlog item: Old thing", pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun);
    const completed: [string, string][] = [];
    (service as unknown as { completeAutopilotRun: (id: string, o: { item: string }) => Promise<object> }).completeAutopilotRun = async (id, o) => {
      completed.push([id, o.item]);
      return { status: "merged" };
    };
    assert.equal(await service.reconcileFinishedRuns(team.id), 1);
    assert.deepEqual(completed, [["finished", item]], "only the finished run whose item is still open");

    assert.equal(service.keepBuilding(), false);
    const reply = await service.setKeepBuilding(true);
    assert.equal(service.keepBuilding(), true, "it stays on");
    assert.match(reply, /^Keep building is on, but the team could not start: /, "no planner yet: says so plainly");
    const off = await service.setKeepBuilding(false);
    assert.equal(service.keepBuilding(), false);
    assert.match(off, /^Keep building is off\./);
  } finally {
    await service.close();
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* Windows locks */
    }
  }
});

test("the Agent Team page passes every chat function to the chat", () => {
  const chat = readFileSync("src/renderer/team-chat.tsx", "utf8");
  const panel = readFileSync("src/renderer/team-panel.tsx", "utf8");
  const type = /type ChatApi = [\s\S]*?>;\s*\n/.exec(chat)![0];
  const names = [...type.matchAll(/"(\w+)"/g)].map((m) => m[1]!);
  assert.ok(names.includes("onTeamPartial") && names.includes("setTeamKeepBuilding"));
  for (const name of names)
    assert.match(panel, new RegExp(`\\b${name}: desktop\\.${name}\\b`), `team-panel.tsx does not pass ${name}`);
});

test("a finished run with a very long backlog item is still merged", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-keep-long-"));
  const work = join(root, "work");
  mkdirSync(join(work, "docs"), { recursive: true });
  const item = `Long item ${"word ".repeat(260)}— done when: test passes in test/long.test.ts`;
  writeFileSync(join(work, "docs", "BACKLOG.md"), `- [ ] ${item}\n`);
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", work);
    service.store.set("activeTeamId", team.id);
    const now = new Date().toISOString();
    service.teamStore.saveRun({ id: "long", teamId: team.id, state: "done", goal: `Backlog item: ${item}\n\nThis item comes from docs/BACKLOG.md.`, pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun);
    const completed: string[] = [];
    (service as unknown as { completeAutopilotRun: (id: string, o: { item: string }) => Promise<object> }).completeAutopilotRun = async (_id, o) => {
      completed.push(o.item);
      return { status: "merged" };
    };
    assert.ok(item.length > 1000);
    assert.equal(await service.reconcileFinishedRuns(team.id), 1);
    assert.equal(completed[0]!.length, 1000, "passed as the backlog reader sees it");
  } finally {
    await service.close();
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* Windows locks */
    }
  }
});

test("Keep building resumes paused work first, then starts the next items", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-keep-paused-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const now = new Date().toISOString();
    const later = new Date(Date.now() + 3_600_000).toISOString();
    service.teamStore.saveRun({ id: "paused", teamId: team.id, state: "paused", goal: "Backlog item: Export", pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun);
    service.teamStore.saveRun({ id: "limit", teamId: team.id, state: "paused", retryAt: later, goal: "Backlog item: Other", pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun);
    const resumed: string[] = [];
    (service as unknown as { teamRunCommand: (id: string, c: string) => Promise<void> }).teamRunCommand = async (id, c) => {
      if (c === "resume") resumed.push(id);
    };
    service.store.set(`teamKeepBuilding:${team.id}`, true);
    const reply = await service.keepBuildingTick(team.id, true);
    assert.deepEqual(resumed, ["paused"], "a run waiting for a usage limit keeps waiting");
    assert.match(reply, /^Keep building is on\. Resumed 1 paused run\. /, "and Autopilot starts straight after, adopting it");
    // Work that is not from the build plan still finishes first.
    service.teamStore.saveRun({ id: "manual", teamId: team.id, state: "running", goal: "A manual run", pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun);
    assert.match(await service.keepBuildingTick(team.id, true), /finishes its current work first/);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("background jobs (research, data syncs, notices, limit switch-backs) run while the team is working", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-tick-busy-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.store.set(`teamKeepBuilding:${team.id}`, true);
    const ran: string[] = [];
    const s = service as unknown as Record<string, unknown>;
    s.autopilotStatus = () => ({ active: true });
    s.researchTick = async () => (ran.push("research"), null);
    s.syncDueSources = async () => (ran.push("sync"), 0);
    s.switchBackAfterLimit = () => (ran.push("switch-back"), false);
    s.announcePrFixes = () => (ran.push("pr-fixes"), 0);
    s.announceFixesIn = async () => (ran.push("fix-in"), 0);
    s.reconcileFinishedRuns = async () => 0;
    assert.equal(await service.keepBuildingTick(team.id, true), "Keep building is on. The team is already working.");
    assert.deepEqual(ran.sort(), ["fix-in", "pr-fixes", "research", "switch-back", "sync"]);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
