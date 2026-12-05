/**
 * CobbleService methods: see changes before they reach your app. A Changes
 * view for each run (files, diffs, the task that made each change and its
 * check), and "Hold work for my review": a finished run waits for Approve
 * (then merges) or Reject (then is flagged with the user's note).
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CobbleService } from "./service";
import type { TeamRun } from "./team/types";
import type { BacklogItem } from "./team/autopilot";
import { AUTOPILOT_BRANCH } from "./team/autopilot";
import { DEFAULT_BACKLOG } from "./service";

export interface ChangedFile {
  path: string;
  diff: string;
  task?: { id: string; title: string; checkPassed?: boolean };
}

export interface RunChanges {
  runId: string;
  goal: string;
  state: string;
  held: boolean;
  files: ChangedFile[];
}

export interface ReviewMethods {
  /** Whether finished work waits for the user's review before it merges. */
  holdForReview(this: CobbleService, teamId?: string): boolean;
  setHoldForReview(this: CobbleService, on: boolean, teamId?: string): boolean;
  /** Runs waiting for review, newest first. */
  heldRuns(this: CobbleService, teamId?: string): string[];
  /** Autopilot asks this before merging a finished run. */
  reviewDecision(this: CobbleService, teamId: string, run: TeamRun, item: BacklogItem): Promise<"approved" | "hold">;
  /** A run's changes: each file with its diff, the task that changed it and that task's check. */
  runChanges(this: CobbleService, runId: string, maxFileChars?: number): Promise<RunChanges>;
  approveRun(this: CobbleService, runId: string): Promise<string>;
  rejectRun(this: CobbleService, runId: string, note: string): Promise<string>;
}

const shortGoal = (goal: string) => goal.replace(/^Backlog item:\s*/i, "").split(/ — done when:| -- done when:|: /)[0]!.slice(0, 80);

export const reviewMethods: ReviewMethods = {
  holdForReview(this: CobbleService, teamId: string = this.teamId()): boolean {
    return this.store.setting<boolean>(`teamHoldForReview:${teamId}`, false) === true;
  },

  setHoldForReview(this: CobbleService, on: boolean, teamId: string = this.teamId()): boolean {
    this.store.set(`teamHoldForReview:${teamId}`, on === true);
    this.teamStore.projectChat(teamId, {
      author: "cobble",
      kind: "message",
      text: on ? "Hold work for my review is on: finished work waits for your Approve before it reaches your app." : "Hold work for my review is off: finished work that passes its checks merges by itself.",
    });
    this.emit("team", null);
    return on === true;
  },

  heldRuns(this: CobbleService, teamId: string = this.teamId()): string[] {
    return this.store.setting<string[]>(`teamHeldRuns:${teamId}`, []) ?? [];
  },

  async reviewDecision(this: CobbleService, teamId: string, run: TeamRun, item: BacklogItem): Promise<"approved" | "hold"> {
    const approved = this.store.setting<string[]>(`teamApprovedRuns:${teamId}`, []) ?? [];
    if (approved.includes(run.id)) {
      this.store.set(`teamApprovedRuns:${teamId}`, approved.filter((id) => id !== run.id));
      return "approved";
    }
    if (!this.holdForReview(teamId)) return "approved";
    const held = this.heldRuns(teamId);
    if (!held.includes(run.id)) this.store.set(`teamHeldRuns:${teamId}`, [run.id, ...held].slice(0, 50));
    const files = await this.runChanges(run.id, 0).then((c) => c.files.length).catch(() => 0);
    this.teamStore.projectChat(teamId, {
      author: "cobble",
      kind: "message",
      text: `“${shortGoal(item.text)}” is ready and waits for your review: ${files} file${files === 1 ? "" : "s"} changed in run ${run.id.slice(0, 8)}. Open Changes to approve or reject it.`,
    });
    this.emit("team", null);
    return "hold";
  },

  async runChanges(this: CobbleService, runId: string, maxFileChars: number = 6_000): Promise<RunChanges> {
    const run = this.teamStore.run(runId);
    if (!run) throw new Error("That run is gone.");
    const workspace = run.workspace ?? this.workspaceOf(run.teamId);
    const git = (...args: string[]) => promisify(execFile)(this.gitBinary, ["-C", workspace, ...args], { windowsHide: true, maxBuffer: 8_000_000, timeout: 30_000 }).then((r) => r.stdout);
    const range = `${AUTOPILOT_BRANCH}...${run.runBranch}`;
    const paths = (await git("diff", "--name-only", "--no-renames", range).catch(() => "")).split(/\r?\n/).filter(Boolean).slice(0, 200);
    const tasks = this.teamStore.tasks(runId);
    const files: ChangedFile[] = [];
    for (const path of paths) {
      const diff = maxFileChars > 0 ? await git("diff", "--no-ext-diff", "--no-textconv", range, "--", path).catch(() => "") : "";
      const task = [...tasks].reverse().find((t) => (t.report?.files ?? t.files ?? t.drift?.paths ?? []).some((f) => f.replace(/\\/g, "/") === path));
      files.push({
        path,
        diff: diff.length > maxFileChars ? `${diff.slice(0, maxFileChars)}\n…[diff shortened]` : diff,
        ...(task ? { task: { id: task.id, title: task.title, ...(task.check ? { checkPassed: task.check.passed } : {}) } } : {}),
      });
    }
    return { runId, goal: shortGoal(run.goal), state: run.state, held: this.heldRuns(run.teamId).includes(runId), files };
  },

  async approveRun(this: CobbleService, runId: string): Promise<string> {
    const run = this.teamStore.run(runId);
    if (!run) throw new Error("That run is gone.");
    const teamId = run.teamId;
    this.store.set(`teamHeldRuns:${teamId}`, this.heldRuns(teamId).filter((id) => id !== runId));
    this.store.set(`teamApprovedRuns:${teamId}`, [...(this.store.setting<string[]>(`teamApprovedRuns:${teamId}`, []) ?? []), runId]);
    const item = await this.autopilot.releaseHeld(teamId, DEFAULT_BACKLOG, runId);
    if (!item) throw new Error("That work is no longer waiting for review.");
    const outcome = await this.completeAutopilotRun(runId, { item });
    const text = outcome.status === "merged" ? `Approved: “${shortGoal(run.goal)}” is merged.` : `Approved, but it could not merge: ${outcome.message}`;
    this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text });
    this.emit("team", null);
    return text;
  },

  async rejectRun(this: CobbleService, runId: string, note: string): Promise<string> {
    const run = this.teamStore.run(runId);
    if (!run) throw new Error("That run is gone.");
    const why = String(note ?? "").trim().slice(0, 500);
    if (why.length < 3) throw new Error("Say what is wrong, so the planner can fix it.");
    const teamId = run.teamId;
    this.store.set(`teamHeldRuns:${teamId}`, this.heldRuns(teamId).filter((id) => id !== runId));
    const item = await this.autopilot.releaseHeld(teamId, DEFAULT_BACKLOG, runId);
    if (!item) throw new Error("That work is no longer waiting for review.");
    await this.autopilot.flagItem(teamId, DEFAULT_BACKLOG, item, `Rejected in review: ${why}; branch ${run.runBranch} is kept`);
    this.teamStore.event(runId, "review_rejected", `Rejected in review: ${why}`);
    const text = `Rejected: “${shortGoal(run.goal)}” was not merged. Your note goes to the planner with the item: ${why}`;
    this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text });
    this.emit("team", null);
    return text;
  },
};
