import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TeamEvent } from "./team/types";

export interface TidyTeamDataResult {
  runsCompacted: number;
  eventsRemoved: number;
  summaryEventsCreated: number;
  duplicatesRemoved: number;
}

export interface RetentionSummary {
  version: 1;
  eventCount: number;
  countsByKind: Record<string, number>;
  firstTime: string | null;
  lastTime: string | null;
  finalMessage: string | null;
}

/** Retain summaries of old terminal runs without changing any run records. */
export function tidyTeamData(
  db: DatabaseSync,
  options: { olderThanDays?: number; dryRun?: boolean; now?: number } = {},
): TidyTeamDataResult {
  const { olderThanDays = 30, dryRun = false, now = Date.now() } = options;
  if (!Number.isFinite(olderThanDays) || olderThanDays < 0) {
    throw new RangeError("olderThanDays must be finite and nonnegative");
  }
  if (!Number.isFinite(now) || !Number.isFinite(new Date(now).getTime())) {
    throw new RangeError("now must be a valid finite timestamp");
  }
  const result: TidyTeamDataResult = {
    runsCompacted: 0,
    eventsRemoved: 0,
    summaryEventsCreated: 0,
    duplicatesRemoved: 0,
  };
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('team_runs','team_events')",
    )
    .all();
  if (tables.length !== 2) return result;

  // A savepoint also works when the caller already owns a transaction.
  if (!dryRun) db.exec("SAVEPOINT tidy_team_data");
  try {
    const events = db.prepare(
      "SELECT seq,data FROM team_events WHERE run_id=? ORDER BY seq",
    );
    const remove = db.prepare("DELETE FROM team_events WHERE seq=?");
    const removeRun = db.prepare("DELETE FROM team_events WHERE run_id=?");
    const insert = db.prepare(
      "INSERT INTO team_events(run_id,data) VALUES(?,?)",
    );
    const runs = db.prepare(
      "SELECT id,updated_at FROM team_runs WHERE state IN ('done','failed','stopped')",
    );
    for (const run of runs.iterate() as Iterable<{
      id: string;
      updated_at: string;
    }>) {
      const rows = events.all(run.id) as { seq: number; data: string }[];
      if (!rows.length) continue;
      const updated = Date.parse(run.updated_at);
      const old =
        Number.isFinite(updated) && updated < now - olderThanDays * 86400000;
      const summary: RetentionSummary = {
        version: 1,
        eventCount: rows.length,
        countsByKind: Object.create(null),
        firstTime: null,
        lastTime: null,
        finalMessage: null,
      };
      let compact = old;
      let first = Infinity;
      let last = -Infinity;
      if (old) {
        for (const row of rows) {
          let event: Record<string, unknown>;
          try {
            event = JSON.parse(row.data);
            if (
              !event ||
              typeof event !== "object" ||
              Array.isArray(event) ||
              typeof event.kind !== "string" ||
              event.kind === "data_retention_summary" ||
              "retentionSummary" in event
            ) {
              compact = false;
              break;
            }
          } catch {
            compact = false;
            break;
          }
          summary.countsByKind[event.kind] =
            (summary.countsByKind[event.kind] ?? 0) + 1;
          if (typeof event.message === "string")
            summary.finalMessage = event.message;
          const time =
            typeof event.createdAt === "string"
              ? Date.parse(event.createdAt)
              : NaN;
          if (Number.isFinite(time)) {
            if (time < first) {
              first = time;
              summary.firstTime = event.createdAt as string;
            }
            if (time > last) {
              last = time;
              summary.lastTime = event.createdAt as string;
            }
          }
        }
      }
      if (compact) {
        result.runsCompacted++;
        result.eventsRemoved += rows.length;
        result.summaryEventsCreated++;
        if (!dryRun) {
          const event: TeamEvent & { retentionSummary: RetentionSummary } = {
            id: randomUUID(),
            runId: run.id,
            kind: "data_retention_summary",
            message: `Retained summary of ${rows.length} events. Final message: ${summary.finalMessage ?? "(none)"}`,
            createdAt: new Date(now).toISOString(),
            retentionSummary: summary,
          };
          removeRun.run(run.id);
          insert.run(run.id, JSON.stringify(event));
        }
      } else {
        let previous: string | undefined;
        for (const row of rows) {
          if (row.data === previous) {
            result.eventsRemoved++;
            result.duplicatesRemoved++;
            if (!dryRun) remove.run(row.seq);
          }
          previous = row.data;
        }
      }
    }
    if (!dryRun) db.exec("RELEASE tidy_team_data");
    return result;
  } catch (error) {
    if (!dryRun) db.exec("ROLLBACK TO tidy_team_data; RELEASE tidy_team_data");
    throw error;
  }
}
