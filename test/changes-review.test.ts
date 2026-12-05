import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CobbleService } from "../src/core/service";
import { Autopilot } from "../src/core/team/autopilot";
import type { TeamOrchestrator } from "../src/core/team/orchestrator";
import { DEFAULT_BUDGET, type TeamRun, type TeamTask } from "../src/core/team/types";
import { ChangesView } from "../src/renderer/changes-panel";

const now = new Date().toISOString();

test("the Changes view lists each file with its diff, the task that changed it and its check", async () => {
  const root = await mkdtemp(join(tmpdir(), "cobble-changes-"));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, encoding: "utf8" });
  const service = new CobbleService(join(root, ".c.sqlite"), undefined, { teamWorktreeRoot: join(root, ".trees"), teamAdapters: {} });
  try {
    git("init", "-q", "-b", "main");
    await writeFile(join(root, "a.ts"), "export const a = 1;\n");
    await writeFile(join(root, "b.ts"), "export const b = 1;\n");
    git("add", "a.ts", "b.ts");
    git("commit", "-qm", "base");
    git("branch", "cobble/autopilot");
    git("checkout", "-q", "-b", "team/r1");
    await writeFile(join(root, "a.ts"), "export const a = 2;\n");
    await writeFile(join(root, "b.ts"), "export const b = 2;\n");
    git("commit", "-qam", "work");
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.teamStore.saveRun({ id: "r1aaaaaa-1", teamId: team.id, state: "done", goal: "Backlog item: Raise the numbers — done when: x", budget: DEFAULT_BUDGET, pendingNotes: [], runBranch: "team/r1", workspace: root, createdAt: now, updatedAt: now } as unknown as TeamRun);
    service.teamStore.saveTask({ id: "T1", runId: "r1aaaaaa-1", role: "coder", agent: "codex", title: "Raise a", state: "done", attempt: 1, createdAt: now, report: { files: ["a.ts"] }, check: { passed: true, output: "" } } as unknown as TeamTask);
    service.teamStore.saveTask({ id: "T2", runId: "r1aaaaaa-1", role: "coder", agent: "codex", title: "Raise b", state: "done", attempt: 1, createdAt: now, report: { files: ["b.ts"] }, check: { passed: false, output: "" } } as unknown as TeamTask);
    const changes = await service.runChanges("r1aaaaaa-1");
    assert.deepEqual(changes.files.map((f) => [f.path, f.task?.id, f.task?.checkPassed]), [["a.ts", "T1", true], ["b.ts", "T2", false]]);
    assert.match(changes.files[0]!.diff, /-export const a = 1;\n\+export const a = 2;/);
    const html = renderToStaticMarkup(React.createElement(ChangesView, { changes: { ...changes, held: true }, onApprove: () => undefined, onReject: () => undefined }));
    assert.match(html, /<code>a\.ts<\/code><span class="changes-task"> · T1 Raise a · check passed<\/span>/);
    assert.match(html, /T2 Raise b · check failed/);
    assert.match(html, /Approve and merge<\/button>/);
    assert.match(html, /aria-label="Reason for rejecting"/);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "cobble-hold-"));
  const plan = join(root, "docs", "BACKLOG.md");
  await mkdir(join(root, "docs"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  service.store.saveProfile("Owner", "");
  const team = service.store.createTeam("T", "Plan", root);
  service.store.set("activeTeamId", team.id);
  await writeFile(plan, "# Plan\n- [ ] Raise the numbers -- done when: tested\n");
  const run = { id: "r1aaaaaa-1", teamId: team.id, state: "done", goal: "Backlog item: Raise the numbers -- done when: tested", workspace: root, runBranch: "team/r1", checkCommand: "x", budget: DEFAULT_BUDGET, pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun;
  service.teamStore.saveRun(run);
  let merges = 0;
  const orchestrator = { snapshot: () => ({ run, tasks: [] }), startRun: async () => run } as unknown as TeamOrchestrator;
  const pilot = new Autopilot({
    orchestrator,
    team: () => team,
    worktreeRoot: join(root, "trees"),
    review: (teamId, r, item) => service.reviewDecision(teamId, r, item),
  });
  const b = pilot as unknown as { git: (cwd: string, ...a: string[]) => Promise<string>; backlogFile: () => Promise<string>; prepare: () => Promise<{ path: string }>; resumeBase: () => Promise<undefined> };
  pilot.path = () => root;
  b.prepare = async () => ({ path: root });
  b.backlogFile = async () => plan;
  b.resumeBase = async () => undefined;
  b.git = async (_c, ...args) => {
    if (args.includes("MERGE_HEAD")) throw new Error("No merge in progress");
    if (args.includes("status")) return "";
    if (args.includes("rev-list")) return "1";
    if (args.includes("diff")) return "";
    if (args.includes("--no-commit")) merges++;
    return "commit";
  };
  const hooks = service as unknown as { autopilot: Autopilot; planBacklog: () => Promise<{ text: string }>; trackedWork: () => Promise<never[]>; runChanges: () => Promise<unknown> };
  hooks.autopilot = pilot;
  hooks.planBacklog = async () => ({ text: await readFile(plan, "utf8") });
  hooks.trackedWork = async () => [];
  hooks.runChanges = async () => ({ files: [{ path: "a.ts", diff: "" }] });
  return { root, plan, service, team, pilot, run, merges: () => merges };
}

test("with the hold on: a finished run waits, merges only on Approve, and Reject flags it with the note", async () => {
  const h = await harness();
  try {
    h.service.setHoldForReview(true, h.team.id);
    const [item] = await h.pilot.open(h.team.id, "docs/BACKLOG.md");
    const outcome = await h.pilot.complete(h.team.id, h.run, item!, "docs/BACKLOG.md");
    assert.equal(outcome.status, "held");
    assert.equal(h.merges(), 0, "not merged");
    assert.match(await readFile(h.plan, "utf8"), /^- \[r\] Raise the numbers -- done when: tested \(waiting for your review of run r1aaaaaa\)$/m);
    assert.deepEqual(h.service.heldRuns(h.team.id), ["r1aaaaaa-1"]);
    assert.match(h.service.teamStore.projectChatMessages(h.team.id).at(-1)!.text, /is ready and waits for your review: 1 file changed in run r1aaaaaa\. Open Changes/);
    assert.match(await h.service.approveRun("r1aaaaaa-1"), /^Approved: “Raise the numbers” is merged\.$/);
    assert.equal(h.merges(), 1, "merged after Approve");
    assert.match(await readFile(h.plan, "utf8"), /^- \[x\] Raise the numbers/m);
    assert.deepEqual(h.service.heldRuns(h.team.id), []);
  } finally {
    await h.service.close();
    await rm(h.root, { recursive: true, force: true });
  }
  const r = await harness();
  try {
    r.service.setHoldForReview(true, r.team.id);
    const [item] = await r.pilot.open(r.team.id, "docs/BACKLOG.md");
    await r.pilot.complete(r.team.id, r.run, item!, "docs/BACKLOG.md");
    await assert.rejects(r.service.rejectRun("r1aaaaaa-1", " "), /Say what is wrong/);
    assert.match(await r.service.rejectRun("r1aaaaaa-1", "the numbers should round down"), /Rejected: “Raise the numbers” was not merged\. Your note goes to the planner with the item: the numbers should round down/);
    assert.equal(r.merges(), 0);
    assert.match(await readFile(r.plan, "utf8"), /^- \[!\] Raise the numbers -- done when: tested — needs attention: Rejected in review: the numbers should round down; branch team\/r1 is kept$/m);
  } finally {
    await r.service.close();
    await rm(r.root, { recursive: true, force: true });
  }
});

test("with the hold off, nothing is held", async () => {
  const h = await harness();
  try {
    const [item] = await h.pilot.open(h.team.id, "docs/BACKLOG.md");
    const outcome = await h.pilot.complete(h.team.id, h.run, item!, "docs/BACKLOG.md");
    assert.equal(outcome.status, "merged");
    assert.equal(h.merges(), 1);
    assert.deepEqual(h.service.heldRuns(h.team.id), []);
  } finally {
    await h.service.close();
    await rm(h.root, { recursive: true, force: true });
  }
});
