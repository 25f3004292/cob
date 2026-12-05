/**
 * Try two ways: for a proposal with two reasonable approaches, the team
 * builds both on separate branches, runs the same checks and measurements,
 * keeps the better one by its numbers and records why the other lost.
 * Only in auto mode, and only when the daily upgrade limit leaves room for
 * two builds; otherwise the first approach is built alone.
 */
import type { UpgradeMeasurement } from "./upgrades";
import { THRESHOLDS } from "./keep-or-undo";

export interface Approach {
  label: "A" | "B";
  text: string;
}

/** The two approaches a proposal names ("either … or …", "Option A: … Option B: …", "1) … 2) …"), if any. */
export function twoApproaches(proposal: string): [Approach, Approach] | null {
  const text = proposal.replace(/\s+/g, " ").trim();
  const patterns = [
    /\b(?:approach|option|way) (?:a|1)\s*[:)-]\s*(.+?)\s*[;,.]?\s*(?:or\s+)?\b(?:approach|option|way) (?:b|2)\s*[:)-]\s*(.+?)(?:\s+-- done when:|\s+— done when:|$)/i,
    /\beither\s+(.+?)\s*,?\s+or\s+(.+?)(?:\s+-- done when:|\s+— done when:|[.;]\s|$)/i,
    /(?:^|\s)1\)\s*(.+?)\s+2\)\s*(.+?)(?:\s+-- done when:|\s+— done when:|$)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m && m[1]!.trim().length >= 8 && m[2]!.trim().length >= 8)
      return [
        { label: "A", text: m[1]!.trim().replace(/[.;,]$/, "") },
        { label: "B", text: m[2]!.trim().replace(/[.;,]$/, "") },
      ];
  }
  return null;
}

export interface BuildResult {
  approach: Approach;
  branch: string;
  /** All checks passed (typecheck, tests, the local stage). */
  passed: boolean;
  measurement: UpgradeMeasurement | null;
  detail?: string;
}

/** Lower is better for every tracked number: a score that sums the tracked numbers relative to the other build. */
export function compareBuilds(a: BuildResult, b: BuildResult): { winner: BuildResult; loser: BuildResult; why: string } {
  if (a.passed !== b.passed) {
    const [winner, loser] = a.passed ? [a, b] : [b, a];
    return { winner, loser, why: `approach ${loser.approach.label} did not pass its checks${loser.detail ? ` (${loser.detail})` : ""}` };
  }
  const tracked = (m: UpgradeMeasurement | null) => new Map((m?.metrics ?? []).filter((x) => THRESHOLDS.some((t) => t.key.test(x.key))).map((x) => [`${x.key}|${x.unit}`, x]));
  const ma = tracked(a.measurement);
  const mb = tracked(b.measurement);
  let score = 0; // below zero: A is better
  const notes: string[] = [];
  if (a.measurement && b.measurement && a.measurement.context === b.measurement.context)
    for (const [key, x] of ma) {
      const y = mb.get(key);
      if (!y || x.value === y.value) continue;
      const base = Math.max(Math.abs(x.value), Math.abs(y.value), 1);
      score += (x.value - y.value) / base;
      notes.push(`${x.key} ${x.value} vs ${y.value} ${x.unit}`);
    }
  if (score === 0) return { winner: a, loser: b, why: `both passed with the same numbers${notes.length ? ` (${notes.join("; ")})` : ""}, so the first approach is kept` };
  const [winner, loser] = score < 0 ? [a, b] : [b, a];
  return { winner, loser, why: `approach ${winner.approach.label} had the better numbers: ${notes.join("; ")}` };
}

export interface TwoWaysDeps {
  /** Builds one approach on its own branch and checks and measures it. */
  build: (approach: Approach) => Promise<BuildResult>;
  /** Merges the kept branch; returns the merge commit. */
  merge: (result: BuildResult) => Promise<string>;
  /** Builds still allowed today (the daily upgrade limit). */
  allowance: () => number;
  /** Uses one build from today's allowance. */
  use: () => void;
  autoMode: () => boolean;
  record: (entry: TwoWaysRecord) => void;
  announce: (text: string) => void;
}

export interface TwoWaysRecord {
  item: string;
  kept: { approach: Approach; branch: string; commit: string } | null;
  other: { approach: Approach; branch: string; passed: boolean; measurement: UpgradeMeasurement | null } | null;
  why: string;
  at: string;
}

export type TwoWaysOutcome = { status: "kept-one" | "single" | "none-passed" | "skipped"; record?: TwoWaysRecord };

/** Runs a proposal both ways (when allowed) and keeps the better. */
export async function tryTwoWays(item: string, deps: TwoWaysDeps, now = new Date()): Promise<TwoWaysOutcome> {
  const ways = twoApproaches(item);
  if (!ways || !deps.autoMode()) return { status: "skipped" };
  if (deps.allowance() < 1) return { status: "skipped" };
  const short = item.replace(/^Proposed by research:\s*/i, "").split(/ -- done when:| — done when:/)[0]!.slice(0, 120);
  if (deps.allowance() < 2) {
    // Room for one build only: the first approach, as a normal upgrade.
    deps.use();
    const only = await deps.build(ways[0]);
    if (!only.passed) {
      const record: TwoWaysRecord = { item, kept: null, other: null, why: `approach A did not pass its checks; the daily limit left no room to try approach B`, at: now.toISOString() };
      deps.record(record);
      deps.announce(`“${short}”: approach A did not pass its checks; approach B waits for tomorrow's limit.`);
      return { status: "none-passed", record };
    }
    const commit = await deps.merge(only);
    const record: TwoWaysRecord = { item, kept: { approach: only.approach, branch: only.branch, commit }, other: null, why: "the daily limit left room for one build only", at: now.toISOString() };
    deps.record(record);
    deps.announce(`“${short}”: built approach A only (today's limit had room for one build); it passed and was kept.`);
    return { status: "single", record };
  }
  deps.use();
  const a = await deps.build(ways[0]);
  deps.use();
  const b = await deps.build(ways[1]);
  if (!a.passed && !b.passed) {
    const record: TwoWaysRecord = { item, kept: null, other: null, why: "neither approach passed its checks", at: now.toISOString() };
    deps.record(record);
    deps.announce(`“${short}”: both approaches were built and neither passed its checks; nothing was merged and both branches are kept.`);
    return { status: "none-passed", record };
  }
  const { winner, loser, why } = compareBuilds(a, b);
  const commit = await deps.merge(winner);
  const record: TwoWaysRecord = {
    item,
    kept: { approach: winner.approach, branch: winner.branch, commit },
    other: { approach: loser.approach, branch: loser.branch, passed: loser.passed, measurement: loser.measurement },
    why,
    at: now.toISOString(),
  };
  deps.record(record);
  deps.announce(`“${short}”: tried two ways and kept approach ${winner.approach.label} (${winner.approach.text.slice(0, 80)}) because ${why}. Approach ${loser.approach.label} stays on ${loser.branch}.`);
  return { status: "kept-one", record };
}
