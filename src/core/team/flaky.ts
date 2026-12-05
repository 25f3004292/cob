/**
 * Flaky tests: a test that fails and then passes on an immediate retry is
 * flaky, not broken. Checks retry once so machine load never fails a check
 * or an update; flaky tests are recorded and reported separately, and a test
 * that is flaky three times in a week becomes a fix item.
 */
import type { DatabaseSync } from "node:sqlite";
import { runCheck } from "./checks";

/** At most this many failing tests are retried; more is a real break. */
export const FLAKY_RETRY_MAX_FAILURES = 3;
export const FLAKY_FIX_AFTER = 3;
const WEEK_MS = 7 * 86_400_000;

/** Names of the failing tests in a check's output (node:test, TAP, vitest, jest, pytest). */
export function failedTestNames(output: string): string[] {
  const names = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const m =
      line.match(/^\s*(?:✖|×|not ok \d+ -)\s+(.+?)(?:\s+\(\d[\d.]*\s*m?s\))?\s*$/) ??
      line.match(/^\s*(?:FAIL|FAILED)\s+(\S.*?)\s*$/);
    const name = m?.[1]?.trim();
    if (name && !/^failing tests:?$/i.test(name) && !/^\d+ (tests?|failed)/i.test(name)) names.add(name);
  }
  return [...names];
}

function install(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS team_flaky_tests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id TEXT NOT NULL, name TEXT NOT NULL, place TEXT NOT NULL, seen_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS team_flaky_tests_team ON team_flaky_tests(team_id, name);`);
}

export function recordFlaky(db: DatabaseSync, teamId: string, names: readonly string[], place: string, at = new Date()): void {
  install(db);
  const insert = db.prepare("INSERT INTO team_flaky_tests (team_id, name, place, seen_at) VALUES (?, ?, ?, ?)");
  for (const name of names) insert.run(teamId, name.slice(0, 300), place.slice(0, 120), at.toISOString());
}

/** Tests seen flaky in this project, with how often in the last week. */
export function flakyTests(db: DatabaseSync, teamId: string, now = Date.now()): { name: string; total: number; thisWeek: number; lastSeen: string }[] {
  install(db);
  const since = new Date(now - WEEK_MS).toISOString();
  return (db
    .prepare(
      `SELECT name, COUNT(*) AS total, SUM(CASE WHEN seen_at >= ? THEN 1 ELSE 0 END) AS week, MAX(seen_at) AS last
       FROM team_flaky_tests WHERE team_id = ? GROUP BY name ORDER BY week DESC, last DESC`,
    )
    .all(since, teamId) as { name: string; total: number; week: number; last: string }[]).map((r) => ({
    name: r.name,
    total: r.total,
    thisWeek: r.week,
    lastSeen: r.last,
  }));
}

export function knownFlaky(db: DatabaseSync, teamId: string): Set<string> {
  return new Set(flakyTests(db, teamId).map((t) => t.name));
}

/** Tests flaky three or more times this week: each should become a fix item. */
export function flakyFixCandidates(db: DatabaseSync, teamId: string, now = Date.now()): { name: string; thisWeek: number }[] {
  return flakyTests(db, teamId, now)
    .filter((t) => t.thisWeek >= FLAKY_FIX_AFTER)
    .map(({ name, thisWeek }) => ({ name, thisWeek }));
}

export function flakyFixItem(name: string, times: number): string {
  const short = name.length > 160 ? `${name.slice(0, 159)}…` : name;
  return `Fix the flaky test “${short}”: it failed and then passed on a retry ${times} times this week -- done when: it passes 10 runs in a row, including under load`;
}

export interface FlakyCheckResult {
  passed: boolean;
  output: string;
  timedOut?: boolean;
  /** Tests that failed and then passed on the retry. */
  flaky?: string[];
}

/**
 * Runs a check; when it fails with a few failing tests (or only tests already
 * known to be flaky), runs it once more. A pass on the retry passes the check
 * and reports those tests as flaky; a second failure is a real failure.
 */
export async function runCheckWithRetry(
  command: string,
  cwd: string,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    known?: ReadonlySet<string>;
    run?: typeof runCheck;
  } = {},
): Promise<FlakyCheckResult> {
  const run = options.run ?? runCheck;
  const first = await run(command, cwd, options.timeoutMs, options.signal);
  if (first.passed || first.timedOut || options.signal?.aborted) return first;
  const failing = failedTestNames(first.output);
  const allKnown = failing.length > 0 && failing.every((n) => options.known?.has(n));
  if (!failing.length || (failing.length > FLAKY_RETRY_MAX_FAILURES && !allKnown)) return first;
  const second = await run(command, cwd, options.timeoutMs, options.signal);
  if (!second.passed) return second;
  return {
    ...second,
    flaky: failing,
    output: `${second.output}\n[passed on retry; flaky: ${failing.join("; ")}]`.slice(-2_000),
  };
}
