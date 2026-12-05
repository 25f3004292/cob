/**
 * Bringing data in from each kind of source, with limits on time and size:
 * - MCP: starts the data collector's MCP server (a command, never a shell)
 *   or talks to it over http(s), lists its tools and calls the chosen ones.
 * - API: GET JSON or CSV, headers from named environment variables,
 *   following "next" links for a few pages.
 * - Files: a folder read incrementally (only new or changed files).
 * - Push: rows a collector POSTs to Cobble's local endpoint (see push.ts).
 * Everything lands in datasets (datasets.ts) with where it came from.
 */
import { spawn } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { addRows, deleteRows, parseCsv } from "./datasets";
import { setSourceStatus, type DataSource } from "./registry";
import { killTree } from "../team/adapters";

export const INTAKE_LIMITS = { callMs: 30_000, totalMs: 120_000, bytes: 10_000_000, pages: 10, files: 2_000, fileBytes: 5_000_000, textChunk: 2_000 };

/** Turns any fetched content into rows: arrays of objects, an object holding one, JSON lines, or text. */
export function toRows(content: unknown): Record<string, unknown>[] {
  if (Array.isArray(content)) return content.map((v) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v }));
  if (content && typeof content === "object") {
    const obj = content as Record<string, unknown>;
    for (const key of ["data", "items", "results", "rows", "records", "entries"])
      if (Array.isArray(obj[key])) return toRows(obj[key]);
    return [obj];
  }
  if (typeof content === "string") {
    const text = content.trim();
    if (!text) return [];
    try {
      return toRows(JSON.parse(text));
    } catch {
      const lines = text.split(/\r?\n/).filter(Boolean);
      if (lines.length > 1 && lines.every((l) => l.trim().startsWith("{"))) {
        try {
          return lines.map((l) => JSON.parse(l) as Record<string, unknown>);
        } catch {
          /* not JSON lines */
        }
      }
      const rows: Record<string, unknown>[] = [];
      for (let at = 0; at < text.length; at += INTAKE_LIMITS.textChunk) rows.push({ text: text.slice(at, at + INTAKE_LIMITS.textChunk) });
      return rows;
    }
  }
  return [];
}

// ---------- MCP ----------

type Rpc = (method: string, params?: unknown) => Promise<unknown>;
interface McpSession {
  call: Rpc;
  notify(method: string): void;
  close(): void;
  /** Stops it at once (after a failure). */
  kill(): void;
}

function stdioSession(command: string, args: string[], cwd: string): McpSession {
  const child = spawn(command, args, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: process.env });
  let buffer = "";
  let received = 0;
  let id = 0;
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const failAll = (error: Error) => {
    for (const w of waiting.values()) w.reject(error);
    waiting.clear();
  };
  child.on("error", (e) => failAll(e));
  child.on("exit", (code) => failAll(new Error(`the MCP server stopped (exit ${code})`)));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    received += chunk.length;
    if (received > INTAKE_LIMITS.bytes) {
      failAll(new Error("the MCP server sent too much data"));
      killTree(child.pid);
      return;
    }
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
        if (typeof msg.id !== "number" || !waiting.has(msg.id)) continue;
        const w = waiting.get(msg.id)!;
        waiting.delete(msg.id);
        if (msg.error) w.reject(new Error(msg.error.message ?? "MCP error"));
        else w.resolve(msg.result);
      } catch {
        /* A non-JSON line from the server is ignored. */
      }
    }
  });
  return {
    call: (method, params) =>
      new Promise((resolveCall, reject) => {
        const n = ++id;
        const timer = setTimeout(() => {
          waiting.delete(n);
          reject(new Error(`the MCP server did not answer ${method} in ${INTAKE_LIMITS.callMs / 1000} seconds`));
        }, INTAKE_LIMITS.callMs);
        waiting.set(n, {
          resolve: (v) => {
            clearTimeout(timer);
            resolveCall(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, ...(params === undefined ? {} : { params }) }) + "\n");
      }),
    notify: (method) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n"),
    close: () => {
      child.stdin.end();
      setTimeout(() => killTree(child.pid), 2_000).unref();
    },
    kill: () => {
      child.stdin.destroy();
      killTree(child.pid);
    },
  };
}

function httpSession(url: string, doFetch: typeof fetch): McpSession {
  let id = 0;
  let sessionId: string | undefined;
  const post = async (body: object) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), INTAKE_LIMITS.callMs);
    try {
      const res = await doFetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}) },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: "error",
      });
      sessionId = res.headers.get("mcp-session-id") ?? sessionId;
      const text = await res.text();
      if (text.length > INTAKE_LIMITS.bytes) throw new Error("the MCP server sent too much data");
      if (!res.ok) throw new Error(`the MCP server answered ${res.status}`);
      return text;
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    call: async (method, params) => {
      const n = ++id;
      const text = await post({ jsonrpc: "2.0", id: n, method, ...(params === undefined ? {} : { params }) });
      // Plain JSON, or server-sent events with "data:" lines.
      const candidates = text.trim().startsWith("{") ? [text] : text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
      for (const c of candidates) {
        try {
          const msg = JSON.parse(c) as { id?: number; result?: unknown; error?: { message?: string } };
          if (msg.id !== n) continue;
          if (msg.error) throw new Error(msg.error.message ?? "MCP error");
          return msg.result;
        } catch (error) {
          if (error instanceof Error && !/JSON/.test(error.message)) throw error;
        }
      }
      throw new Error(`the MCP server gave no answer to ${method}`);
    },
    notify: (method) => void post({ jsonrpc: "2.0", method }).catch(() => undefined),
    close: () => undefined,
    kill: () => undefined,
  };
}

export interface McpToolInfo {
  name: string;
  description: string;
  readOnly: boolean;
}

/** Connects to a source's MCP server, lists its tools, and calls the chosen ones. */
export async function syncMcp(
  source: DataSource,
  opts: { cwd: string; fetch?: typeof fetch; tools?: string[]; arguments?: Record<string, unknown> } = { cwd: "." },
): Promise<{ tools: McpToolInfo[]; batches: { tool: string; rows: Record<string, unknown>[] }[] }> {
  const s = source.settings;
  const session = s.url ? httpSession(s.url, opts.fetch ?? fetch) : stdioSession(s.command!, s.args ?? [], opts.cwd);
  const deadline = Date.now() + INTAKE_LIMITS.totalMs;
  try {
    await session.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cobble", version: "1" } });
    session.notify("notifications/initialized");
    const listed = (await session.call("tools/list")) as { tools?: { name: string; description?: string; annotations?: { readOnlyHint?: boolean } }[] };
    const tools = (listed.tools ?? []).map((t) => ({ name: t.name, description: (t.description ?? "").slice(0, 300), readOnly: t.annotations?.readOnlyHint === true }));
    const chosen = opts.tools ?? s.tools ?? [];
    const batches: { tool: string; rows: Record<string, unknown>[] }[] = [];
    for (const name of chosen) {
      if (Date.now() > deadline) throw new Error("the data collector took too long");
      if (!tools.some((t) => t.name === name)) throw new Error(`the MCP server has no tool called ${name}`);
      const result = (await session.call("tools/call", { name, arguments: opts.arguments ?? {} })) as {
        content?: { type: string; text?: string }[];
        structuredContent?: unknown;
        isError?: boolean;
      };
      if (result.isError) throw new Error(`${name} reported an error: ${(result.content?.[0]?.text ?? "").slice(0, 200)}`);
      const rows = result.structuredContent !== undefined
        ? toRows(result.structuredContent)
        : (result.content ?? []).filter((c) => c.type === "text" && c.text).flatMap((c) => toRows(c.text!));
      batches.push({ tool: name, rows });
    }
    return { tools, batches };
  } catch (error) {
    session.kill();
    throw error;
  } finally {
    session.close();
  }
}

// ---------- API ----------

function nextLink(body: unknown, header: string | null, base: string): string | undefined {
  const fromHeader = header ? /<([^>]+)>\s*;\s*rel="?next"?/i.exec(header)?.[1] : undefined;
  const obj = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, any>) : {};
  const candidate = fromHeader ?? obj.next ?? obj.links?.next ?? obj.pagination?.next ?? obj.paging?.next;
  if (typeof candidate !== "string" || !candidate) return undefined;
  try {
    const url = new URL(candidate, base);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Fetches an API source (following next links up to the page limit). */
export async function syncApi(source: DataSource, opts: { fetch?: typeof fetch; env?: NodeJS.ProcessEnv } = {}): Promise<{ url: string; rows: Record<string, unknown>[] }[]> {
  const doFetch = opts.fetch ?? fetch;
  const env = opts.env ?? process.env;
  const headers: Record<string, string> = {};
  for (const [name, variable] of Object.entries(source.settings.headers ?? {})) {
    const value = env[variable];
    if (!value) throw new Error(`The environment variable ${variable} (for the ${name} header) is not set`);
    headers[name] = value;
  }
  const pages: { url: string; rows: Record<string, unknown>[] }[] = [];
  let url: string | undefined = source.settings.url!;
  let bytes = 0;
  while (url && pages.length < INTAKE_LIMITS.pages) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), INTAKE_LIMITS.callMs);
    let res: Response;
    try {
      res = await doFetch(url, { headers, signal: controller.signal, redirect: "follow" });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    const text = await res.text();
    bytes += text.length;
    if (bytes > INTAKE_LIMITS.bytes) throw new Error("the API sent too much data");
    const csv = source.settings.format === "csv" || /text\/csv/i.test(res.headers.get("content-type") ?? "");
    let body: unknown = text;
    if (!csv)
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    pages.push({ url, rows: csv ? parseCsv(text) : toRows(body) });
    const next: string | undefined = csv ? undefined : nextLink(body, res.headers.get("link"), url);
    url = next && !pages.some((p) => p.url === next) ? next : undefined;
  }
  return pages;
}

// ---------- Files ----------

const FILE_EXTENSIONS = new Set([".csv", ".tsv", ".json", ".jsonl", ".md", ".txt", ".html", ".htm"]);

export function installFileState(db: DatabaseSync): void {
  db.exec("CREATE TABLE IF NOT EXISTS team_data_files(source_id TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, PRIMARY KEY(source_id, path))");
}

async function walk(root: string, dir: string, depth: number, out: string[]) {
  if (depth > 4 || out.length >= INTAKE_LIMITS.files) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (out.length >= INTAKE_LIMITS.files) return;
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) await walk(root, full, depth + 1, out);
    else if (e.isFile() && FILE_EXTENSIONS.has(extname(e.name).toLowerCase())) out.push(relative(root, full).replace(/\\/g, "/"));
  }
}

/** Reads a folder source incrementally; returns new or changed files' rows, and removed files. */
export async function syncFiles(
  db: DatabaseSync,
  source: DataSource,
): Promise<{ files: { path: string; rows: Record<string, unknown>[] }[]; errors: { path: string; error: string }[]; removed: string[] }> {
  installFileState(db);
  const root = resolve(source.settings.folder!);
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`The folder ${source.settings.folder} does not exist`);
  const paths: string[] = [];
  await walk(root, root, 0, paths);
  const known = new Map(
    (db.prepare("SELECT path, size, mtime_ms FROM team_data_files WHERE source_id=?").all(source.id) as { path: string; size: number; mtime_ms: number }[]).map((r) => [r.path, r]),
  );
  const files: { path: string; rows: Record<string, unknown>[] }[] = [];
  const errors: { path: string; error: string }[] = [];
  for (const path of paths) {
    const full = resolve(root, path);
    if (!full.startsWith(root)) continue;
    const s = await stat(full).catch(() => null);
    if (!s || s.size > INTAKE_LIMITS.fileBytes) {
      if (s) errors.push({ path, error: "too large" });
      continue;
    }
    const mtime = Math.floor(s.mtimeMs);
    const old = known.get(path);
    if (old && old.size === s.size && old.mtime_ms === mtime) continue;
    try {
      const text = await readFile(full, "utf8");
      const ext = extname(path).toLowerCase();
      const json = (t: string): unknown => {
        try {
          return JSON.parse(t);
        } catch {
          throw new Error("not valid JSON");
        }
      };
      const rows =
        ext === ".csv"
          ? parseCsv(text)
          : ext === ".tsv"
            ? parseCsv(text, "\t")
            : ext === ".json"
              ? toRows(json(text))
              : ext === ".jsonl"
                ? text.split(/\r?\n/).filter((l) => l.trim()).map((l) => json(l) as Record<string, unknown>)
                : toRows(text).map((r) => ({ file: path, ...r }));
      if ((ext === ".json" || ext === ".jsonl") && !rows.length) throw new Error("no rows");
      files.push({ path, rows });
      db.prepare("INSERT INTO team_data_files(source_id,path,size,mtime_ms) VALUES(?,?,?,?) ON CONFLICT(source_id,path) DO UPDATE SET size=excluded.size, mtime_ms=excluded.mtime_ms").run(source.id, path, s.size, mtime);
    } catch (error) {
      errors.push({ path, error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    }
  }
  const seen = new Set(paths);
  const removed = [...known.keys()].filter((p) => !seen.has(p));
  for (const p of removed) db.prepare("DELETE FROM team_data_files WHERE source_id=? AND path=?").run(source.id, p);
  return { files, errors, removed };
}

// ---------- One sync for any source ----------

export interface SyncResult {
  added: number;
  duplicates: number;
  note: string;
}

/** Brings a source's data in now and records how it went. */
export async function syncSource(
  db: DatabaseSync,
  teamId: string,
  source: DataSource,
  opts: { cwd: string; fetch?: typeof fetch; env?: NodeJS.ProcessEnv } = { cwd: "." },
): Promise<SyncResult> {
  setSourceStatus(db, source.id, "syncing");
  let added = 0;
  let duplicates = 0;
  const store = (rows: Record<string, unknown>[], ref: string) => {
    if (!rows.length) return;
    const r = addRows(db, teamId, { dataset: source.name, sourceId: source.id, rows, sourceRef: ref });
    added += r.added;
    duplicates += r.duplicates;
  };
  try {
    let note = "";
    if (source.kind === "mcp") {
      const { tools, batches } = await syncMcp(source, opts);
      for (const b of batches) store(b.rows, `mcp:${b.tool}`);
      note = batches.length ? `called ${batches.map((b) => b.tool).join(", ")}` : `connected; tools: ${tools.map((t) => t.name).slice(0, 12).join(", ") || "none"}. Choose which to call.`;
    } else if (source.kind === "api") {
      const pages = await syncApi(source, opts);
      for (const p of pages) store(p.rows, p.url);
      note = `${pages.length} page${pages.length === 1 ? "" : "s"}`;
    } else if (source.kind === "files") {
      const { files, errors, removed } = await syncFiles(db, source);
      const where = "team_id=? AND source_ref=? AND dataset_id IN (SELECT id FROM team_datasets WHERE team_id=? AND name=?)";
      for (const path of removed) deleteRows(db, teamId, where, [teamId, `file:${path}`, teamId, source.name]);
      for (const f of files) {
        deleteRows(db, teamId, where, [teamId, `file:${f.path}`, teamId, source.name]);
        store(f.rows, `file:${f.path}`);
      }
      note = `${files.length} new or changed file${files.length === 1 ? "" : "s"}${removed.length ? `, ${removed.length} removed` : ""}${errors.length ? `; could not read ${errors.map((e) => `${e.path} (${e.error})`).slice(0, 3).join(", ")}` : ""}`;
    } else note = "data given by hand or pushed arrives by itself";
    setSourceStatus(db, source.id, "ok");
    return { added, duplicates, note };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setSourceStatus(db, source.id, "error", message);
    throw new Error(message);
  }
}
