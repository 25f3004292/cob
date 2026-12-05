/**
 * Settings and data move: export Cobble's settings, rules, lessons, data
 * sources and work record to one file, and import it on another PC.
 *
 * Never in the file: keys, tokens, passwords, sign-ins, phone alert
 * addresses, and this PC's runtime state (locks, usage counters, sessions).
 * The file is checked for anything that looks like a secret before it is
 * written, and refused if one slips through.
 */
import type { DatabaseSync } from "node:sqlite";
import { installDataSources } from "./data-sources/registry";
import { installResearch } from "./research/topics";
import { redactSecrets } from "./team/project-memory";
import { installProjectKnowledge } from "./team/project-knowledge";
import { installUserRules } from "./team/user-rules";
import { installWorkLedger } from "./team/work-ledger";

export const MOVE_FORMAT = "cobble-settings";
export const MOVE_VERSION = 1;

/** Tables moved as they are (rows of every project). */
export const MOVE_TABLES = [
  "teams",
  "team_members",
  "team_roles",
  "team_user_rules",
  "team_lessons",
  "team_data_sources",
  "team_plan_items",
  "team_requests",
  "team_research_topics",
  "team_research_findings",
] as const;

/** Settings that are preferences, not this PC's state. A key matches itself or `key:<project>`. */
export const MOVE_SETTINGS = [
  "profile",
  "modelWorkers",
  "companionPosition",
  "teamKeepBuilding",
  "teamLimitFallback",
  "teamMemberModel",
  "teamBackupAgents",
  "teamMembersConfigured",
  "teamResearchMode",
  "teamPilotQuiet",
  "teamAutoMode",
  "teamAutomation",
] as const;

const SECRET =
  /(sk-(?:ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[abp]-[\w-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY|Bearer\s+[A-Za-z0-9._-]{16,})/;
const SECRET_FIELD = /^(?:.*(?:token|secret|password|passwd|apikey|api_key|credential|cookie|session).*)$/i;

export interface MoveFile {
  format: typeof MOVE_FORMAT;
  version: number;
  exportedAt: string;
  settings: Record<string, unknown>;
  tables: Record<string, Record<string, unknown>[]>;
}

function install(db: DatabaseSync): void {
  installDataSources(db);
  installResearch(db);
  installProjectKnowledge(db);
  installUserRules(db);
  installWorkLedger(db);
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

/** Removes secret-looking fields and values anywhere in a value. */
export function withoutSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    // JSON held in a text column is cleaned inside too.
    if (/^[[{]/.test(value.trim())) {
      try {
        return JSON.stringify(withoutSecrets(JSON.parse(value)));
      } catch {
        /* plain text */
      }
    }
    return SECRET.test(value) ? redactSecrets(value).replace(SECRET, "[removed]") : redactSecrets(value);
  }
  if (Array.isArray(value)) return value.map(withoutSecrets);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (!SECRET_FIELD.test(k)) out[k] = withoutSecrets(v);
    return out;
  }
  return value;
}

function movable(key: string): boolean {
  return (MOVE_SETTINGS as readonly string[]).some((name) => key === name || key.startsWith(`${name}:`));
}

export function exportSettings(db: DatabaseSync, now = new Date()): MoveFile {
  install(db);
  const settings: Record<string, unknown> = {};
  for (const row of db.prepare("SELECT key, value FROM settings ORDER BY key").all() as { key: string; value: string }[]) {
    if (!movable(row.key)) continue;
    try {
      settings[row.key] = withoutSecrets(JSON.parse(row.value));
    } catch {
      /* unreadable values stay behind */
    }
  }
  const tables: MoveFile["tables"] = {};
  for (const table of MOVE_TABLES) {
    if (!hasTable(db, table)) continue;
    tables[table] = (db.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[]).map(
      (row) => withoutSecrets(row) as Record<string, unknown>,
    );
  }
  const file: MoveFile = { format: MOVE_FORMAT, version: MOVE_VERSION, exportedAt: now.toISOString(), settings, tables };
  if (SECRET.test(JSON.stringify(file))) throw new Error("The export still contained something that looks like a secret, so it was not written.");
  return file;
}

export interface ImportResult {
  settings: number;
  rows: Record<string, number>;
  skipped: string[];
}

/**
 * Imports a moved file. Nothing already on this PC is overwritten: rows with
 * the same key and settings already set are kept as they are.
 */
export function importSettings(db: DatabaseSync, file: unknown): ImportResult {
  const f = file as Partial<MoveFile>;
  if (!f || f.format !== MOVE_FORMAT || typeof f.version !== "number") throw new Error("This is not a Cobble settings file.");
  if (f.version > MOVE_VERSION) throw new Error("This settings file is from a newer Cobble. Update Cobble first.");
  if (SECRET.test(JSON.stringify(f))) throw new Error("The settings file contains something that looks like a secret; it was not imported.");
  install(db);
  const result: ImportResult = { settings: 0, rows: {}, skipped: [] };
  db.exec("SAVEPOINT import_settings");
  try {
    const setting = db.prepare("INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)");
    for (const [key, value] of Object.entries(f.settings ?? {})) {
      if (!movable(key)) {
        result.skipped.push(`setting ${key}`);
        continue;
      }
      result.settings += Number(setting.run(key, JSON.stringify(value)).changes);
    }
    // Teams first: the other tables refer to them.
    for (const table of MOVE_TABLES) {
      const rows = f.tables?.[table];
      if (!Array.isArray(rows) || !rows.length) continue;
      if (!hasTable(db, table)) {
        result.skipped.push(`table ${table}`);
        continue;
      }
      const columns = new Set((db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name));
      let added = 0;
      for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        const keys = Object.keys(row).filter((k) => columns.has(k));
        if (!keys.length) continue;
        const sql = `INSERT OR IGNORE INTO "${table}"(${keys.map((k) => `"${k}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})`;
        const values = keys.map((k) => {
          const v = (row as Record<string, unknown>)[k];
          return v === null || typeof v === "number" || typeof v === "string" || typeof v === "bigint" ? v : JSON.stringify(v);
        });
        added += Number(db.prepare(sql).run(...(values as (string | number | null)[])).changes);
      }
      result.rows[table] = added;
    }
    db.exec("RELEASE import_settings");
  } catch (error) {
    db.exec("ROLLBACK TO import_settings");
    db.exec("RELEASE import_settings");
    throw error;
  }
  return result;
}

export function importSummary(result: ImportResult): string {
  const rows = Object.entries(result.rows)
    .filter(([, n]) => n > 0)
    .map(([t, n]) => `${n} ${t.replace(/^team_/, "").replace(/_/g, " ")}`);
  const parts = [`${result.settings} setting${result.settings === 1 ? "" : "s"}`, ...rows];
  return `Imported ${parts.join(", ")}. Anything already on this PC was kept as it was.`;
}
