/**
 * Where a project's data comes from: a data collector over MCP, an API, a
 * folder of files, or data given by hand. Settings never hold secrets: a
 * value that looks like a key or password is refused, and headers or tokens
 * are named by the environment variable that holds them.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type DataSourceKind = "mcp" | "api" | "files" | "manual";
export const DATA_SOURCE_KINDS: readonly DataSourceKind[] = ["mcp", "api", "files", "manual"];

export interface DataSourceSettings {
  /** mcp: the command that starts the collector's MCP server, and its arguments. */
  command?: string;
  args?: string[];
  /** mcp or api: an http(s) address. */
  url?: string;
  /** mcp: the read-only tools to call. */
  tools?: string[];
  /** api: header name -> the environment variable holding its value. */
  headers?: Record<string, string>;
  /** api: json or csv. */
  format?: "json" | "csv";
  /** files: the folder to read. */
  folder?: string;
  /** Minutes between refreshes; none means on demand. */
  everyMinutes?: number;
}

export interface DataSource {
  id: string;
  name: string;
  kind: DataSourceKind;
  settings: DataSourceSettings;
  status: string;
  lastSyncAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export function installDataSources(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS team_data_sources(
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    settings TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ready',
    last_sync_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(team_id, name)
  )`);
}

const SECRET_VALUE =
  /(sk-(?:ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[abp]-[\w-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY|(?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*\S{4,}|Bearer\s+[A-Za-z0-9._-]{16,})/i;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{1,63}$/;

function strings(value: unknown, field: string, max = 40, len = 500): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > max || value.some((v) => typeof v !== "string" || v.length > len || /[\0\r\n]/.test(v)))
    throw new Error(`${field} must be a short list of one-line texts`);
  return value as string[];
}

/** Checks a source's settings for its kind; throws a plain message on a mistake. */
export function validSettings(kind: DataSourceKind, raw: unknown): DataSourceSettings {
  if (!DATA_SOURCE_KINDS.includes(kind)) throw new Error(`The kind must be one of ${DATA_SOURCE_KINDS.join(", ")}`);
  const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  if (SECRET_VALUE.test(JSON.stringify(s)))
    throw new Error("That looks like a key, token or password. Put it in an environment variable and give its name instead.");
  const out: DataSourceSettings = {};
  const url = (v: unknown) => {
    const text = String(v ?? "");
    let parsed: URL;
    try {
      parsed = new URL(text);
    } catch {
      throw new Error("The address must be a full http(s) URL");
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password)
      throw new Error("The address must be http(s), without a user name or password in it");
    return parsed.toString();
  };
  if (s.everyMinutes !== undefined) {
    const n = Number(s.everyMinutes);
    if (!Number.isInteger(n) || n < 5 || n > 7 * 24 * 60) throw new Error("Refresh every 5 minutes to 7 days");
    out.everyMinutes = n;
  }
  if (kind === "mcp") {
    if (s.url !== undefined) out.url = url(s.url);
    else {
      const command = String(s.command ?? "").trim();
      if (!command || command.length > 300 || /[\0\r\n"&|<>^;`$]/.test(command))
        throw new Error("An MCP source needs the command that starts its server (or an http(s) URL), without shell symbols");
      out.command = command;
      const args = strings(s.args, "args");
      if (args) out.args = args;
    }
    const tools = strings(s.tools, "tools", 40, 100);
    if (tools) out.tools = tools;
  } else if (kind === "api") {
    out.url = url(s.url);
    if (s.format !== undefined) {
      if (s.format !== "json" && s.format !== "csv") throw new Error('The format must be "json" or "csv"');
      out.format = s.format;
    }
    if (s.headers !== undefined) {
      if (!s.headers || typeof s.headers !== "object") throw new Error("Headers must map a header name to an environment variable name");
      const headers: Record<string, string> = {};
      for (const [name, env] of Object.entries(s.headers as Record<string, unknown>).slice(0, 20)) {
        if (!/^[A-Za-z0-9-]{1,64}$/.test(name)) throw new Error(`Bad header name ${name}`);
        if (typeof env !== "string" || !ENV_NAME.test(env))
          throw new Error(`Header ${name} must name an environment variable (like ORDERS_API_KEY), never hold the value`);
        headers[name] = env;
      }
      out.headers = headers;
    }
  } else if (kind === "files") {
    const folder = String(s.folder ?? "").trim();
    if (!folder || folder.length > 500 || /[\0\r\n]/.test(folder)) throw new Error("A files source needs a folder");
    out.folder = folder;
  }
  return out;
}

const NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,59}$/u;

type Row = { id: string; name: string; kind: DataSourceKind; settings: string; status: string; last_sync_at: string | null; last_error: string | null; created_at: string };
const toSource = (r: Row): DataSource => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  settings: JSON.parse(r.settings) as DataSourceSettings,
  status: r.status,
  lastSyncAt: r.last_sync_at,
  lastError: r.last_error,
  createdAt: r.created_at,
});

export function listSources(db: DatabaseSync, teamId: string): DataSource[] {
  installDataSources(db);
  return (db.prepare("SELECT * FROM team_data_sources WHERE team_id=? ORDER BY created_at, rowid").all(teamId) as Row[]).map(toSource);
}

export function addSource(db: DatabaseSync, teamId: string, name: string, kind: DataSourceKind, settings: unknown): DataSource {
  installDataSources(db);
  const clean = name.trim();
  if (!NAME.test(clean)) throw new Error("Give the source a short name (letters, digits, spaces, dots, dashes)");
  if (listSources(db, teamId).some((s) => s.name.toLowerCase() === clean.toLowerCase()))
    throw new Error(`There is already a data source called ${clean}`);
  const valid = validSettings(kind, settings);
  const source = { id: randomUUID(), at: new Date().toISOString() };
  db.prepare("INSERT INTO team_data_sources(id,team_id,name,kind,settings,status,created_at) VALUES(?,?,?,?,?,'ready',?)").run(
    source.id,
    teamId,
    clean,
    kind,
    JSON.stringify(valid),
    source.at,
  );
  return listSources(db, teamId).find((s) => s.id === source.id)!;
}

export function updateSource(db: DatabaseSync, teamId: string, id: string, settings: unknown): DataSource {
  const current = listSources(db, teamId).find((s) => s.id === id);
  if (!current) throw new Error("Unknown data source");
  const valid = validSettings(current.kind, { ...current.settings, ...(settings as object) });
  db.prepare("UPDATE team_data_sources SET settings=? WHERE id=? AND team_id=?").run(JSON.stringify(valid), id, teamId);
  return { ...current, settings: valid };
}

export function removeSource(db: DatabaseSync, teamId: string, id: string): boolean {
  installDataSources(db);
  return Number(db.prepare("DELETE FROM team_data_sources WHERE id=? AND team_id=?").run(id, teamId).changes) > 0;
}

/** Records how the last sync went. */
export function setSourceStatus(db: DatabaseSync, id: string, status: "ready" | "syncing" | "ok" | "error", error?: string): void {
  db.prepare("UPDATE team_data_sources SET status=?, last_sync_at=CASE WHEN ? IN ('ok','error') THEN ? ELSE last_sync_at END, last_error=? WHERE id=?").run(
    status,
    status,
    new Date().toISOString(),
    error ? error.slice(0, 500) : null,
    id,
  );
}

/** "add data source orders api https://...", "add data source scraper mcp node C:/scraper/server.js", "add data source exports folder C:/data". */
export function parseAddSource(text: string): { name: string; kind: DataSourceKind; settings: DataSourceSettings } | null {
  const m = /^add (?:a )?data source\s+(.+?)\s+(mcp|api|folder|files|manual)(?:\s+(.+))?$/i.exec(text.trim());
  if (!m) return null;
  const name = m[1]!.replace(/^["“]|["”]$/g, "");
  const word = m[2]!.toLowerCase();
  const rest = (m[3] ?? "").trim();
  if (word === "manual") return { name, kind: "manual", settings: {} };
  if (word === "folder" || word === "files") return { name, kind: "files", settings: { folder: rest } };
  if (word === "api") return { name, kind: "api", settings: { url: rest } };
  if (/^https?:\/\//i.test(rest)) return { name, kind: "mcp", settings: { url: rest } };
  const [command, ...args] = rest.split(/\s+/).filter(Boolean);
  return { name, kind: "mcp", settings: { command: command ?? "", ...(args.length ? { args } : {}) } };
}

export function sourcesText(sources: readonly DataSource[]): string {
  if (!sources.length)
    return "No data sources yet. Say \u201cadd data source <name> api <url>\u201d, \u201c... mcp <command or url>\u201d, \u201c... folder <path>\u201d, or drop files into the chat.";
  return sources
    .map((s, i) => {
      const where = s.settings.url ?? s.settings.folder ?? [s.settings.command, ...(s.settings.args ?? [])].filter(Boolean).join(" ") ?? "";
      return `${i + 1}. ${s.name} (${s.kind}${where ? `: ${where}` : ""}) \u2014 ${s.status}${s.lastSyncAt ? `, last ${s.lastSyncAt.slice(0, 16).replace("T", " ")}` : ""}${s.lastError ? `; ${s.lastError}` : ""}`;
    })
    .join("\n");
}
