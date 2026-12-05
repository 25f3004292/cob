/**
 * Datasets: what data sources bring in, stored as rows with where each came
 * from. Each dataset's schema is inferred from its rows (column names,
 * types, an example), duplicate rows are dropped by content, keys and
 * passwords are removed before storage, and a cap per project keeps the
 * database small (oldest rows go first). Readable with SQL as v_dataset_rows.
 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { cleanRow, qualityReport, qualityText, type QualityReport, type Removed } from "./quality";

export const DATASET_LIMITS = { rowsPerProject: 50_000, rowChars: 20_000, columns: 200 };

export type ColumnType = "number" | "boolean" | "date" | "text" | "object" | "empty";
export interface DatasetColumn {
  name: string;
  type: ColumnType;
  example: string;
}
export interface Dataset {
  id: string;
  name: string;
  sourceId: string | null;
  columns: DatasetColumn[];
  rows: number;
  updatedAt: string;
}

export function installDatasets(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS team_datasets(
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    source_id TEXT,
    name TEXT NOT NULL,
    schema TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(team_id, name)
  );
  CREATE TABLE IF NOT EXISTS team_dataset_rows(
    dataset_id TEXT NOT NULL,
    team_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    data TEXT NOT NULL,
    source_ref TEXT,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY(dataset_id, hash)
  );
  CREATE INDEX IF NOT EXISTS team_dataset_rows_team ON team_dataset_rows(team_id, fetched_at);
  CREATE TABLE IF NOT EXISTS team_dataset_quality(
    dataset_id TEXT PRIMARY KEY,
    report TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`);
  db.exec("DROP VIEW IF EXISTS v_dataset_rows");
  db.exec(`CREATE VIEW v_dataset_rows AS
    SELECT r.team_id, d.name AS dataset, d.source_id, r.data, r.source_ref, r.fetched_at
    FROM team_dataset_rows r JOIN team_datasets d ON d.id = r.dataset_id`);
}

function typeOf(value: unknown): ColumnType {
  if (value === null || value === undefined || value === "") return "empty";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "object") return "object";
  const text = String(value).trim();
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return "number";
  if (/^(true|false)$/i.test(text)) return "boolean";
  if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(text)) return "date";
  return "text";
}
/** Merges what new rows say about the columns into the known schema. */
export function inferSchema(rows: readonly Record<string, unknown>[], known: readonly DatasetColumn[] = []): DatasetColumn[] {
  const columns = new Map(known.map((c) => [c.name, { ...c }]));
  for (const row of rows)
    for (const [name, value] of Object.entries(row)) {
      if (columns.size >= DATASET_LIMITS.columns && !columns.has(name)) continue;
      const type = typeOf(value);
      const current = columns.get(name);
      if (!current) {
        columns.set(name, { name, type, example: type === "empty" ? "" : String(typeof value === "object" ? JSON.stringify(value) : value).slice(0, 80) });
        continue;
      }
      if (current.type === "empty" && type !== "empty") {
        current.type = type;
        current.example = String(typeof value === "object" ? JSON.stringify(value) : value).slice(0, 80);
      } else if (type !== "empty" && current.type !== type) current.type = "text";
    }
  return [...columns.values()];
}

export function datasets(db: DatabaseSync, teamId: string): Dataset[] {
  installDatasets(db);
  return (
    db
      .prepare(
        "SELECT d.id, d.name, d.source_id, d.schema, d.updated_at, (SELECT COUNT(*) FROM team_dataset_rows r WHERE r.dataset_id=d.id) AS n FROM team_datasets d WHERE d.team_id=? ORDER BY d.updated_at DESC",
      )
      .all(teamId) as { id: string; name: string; source_id: string | null; schema: string; updated_at: string; n: number }[]
  ).map((r) => ({ id: r.id, name: r.name, sourceId: r.source_id, columns: JSON.parse(r.schema) as DatasetColumn[], rows: r.n, updatedAt: r.updated_at }));
}

/** Stores rows into a named dataset; returns how many were new and how many repeated. */
export function addRows(
  db: DatabaseSync,
  teamId: string,
  input: { dataset: string; sourceId?: string; rows: readonly Record<string, unknown>[]; sourceRef?: string; fetchedAt?: string },
): { added: number; duplicates: number; dropped: number; dataset: Dataset; quality: QualityReport } {
  installDatasets(db);
  const name = input.dataset.trim().slice(0, 80) || "data";
  const at = input.fetchedAt ?? new Date().toISOString();
  let row = db.prepare("SELECT id, schema FROM team_datasets WHERE team_id=? AND name=?").get(teamId, name) as { id: string; schema: string } | undefined;
  if (!row) {
    const id = randomUUID();
    db.prepare("INSERT INTO team_datasets(id,team_id,source_id,name,schema,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").run(id, teamId, input.sourceId ?? null, name, "[]", at, at);
    row = { id, schema: "[]" };
  }
  const removed: Removed = { emails: 0, phones: 0, secrets: 0 };
  const clean = input.rows.filter((r) => r && typeof r === "object" && !Array.isArray(r)).map((r) => cleanRow(r, removed));
  const searchable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='team_search'").get();
  let added = 0;
  let duplicates = 0;
  db.exec("SAVEPOINT dataset_write");
  try {
    const insert = db.prepare("INSERT OR IGNORE INTO team_dataset_rows(dataset_id,team_id,hash,data,source_ref,fetched_at) VALUES(?,?,?,?,?,?)");
    for (const r of clean) {
      const data = JSON.stringify(r).slice(0, DATASET_LIMITS.rowChars);
      const hash = createHash("sha1").update(data).digest("hex");
      const changes = Number(insert.run(row.id, teamId, hash, data, input.sourceRef ?? null, at).changes);
      if (changes) {
        added++;
        // New rows are searchable and citable as dataset:<name>#<id>.
        if (searchable)
          db.prepare("INSERT INTO team_search(text,kind,team_id,run_id,ref,created_at) VALUES(?,?,?,?,?,?)").run(
            rowText(r).slice(0, 600),
            "dataset",
            teamId,
            name,
            `dataset:${name}#${hash.slice(0, 8)}`,
            at,
          );
      } else duplicates++;
    }
    const schema = inferSchema(clean, JSON.parse(row.schema) as DatasetColumn[]);
    db.prepare("UPDATE team_datasets SET schema=?, updated_at=? WHERE id=?").run(JSON.stringify(schema), at, row.id);
    db.exec("RELEASE dataset_write");
  } catch (error) {
    db.exec("ROLLBACK TO dataset_write; RELEASE dataset_write");
    throw error;
  }
  // Keep the project under its cap: the oldest rows go first.
  const total = (db.prepare("SELECT COUNT(*) AS n FROM team_dataset_rows WHERE team_id=?").get(teamId) as { n: number }).n;
  let dropped = 0;
  if (total > DATASET_LIMITS.rowsPerProject) {
    dropped = total - DATASET_LIMITS.rowsPerProject;
    deleteRows(db, teamId, "rowid IN (SELECT rowid FROM team_dataset_rows WHERE team_id=? ORDER BY fetched_at, rowid LIMIT ?)", [teamId, dropped]);
  }
  // The dataset's quality, counted over its stored rows (latest 5,000).
  const stored = (
    db.prepare("SELECT data FROM team_dataset_rows WHERE dataset_id=? ORDER BY fetched_at DESC, rowid DESC LIMIT 5000").all(row.id) as { data: string }[]
  ).map((r) => JSON.parse(r.data) as Record<string, unknown>);
  const previous = (db.prepare("SELECT report FROM team_dataset_quality WHERE dataset_id=?").get(row.id) as { report: string } | undefined)?.report;
  const before = previous ? (JSON.parse(previous) as QualityReport & { duplicatesSeen?: number }) : undefined;
  const duplicatesSeen = (before?.duplicatesSeen ?? 0) + duplicates;
  const totalRemoved: Removed = {
    emails: (before?.removed.emails ?? 0) + removed.emails,
    phones: (before?.removed.phones ?? 0) + removed.phones,
    secrets: (before?.removed.secrets ?? 0) + removed.secrets,
  };
  const dataset = datasets(db, teamId).find((d) => d.name === name)!;
  const quality = qualityReport(stored, dataset.columns, duplicatesSeen, totalRemoved);
  db.prepare("INSERT INTO team_dataset_quality(dataset_id, report, updated_at) VALUES(?,?,?) ON CONFLICT(dataset_id) DO UPDATE SET report=excluded.report, updated_at=excluded.updated_at").run(
    row.id,
    JSON.stringify({ ...quality, duplicatesSeen }),
    at,
  );
  return { added, duplicates, dropped, dataset, quality };
}

/** Parses CSV text (quoted fields, commas inside quotes, a header row) into rows. */
export function parseCsv(text: string, separator = ","): Record<string, string>[] {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let quoted = false;
  const input = text.replace(/^﻿/, "");
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (quoted) {
      if (c === '"' && input[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === separator) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && input[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  const [header, ...body] = rows.filter((r) => r.some((v) => v.trim()));
  if (!header) return [];
  return body.map((values) => Object.fromEntries(header.map((h, i) => [h.trim() || `column${i + 1}`, values[i] ?? ""])));
}

/** A row as one line of text, for search. */
export function rowText(row: Record<string, unknown>): string {
  return Object.entries(row)
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v ?? "")}`)
    .join("; ");
}

/** Deletes dataset rows (by a WHERE on team_dataset_rows) and their search entries. */
export function deleteRows(db: DatabaseSync, teamId: string, where: string, params: (string | number)[]): number {
  const doomed = db
    .prepare(`SELECT hash, (SELECT name FROM team_datasets WHERE id=dataset_id) AS name FROM team_dataset_rows WHERE ${where}`)
    .all(...params) as { hash: string; name: string }[];
  if (!doomed.length) return 0;
  const searchable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='team_search'").get();
  db.exec("SAVEPOINT dataset_write");
  try {
    if (searchable) {
      const del = db.prepare("DELETE FROM team_search WHERE kind='dataset' AND team_id=? AND ref=?");
      for (const d of doomed) del.run(teamId, `dataset:${d.name}#${d.hash.slice(0, 8)}`);
    }
    db.prepare(`DELETE FROM team_dataset_rows WHERE ${where}`).run(...params);
    db.exec("RELEASE dataset_write");
  } catch (error) {
    db.exec("ROLLBACK TO dataset_write; RELEASE dataset_write");
    throw error;
  }
  return doomed.length;
}

/** The quality report of each dataset, in plain lines. */
export function qualityLines(db: DatabaseSync, teamId: string): string {
  installDatasets(db);
  const rows = db
    .prepare("SELECT d.name, q.report FROM team_datasets d JOIN team_dataset_quality q ON q.dataset_id=d.id WHERE d.team_id=? ORDER BY d.updated_at DESC")
    .all(teamId) as { name: string; report: string }[];
  return rows.map((r) => qualityText(r.name, JSON.parse(r.report) as QualityReport)).join("\n");
}

export function datasetsText(list: readonly Dataset[]): string {
  if (!list.length) return "No data yet.";
  return list
    .map((d) => `- ${d.name}: ${d.rows} rows; columns ${d.columns.slice(0, 12).map((c) => `${c.name} (${c.type})`).join(", ")}${d.columns.length > 12 ? ", ..." : ""}`)
    .join("\n");
}
