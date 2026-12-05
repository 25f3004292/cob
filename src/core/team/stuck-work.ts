/**
 * The stuck-work watchdog: finds work that has stopped moving and says so in
 * plain words, once per finding. Paused runs are resumed by Keep building;
 * this names what is stuck so nothing waits silently for hours.
 *
 * Findings: runs paused 20 minutes or more without a usage-limit wait, runs
 * marked running whose driving Cobble has not been seen for 10 minutes,
 * usage-limit waits that are over, tasks whose check failed 3 times, and a
 * failed app update.
 */
import type { TeamRun, TeamTask } from "./types";

export interface StuckFinding {
  /** Stable key, so the same finding is said once. */
  key: string;
  runId?: string;
  kind: "paused" | "orphaned" | "limit-over" | "check-failing" | "update-failed";
  text: string;
  /** Whether Cobble can resume it by itself. */
  resumable: boolean;
}

export interface StuckWorkInput {
  runs: readonly TeamRun[];
  tasks(runId: string): readonly TeamTask[];
  /** Messages of a run's events, newest last. */
  events(runId: string): readonly { kind: string; message: string; taskId?: string }[];
  lastUpdate?: { status: string; message: string; at: string } | null;
  now: number;
}

const MIN = 60_000;
function label(run: TeamRun): string {
  const goal = run.goal.replace(/^Backlog item:\s*/i, "").split(/\r?\n/)[0]!;
  return (goal.split(/ — done when:|: /)[0] ?? goal).slice(0, 70);
}
function ago(ms: number): string {
  const minutes = Math.round(ms / MIN);
  return minutes >= 120 ? `${Math.round(minutes / 60)} hours` : `${minutes} minutes`;
}

export function findStuckWork(input: StuckWorkInput): StuckFinding[] {
  const out: StuckFinding[] = [];
  for (const run of input.runs) {
    const since = input.now - Date.parse(run.updatedAt);
    const name = label(run);
    if (run.state === "paused") {
      const retry = run.retryAt ? Date.parse(run.retryAt) : NaN;
      if (Number.isFinite(retry)) {
        if (retry <= input.now)
          out.push({
            key: `limit-over:${run.id}:${run.retryAt}`,
            runId: run.id,
            kind: "limit-over",
            text: `“${name}” was waiting for a usage limit that is over now; it carries on.`,
            resumable: true,
          });
      } else if (since >= 20 * MIN)
        out.push({
          key: `paused:${run.id}:${run.updatedAt}`,
          runId: run.id,
          kind: "paused",
          text: `“${name}” was paused for ${ago(since)}${run.pausedReason ? ` (${run.pausedReason.replace(/\.$/, "")})` : ""}; it carries on now.`,
          resumable: true,
        });
    }
    if (run.state === "running" && run.ownerSeen && input.now - Date.parse(run.ownerSeen) >= 10 * MIN)
      out.push({
        key: `orphaned:${run.id}:${run.ownerSeen}`,
        runId: run.id,
        kind: "orphaned",
        text: `“${name}” shows as running, but the Cobble driving it has not been seen for ${ago(input.now - Date.parse(run.ownerSeen))} (closed or asleep); it is picked up again.`,
        resumable: true,
      });
    if (["running", "paused"].includes(run.state)) {
      const failures = new Map<string, number>();
      for (const e of input.events(run.id))
        if (e.kind === "check" && /: (?:check|debugger repair \d\/\d check) failed/.test(e.message)) {
          const task = e.taskId ?? e.message.split(":")[0]!;
          failures.set(task, (failures.get(task) ?? 0) + 1);
        }
      for (const task of input.tasks(run.id))
        if ((failures.get(task.id) ?? 0) >= 3 && !["done", "cancelled"].includes(task.state))
          out.push({
            key: `check-failing:${run.id}:${task.id}:${failures.get(task.id)}`,
            runId: run.id,
            kind: "check-failing",
            text: `In “${name}”, ${task.id} “${task.title.slice(0, 60)}” has failed its check ${failures.get(task.id)} times; the planner is told to try a different approach.`,
            resumable: false,
          });
    }
  }
  const update = input.lastUpdate;
  if (update && update.status === "failed")
    out.push({
      key: `update-failed:${update.at}`,
      kind: "update-failed",
      text: `The last app update did not pass its checks (${update.message.slice(0, 160)}); your app keeps the current version until the fix lands.`,
      resumable: false,
    });
  return out;
}
