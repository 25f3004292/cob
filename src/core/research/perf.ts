import type { DatabaseSync } from "node:sqlite";
import { cleanText } from "../team/clean-data";
import { validatePerfReport, type PerfReport } from "./perf-contract";
import { addTopic, installResearch, topics } from "./topics";

export function installPerf(db: DatabaseSync): void {
  installResearch(db);
  db.exec(`CREATE TABLE IF NOT EXISTS team_perf_runs(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id TEXT NOT NULL,
    version TEXT NOT NULL,
    environment TEXT NOT NULL,
    report TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS team_perf_runs_scope
    ON team_perf_runs(team_id, environment, id);`);
}

function teamKey(teamId: string): string {
  if (typeof teamId !== "string" || !teamId.trim() || teamId.length > 500)
    throw new Error("A team is required for performance measurements");
  return cleanText(teamId);
}

/** All recorded runs, oldest first, including repeated measurements of a version. */
export function perfHistory(
  db: DatabaseSync,
  teamId: string,
  version?: string,
): PerfReport[] {
  const team = teamKey(teamId);
  installPerf(db);
  const rows =
    version === undefined
      ? db
          .prepare(
            "SELECT report FROM team_perf_runs WHERE team_id=? ORDER BY id",
          )
          .all(team)
      : db
          .prepare(
            "SELECT report FROM team_perf_runs WHERE team_id=? AND version=? ORDER BY id",
          )
          .all(team, cleanText(version));
  return (rows as { report: string }[]).map(
    (row) => JSON.parse(row.report) as PerfReport,
  );
}

export function recordPerf(
  db: DatabaseSync,
  teamId: string,
  report: PerfReport,
): {
  regressions: Array<{
    key: string;
    previous: number;
    current: number;
    percent: number;
  }>;
  topicsAdded: number;
} {
  const team = teamKey(teamId);
  // Storage accepts private metadata, but never coerces malformed input into a report.
  const invalid = () => {
    throw new Error("Invalid performance report");
  };
  if (!report || typeof report !== "object" || Array.isArray(report)) invalid();
  for (const [value, limit] of [
    [report.version, 128],
    [report.environment, 256],
  ] as const)
    if (typeof value !== "string" || !value.length || value.length > limit)
      invalid();
  if (!Array.isArray(report.metrics) || report.metrics.length > 1000) invalid();
  for (const metric of report.metrics)
    if (
      !metric ||
      typeof metric !== "object" ||
      Array.isArray(metric) ||
      typeof metric.key !== "string" ||
      !metric.key.length ||
      metric.key.length > 256
    )
      invalid();
  const stored = validatePerfReport({
    ...report,
    version: cleanText(report.version),
    environment: cleanText(report.environment),
    metrics: report.metrics.map((metric) => ({
      ...metric,
      key: cleanText(metric.key),
    })),
  });
  installPerf(db);
  db.exec("SAVEPOINT record_perf");
  try {
    const row = db
      .prepare(
        `SELECT report FROM team_perf_runs
      WHERE team_id=? AND environment=? AND version<>? ORDER BY id DESC LIMIT 1`,
      )
      .get(team, stored.environment, stored.version) as
      { report: string } | undefined;
    const baseline = row ? (JSON.parse(row.report) as PerfReport).metrics : [];
    const regressions: Array<{
      key: string;
      previous: number;
      current: number;
      percent: number;
    }> = [];
    let topicsAdded = 0;
    const topic = (key: string, why: string) => {
      const question = cleanText(`Can we fix ${key}?`).slice(0, 500);
      if (topics(db, team).some((existing) => existing.question === question))
        return;
      if (
        addTopic(db, team, {
          // Keep the metric prominent: generic shared wording makes unrelated
          // areas look equivalent to the research system's semantic matcher.
          question,
          why: cleanText(why).slice(0, 300),
          origin: "research",
        }).added
      )
        topicsAdded++;
    };
    for (const metric of stored.metrics) {
      const previous = baseline.find(
        (item) => item.key === metric.key && item.unit === metric.unit,
      );
      // Compare the delta directly: dividing first can round exactly 15% upward.
      if (
        !previous ||
        previous.value <= 0 ||
        metric.value - previous.value <= previous.value * 0.15
      )
        continue;
      const percent = ((metric.value - previous.value) / previous.value) * 100;
      regressions.push({
        key: metric.key,
        previous: previous.value,
        current: metric.value,
        percent,
      });
      topic(
        metric.key,
        `${metric.key} increased from ${previous.value} to ${metric.value} ${metric.unit} in ${stored.version} (${percent.toFixed(2)}%). Environment: ${stored.environment}.`,
      );
    }
    // At most three duration-based areas per run; byte metrics are not test timings.
    const slowest = stored.metrics
      .filter(
        (metric) =>
          metric.key.startsWith("test:") &&
          metric.unit === "ms" &&
          metric.value > 0,
      )
      .sort((a, b) => b.value - a.value || a.key.localeCompare(b.key))
      .slice(0, 3);
    for (const metric of slowest)
      topic(
        metric.key,
        `${metric.key} is among the slowest measured tests: ${metric.value} ms in ${stored.version}. Environment: ${stored.environment}.`,
      );
    db.prepare(
      "INSERT INTO team_perf_runs(team_id,version,environment,report) VALUES(?,?,?,?)",
    ).run(team, stored.version, stored.environment, JSON.stringify(stored));
    db.exec("RELEASE record_perf");
    return { regressions, topicsAdded };
  } catch (error) {
    db.exec("ROLLBACK TO record_perf; RELEASE record_perf");
    throw error;
  }
}
