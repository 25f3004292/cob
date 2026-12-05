/**
 * Keep or undo by numbers: after an upgrade lands, its numbers are compared
 * with the ones before it. One that made a tracked number clearly worse
 * (tests failing, startup time, memory, bundle size, errors in the local
 * stage) is reverted with a plain note, and its idea is marked as tried.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { UpgradeMeasurement } from "./upgrades";

export interface Threshold {
  /** Matches metric keys. */
  key: RegExp;
  /** Worse by more than this fraction (0.15 = 15 %); 0 means any increase. */
  worseBy: number;
  label: string;
}

/** Lower is better for every tracked number; source size is not judged. */
export const THRESHOLDS: readonly Threshold[] = [
  { key: /^tests?\.(failing|failed)$/, worseBy: 0, label: "failing tests" },
  { key: /^stage\.(errors?|error_rate|failures?)$/, worseBy: 0, label: "errors in the local stage" },
  { key: /^startup/, worseBy: 0.15, label: "startup time" },
  { key: /memory|heap|rss/, worseBy: 0.15, label: "memory" },
  { key: /^bundle/, worseBy: 0.1, label: "bundle size" },
];

export interface Worse {
  key: string;
  label: string;
  before: number;
  after: number;
  unit: string;
  /** How much worse, as a fraction. */
  change: number;
}

export interface Verdict {
  keep: boolean;
  worse: Worse[];
  /** Why there was nothing to compare, when that is the case. */
  note?: string;
}

/** Compares the numbers before and after an upgrade. Different conditions are not compared. */
export function judgeUpgrade(before: UpgradeMeasurement | null, after: UpgradeMeasurement | null, thresholds: readonly Threshold[] = THRESHOLDS): Verdict {
  if (!before || !after || !before.metrics.length || !after.metrics.length) return { keep: true, worse: [], note: "No numbers to compare." };
  if (before.context !== after.context) return { keep: true, worse: [], note: "Measured under different conditions; not compared." };
  const worse: Worse[] = [];
  for (const metric of after.metrics) {
    const rule = thresholds.find((t) => t.key.test(metric.key));
    if (!rule) continue;
    const prior = before.metrics.find((m) => m.key === metric.key && m.unit === metric.unit);
    if (!prior) continue;
    const change = prior.value === 0 ? (metric.value > 0 ? Infinity : 0) : (metric.value - prior.value) / prior.value;
    const isWorse = rule.worseBy === 0 ? metric.value > prior.value : change > rule.worseBy;
    if (isWorse) worse.push({ key: metric.key, label: rule.label, before: prior.value, after: metric.value, unit: metric.unit, change });
  }
  return { keep: worse.length === 0, worse };
}

export function undoNote(what: string, worse: readonly Worse[]): string {
  const parts = worse.map((w) => {
    const pct = Number.isFinite(w.change) ? ` (${w.change >= 0 ? "+" : ""}${Math.round(w.change * 100)}%)` : "";
    return `${w.label} went from ${w.before} to ${w.after} ${w.unit}${pct}`;
  });
  const name = what.charAt(0).toUpperCase() + what.slice(1);
  return `Undone: ${name}. It made things worse — ${parts.join("; ")} — so the change was reverted and the idea is marked as tried.`;
}

/** Reverts a commit (a merge is reverted against its first parent) with a plain message. */
export async function gitRevert(workspace: string, commit: string, message: string, git = "git"): Promise<string> {
  const run = (args: string[]) => promisify(execFile)(git, ["-C", workspace, ...args], { windowsHide: true, timeout: 60_000 }).then((r) => r.stdout.trim());
  const parents = (await run(["rev-list", "--parents", "-n", "1", commit])).split(/\s+/).length - 1;
  await run(["-c", "user.name=Cobble Autopilot", "-c", "user.email=autopilot@cobble.invalid", "revert", "--no-edit", ...(parents > 1 ? ["-m", "1"] : []), commit]);
  await run(["-c", "user.name=Cobble Autopilot", "-c", "user.email=autopilot@cobble.invalid", "commit", "--amend", "-q", "-m", message]);
  return run(["rev-parse", "HEAD"]);
}
