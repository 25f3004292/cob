/**
 * Stage before deploy: a deploy is refused unless the local stage passed for
 * that exact commit. The user can override once, with a reason that is kept.
 */
import type { DatabaseSync } from "node:sqlite";

export interface StageResult {
  teamId: string;
  commit: string;
  passed: boolean;
  /** Plain descriptions of the checks that failed. */
  failures: string[];
  peakMemoryMb?: number;
  createdAt?: string;
}

export interface DeployDecision {
  allowed: boolean;
  /** Why, in a sentence for the user. */
  reason: string;
  failures: string[];
  overridden?: boolean;
}

function install(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS stage_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id TEXT NOT NULL, commit_sha TEXT NOT NULL, passed INTEGER NOT NULL,
    failures TEXT NOT NULL, peak_memory_mb REAL, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS stage_results_commit ON stage_results(team_id, commit_sha);
  CREATE TABLE IF NOT EXISTS stage_overrides (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id TEXT NOT NULL, commit_sha TEXT NOT NULL, reason TEXT NOT NULL,
    created_at TEXT NOT NULL, used_at TEXT);`);
}

export function recordStageResult(db: DatabaseSync, result: StageResult): void {
  install(db);
  db.prepare("INSERT INTO stage_results (team_id, commit_sha, passed, failures, peak_memory_mb, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    result.teamId,
    result.commit,
    result.passed ? 1 : 0,
    JSON.stringify(result.failures),
    result.peakMemoryMb ?? null,
    result.createdAt ?? new Date().toISOString(),
  );
}

/** The latest stage result for a commit, if any. */
export function lastStageResult(db: DatabaseSync, teamId: string, commit: string): StageResult | undefined {
  install(db);
  const row = db
    .prepare("SELECT * FROM stage_results WHERE team_id = ? AND commit_sha = ? ORDER BY id DESC LIMIT 1")
    .get(teamId, commit) as { passed: number; failures: string; peak_memory_mb: number | null; created_at: string } | undefined;
  if (!row) return undefined;
  return {
    teamId,
    commit,
    passed: row.passed === 1,
    failures: JSON.parse(row.failures) as string[],
    ...(row.peak_memory_mb !== null ? { peakMemoryMb: row.peak_memory_mb } : {}),
    createdAt: row.created_at,
  };
}

/** Lets the next deploy of this commit through once, keeping the reason. */
export function overrideStage(db: DatabaseSync, teamId: string, commit: string, reason: string): void {
  const why = reason.trim();
  if (why.length < 3) throw new Error("Say why the stage is being skipped; the reason is kept.");
  install(db);
  db.prepare("INSERT INTO stage_overrides (team_id, commit_sha, reason, created_at) VALUES (?, ?, ?, ?)").run(teamId, commit, why, new Date().toISOString());
}

export function stageOverrides(db: DatabaseSync, teamId: string): { commit: string; reason: string; createdAt: string; usedAt?: string }[] {
  install(db);
  return (db.prepare("SELECT * FROM stage_overrides WHERE team_id = ? ORDER BY id").all(teamId) as {
    commit_sha: string;
    reason: string;
    created_at: string;
    used_at: string | null;
  }[]).map((r) => ({ commit: r.commit_sha, reason: r.reason, createdAt: r.created_at, ...(r.used_at ? { usedAt: r.used_at } : {}) }));
}

/**
 * Whether a deploy of this commit may go ahead. An unused override is
 * consumed by this call, so it only lets one deploy through.
 */
export function deployDecision(db: DatabaseSync, teamId: string, commit: string): DeployDecision {
  install(db);
  const short = commit.slice(0, 7);
  const result = lastStageResult(db, teamId, commit);
  if (result?.passed) return { allowed: true, reason: `The local stage passed for ${short}.`, failures: [] };
  const override = db
    .prepare("SELECT id, reason FROM stage_overrides WHERE team_id = ? AND commit_sha = ? AND used_at IS NULL ORDER BY id LIMIT 1")
    .get(teamId, commit) as { id: number; reason: string } | undefined;
  const failures = result?.failures ?? [];
  if (override) {
    db.prepare("UPDATE stage_overrides SET used_at = ? WHERE id = ?").run(new Date().toISOString(), override.id);
    return { allowed: true, overridden: true, reason: `Deploying ${short} without a passing stage, because: ${override.reason}`, failures };
  }
  if (!result) return { allowed: false, reason: `The local stage has not run for ${short}. Run the stage first.`, failures };
  return {
    allowed: false,
    reason: `The local stage failed for ${short}:\n${failures.map((f) => `- ${f}`).join("\n") || "- (no details)"}`,
    failures,
  };
}
