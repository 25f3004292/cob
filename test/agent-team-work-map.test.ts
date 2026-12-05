import test from "node:test";
import assert from "node:assert/strict";
import { areaOf, overlapsWith, workMapText, workSummary, plannerWorkMap, type WorkItem } from "../src/core/team/work-map";
import { cleanRoomWork } from "../src/core/team/room";
import { controlStatusPlain, parseControlCommand } from "../src/core/team/control-commands";

const item = (over: Partial<WorkItem>): WorkItem => ({
  who: "Rahul", mine: false, runId: "r2", taskId: "T1", title: "Navbar dropdown menu", area: "frontend", files: [], state: "running", ...over,
});

test("Pebble sorts work into areas from files first, then words", () => {
  assert.equal(areaOf({ title: "x", files: ["src/renderer/navbar.tsx", "src/renderer/nav.css"] }), "frontend");
  assert.equal(areaOf({ title: "x", files: ["src/server/api/users.ts"] }), "backend");
  assert.equal(areaOf({ title: "x", files: ["test/a.test.ts"] }), "tests");
  assert.equal(areaOf({ title: "Add a dark mode toggle to the settings page" }), "frontend");
  assert.equal(areaOf({ title: "Login endpoint with rate limiting" }), "backend");
  assert.equal(areaOf({ title: "Deploy previews to Netlify" }), "infra");
  assert.equal(areaOf({ title: "Something vague" }), "other");
});

test("Pebble spots duplicate work: same files, or same area and title words", () => {
  const items = [item({}), item({ taskId: "T2", title: "Payments webhook", area: "backend", files: ["src/server/pay.ts"] })];
  assert.match(overlapsWith({ title: "Navbar dropdown for mobile" }, items)[0]!.reason, /same frontend work \(navbar, dropdown\)/);
  assert.match(overlapsWith({ title: "Refactor billing", files: ["src/server/pay.ts"] }, items)[0]!.reason, /both change src\/server\/pay\.ts/);
  assert.equal(overlapsWith({ title: "Footer links" }, items).length, 0);
  assert.equal(overlapsWith({ title: "Navbar dropdown" }, [item({ state: "done" })]).length, 0, "finished work is not a clash");
});

test("one picture of who works on what, grouped by area", () => {
  const items = [
    item({}),
    item({ who: "you", mine: true, runId: "r1", taskId: "T3", title: "Settings page", member: "coder1" }),
    item({ taskId: "T4", title: "Users API", area: "backend" }),
    item({ taskId: "T5", title: "Old", area: "backend", state: "done" }),
  ];
  assert.equal(workSummary(items), "Frontend: 2 · Backend: 1");
  const text = workMapText(items);
  assert.match(text, /^Frontend \(2\):\n- Navbar dropdown menu — Rahul\n- Settings page — you, coder1\nBackend \(1\):\n- Users API — Rahul$/);
  const forPlanner = plannerWorkMap(items, "r1");
  assert.match(forPlanner, /Team work map \(from Pebble/);
  assert.doesNotMatch(forPlanner, /Settings page/, "a planner is not shown its own run");
  assert.equal(plannerWorkMap([item({ runId: "r1" })], "r1"), "");
});

test("status shows the team line; 'who is working on what' asks for the map", () => {
  const status = controlStatusPlain({ team: "Frontend: 2 · Backend: 1", runs: [], autopilot: { active: false }, daemon: { running: false }, queue: [], lastMerges: [], usage: {} } as never);
  assert.match(status, /Across the team: Frontend: 2 · Backend: 1 \(say “who is working on what”/);
  for (const t of ["who is working on what?", "work map", "who is doing what"])
    assert.deepEqual(parseControlCommand(t), { kind: "work" }, t);
});

test("teammates' shared work is cleaned and bounded", () => {
  const work = cleanRoomWork([
    { taskId: "T1", title: "Navbar", area: "frontend", files: ["src/a.tsx", "../etc/passwd"], state: "running", agent: "codex" },
    { taskId: "bad id!", title: "x", state: "running" },
    { taskId: "T2", title: "Done thing", state: "done" },
    { taskId: "T3", title: "Weird area", area: "kitchen", state: "queued" },
    ...Array.from({ length: 50 }, (_, i) => ({ taskId: `X${i}`, title: "t", state: "queued" })),
  ]);
  assert.deepEqual(work[0], { taskId: "T1", title: "Navbar", area: "frontend", files: ["src/a.tsx"], state: "running", agent: "codex" });
  assert.equal(work[1]!.area, "other");
  assert.ok(work.every((w) => w.taskId !== "bad id!" && w.taskId !== "T2"));
  assert.ok(work.length <= 40);
  assert.deepEqual(cleanRoomWork("nope"), []);
});
