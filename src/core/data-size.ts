/**
 * Small and tidy data: Cobble's database keeps only what is still useful.
 *
 * - Run events: old finished runs are summarised (see data-retention.ts).
 * - Search vectors: vectors whose search row is gone are removed.
 * - Datasets: rows of a dataset not updated for 180 days are removed (the
 *   dataset itself and its quality report stay, so it can be synced again).
 * - Undo history: revert evidence of changes resolved 90+ days ago.
 * - A weekly VACUUM, only when nothing is working.
 */
import type { DatabaseSync } from "node:sqlite";
import { tidyTeamData } from "./data-retention";
import { pruneResolvedBatches } from "./maintenance";
import type { Store } from "./store";

export const DATA_RETENTION = {
  eventsDays: 30,
  datasetDays: 180,
  undoHistoryDays: 90,
  vacuumEveryDays: 7,
};

const MB = 1024 * 1024;

function hasTable(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name=? AND type IN ('table','view')").get(name);
}

export interface DatabaseSize {
  bytes: number;
  freeBytes: number;
  /** The largest tables, when SQLite can tell. */
  largest: { name: string; bytes: number }[];
}

export function databaseSize(db: DatabaseSync): DatabaseSize {
  const pageSize = Number((db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
  const pages = Number((db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count);
  const free = Number((db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count);
  let largest: DatabaseSize["largest"] = [];
  try {
    largest = (db
      .prepare("SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 3")
      .all() as { name: string; bytes: number }[]).map((r) => ({ name: r.name, bytes: Number(r.bytes) }));
  } catch {
    // dbstat is not built in everywhere
  }
  return { bytes: pageSize * pages, freeBytes: pageSize * free, largest };
}

function mb(bytes: number): string {
  return bytes >= 10 * MB ? `${Math.round(bytes / MB)} MB` : `${(bytes / MB).toFixed(1)} MB`;
}

/** One plain line for the data health check. */
export function sizeLine(size: DatabaseSize): string {
  const parts = [`Database size: ${mb(size.bytes)}`];
  if (size.freeBytes >= MB) parts.push(`${mb(size.freeBytes)} reclaimable`);
  const big = size.largest.filter((t) => t.bytes >= MB);
  if (big.length) parts.push(`largest: ${big.map((t) => `${t.name} ${mb(t.bytes)}`).join(", ")}`);
  return `${parts.join("; ")}.`;
}

export interface RetentionResult {
  eventsRemoved: number;
  vectorsRemoved: number;
  datasetRowsRemoved: number;
  undoBatchesRemoved: number;
}

export function applyRetention(store: Store, now = Date.now(), limits = DATA_RETENTION): RetentionResult {
  const db = store.db;
  const result: RetentionResult = { eventsRemoved: 0, vectorsRemoved: 0, datasetRowsRemoved: 0, undoBatchesRemoved: 0 };
  result.eventsRemoved = tidyTeamData(db, { olderThanDays: limits.eventsDays, now }).eventsRemoved;
  if (hasTable(db, "team_vectors") && hasTable(db, "team_search"))
    result.vectorsRemoved = Number(db.prepare("DELETE FROM team_vectors WHERE row_id NOT IN (SELECT rowid FROM team_search)").run().changes);
  if (hasTable(db, "team_datasets") && hasTable(db, "team_dataset_rows")) {
    const cutoff = new Date(now - limits.datasetDays * 86_400_000).toISOString();
    result.datasetRowsRemoved = Number(
      db.prepare("DELETE FROM team_dataset_rows WHERE dataset_id IN (SELECT id FROM team_datasets WHERE updated_at < ?)").run(cutoff).changes,
    );
  }
  if (hasTable(db, "change_batches") && hasTable(db, "activities") && hasTable(db, "analysis_batches")) {
    try {
      const pruned = pruneResolvedBatches(store, limits.undoHistoryDays, now);
      result.undoBatchesRemoved = pruned.removedBatches + pruned.removedAnalysisBatches;
    } catch {
      // an older database without these columns: nothing to prune
    }
  }
  return result;
}

/**
 * VACUUM at most once a week, and only when nothing is working. Returns
 * whether it ran.
 */
export function vacuumIfIdle(
  db: DatabaseSync,
  options: { idle: boolean; lastVacuumAt: string | null; now?: number; everyDays?: number },
): boolean {
  const now = options.now ?? Date.now();
  if (!options.idle) return false;
  const last = options.lastVacuumAt ? Date.parse(options.lastVacuumAt) : NaN;
  if (Number.isFinite(last) && now - last < (options.everyDays ?? DATA_RETENTION.vacuumEveryDays) * 86_400_000) return false;
  db.exec("VACUUM");
  return true;
}
