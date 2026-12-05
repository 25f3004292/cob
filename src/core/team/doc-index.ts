/**
 * The project's own documents (READMEs, docs, notes, data files) in Cobble's
 * search index, so answers can come from them with a file and line to cite.
 *
 * Incremental: a file is read again only when its size or time changed.
 * Private files (.env, keys, credentials) and build or dependency folders are
 * never read. Keys, tokens and passwords are removed from what is stored.
 * Works for any field: specs, schedules, CSV exports and notes alike.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { redactSecrets } from "./project-memory";
import { isSecretPath } from "./worktrees";

export const DOC_INDEX_LIMITS = {
  /** Largest file read, in bytes. */
  fileBytes: 1_000_000,
  /** Most files indexed per project. */
  files: 3_000,
  /** Characters per stored chunk. */
  chunkChars: 1_200,
  /** Deepest folder level walked. */
  depth: 8,
};

const TEXT_EXTENSIONS = new Set([
  ".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc",
  ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".xml", ".html", ".htm",
]);
const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", "release", ".next", ".nuxt",
  "coverage", ".cobble", "vendor", "target", "__pycache__", ".venv", "venv",
  ".turbo", ".cache", "resources", "tmp", ".idea", ".vscode",
]);
const SKIP_FILES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|.*\.min\.(js|css)|tsconfig.*\.json)$/i;

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".kt", ".rb", ".cs", ".php", ".swift"]);
/** Whether a workspace path is source code whose symbols Cobble indexes. */
export function indexableCode(path: string): boolean {
  const clean = path.replace(/\\/g, "/");
  if (isSecretPath(clean) || /(^|\/)\.env/i.test(clean)) return false;
  if (/\.(min|d)\.[cm]?[jt]sx?$|\.d\.ts$/i.test(clean)) return false;
  return CODE_EXTENSIONS.has(extname(clean).toLowerCase());
}

const SYMBOLS: { re: RegExp; kind: string }[] = [
  { re: /^\s*export\s+(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/, kind: "function" },
  { re: /^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: "class" },
  { re: /^\s*export\s+(?:interface|type)\s+([A-Za-z_$][\w$]*)/, kind: "type" },
  { re: /^\s*export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)/, kind: "constant" },
  { re: /^\s*export\s+enum\s+([A-Za-z_$][\w$]*)/, kind: "enum" },
  { re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/, kind: "function" },
  { re: /^\s*class\s+([A-Za-z_]\w*)\s*[(:]/, kind: "class" },
  { re: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/, kind: "function" },
  { re: /^\s*pub\s+(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: "function" },
];

/** The symbols a source file defines, each with its line and its doc comment. */
export function codeSymbols(text: string, path: string): { line: number; text: string }[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: { line: number; text: string }[] = [];
  for (let i = 0; i < lines.length && out.length < 300; i++) {
    for (const { re, kind } of SYMBOLS) {
      const m = re.exec(lines[i]!);
      if (!m) continue;
      // The comment right above explains it: "/** ... */" or "# ..." lines.
      const doc: string[] = [];
      for (let j = i - 1; j >= 0 && j >= i - 8; j--) {
        const l = lines[j]!.trim();
        if (/^(\/\*\*|\*|\/\/|#)/.test(l) && !/^\*\/$/.test(l)) doc.unshift(l.replace(/^(\/\*\*|\*\/|\*|\/\/|#)\s?/, "").replace(/\s*\*\/\s*$/, ""));
        else if (l === "*/") continue;
        else break;
      }
      out.push({
        line: i + 1,
        text: `${m[1]} (${kind}) in ${path}:${i + 1}: ${lines[i]!.trim().slice(0, 160)}${doc.length ? ` — ${doc.join(" ").replace(/\s+/g, " ").slice(0, 240)}` : ""}`,
      });
      break;
    }
  }
  return out;
}

/** Whether a workspace path is a document Cobble may read. */
export function indexablePath(path: string): boolean {
  const clean = path.replace(/\\/g, "/");
  if (isSecretPath(clean) || /(^|\/)\.env/i.test(clean)) return false;
  if (SKIP_FILES.test(clean)) return false;
  return TEXT_EXTENSIONS.has(extname(clean).toLowerCase());
}

/** Splits text into chunks on headings and blank lines, each with its first line number. */
export function chunkDocument(text: string, maxChars = DOC_INDEX_LIMITS.chunkChars): { line: number; text: string }[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const chunks: { line: number; text: string }[] = [];
  let start = 1;
  let buffer: string[] = [];
  const flush = (nextLine: number) => {
    const body = buffer.join("\n").trim();
    if (body) chunks.push({ line: start, text: body });
    buffer = [];
    start = nextLine;
  };
  lines.forEach((line, i) => {
    const lineNo = i + 1;
    const heading = /^#{1,6}\s/.test(line);
    const size = buffer.reduce((n, l) => n + l.length + 1, 0);
    if ((heading && buffer.length) || size + line.length > maxChars) flush(lineNo);
    if (!buffer.length) start = lineNo;
    // A single very long line is split on its own.
    if (line.length > maxChars) {
      for (let at = 0; at < line.length; at += maxChars) {
        buffer.push(line.slice(at, at + maxChars));
        flush(lineNo);
      }
      return;
    }
    buffer.push(line);
  });
  flush(lines.length + 1);
  return chunks;
}

function ensureTables(db: DatabaseSync) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS team_doc_files(team_id TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, chunks INTEGER NOT NULL, PRIMARY KEY(team_id, path))",
  );
}

async function walk(root: string, dir: string, depth: number, out: string[]) {
  if (depth > DOC_INDEX_LIMITS.depth || out.length >= DOC_INDEX_LIMITS.files) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= DOC_INDEX_LIMITS.files) return;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name.toLowerCase()) && !entry.name.startsWith("."))
        await walk(root, full, depth + 1, out);
    } else if (entry.isFile()) {
      const rel = relative(root, full).replace(/\\/g, "/");
      if (indexablePath(rel) || indexableCode(rel)) out.push(rel);
    }
  }
}

export interface DocIndexResult {
  files: number;
  updated: number;
  removed: number;
  chunks: number;
}

/**
 * Brings the project's documents in the search index up to date. Needs the
 * team_search index (installCleanData) to exist; does nothing without it.
 */
export async function indexWorkspaceDocs(
  db: DatabaseSync,
  teamId: string,
  workspace: string,
): Promise<DocIndexResult> {
  const result: DocIndexResult = { files: 0, updated: 0, removed: 0, chunks: 0 };
  const hasSearch = db
    .prepare("SELECT 1 FROM sqlite_master WHERE name='team_search'")
    .get();
  if (!hasSearch || !workspace) return result;
  ensureTables(db);
  const paths: string[] = [];
  await walk(workspace, workspace, 0, paths);
  result.files = paths.length;
  const known = new Map(
    (
      db
        .prepare("SELECT path, size, mtime_ms FROM team_doc_files WHERE team_id=?")
        .all(teamId) as { path: string; size: number; mtime_ms: number }[]
    ).map((r) => [r.path, r]),
  );
  const removeDoc = (path: string) => {
    db.prepare("DELETE FROM team_search WHERE kind IN ('doc','code') AND team_id=? AND run_id=?").run(teamId, path);
    db.prepare("DELETE FROM team_doc_files WHERE team_id=? AND path=?").run(teamId, path);
  };
  const seen = new Set<string>();
  for (const path of paths) {
    seen.add(path);
    let info;
    try {
      info = await stat(join(workspace, path));
    } catch {
      continue;
    }
    if (info.size > DOC_INDEX_LIMITS.fileBytes) continue;
    const old = known.get(path);
    const mtime = Math.floor(info.mtimeMs);
    if (old && old.size === info.size && old.mtime_ms === mtime) continue;
    let text: string;
    try {
      text = await readFile(join(workspace, path), "utf8");
    } catch {
      continue;
    }
    if (text.includes("\u0000")) continue; // not a text file
    const code = indexableCode(path);
    const chunks = code ? codeSymbols(text, path) : chunkDocument(text);
    const when = new Date(mtime).toISOString();
    db.exec("BEGIN");
    try {
      db.prepare("DELETE FROM team_search WHERE kind IN ('doc','code') AND team_id=? AND run_id=?").run(teamId, path);
      const insert = db.prepare(
        "INSERT INTO team_search(text,kind,team_id,run_id,ref,created_at) VALUES(?,?,?,?,?,?)",
      );
      for (const chunk of chunks)
        insert.run(redactSecrets(chunk.text), code ? "code" : "doc", teamId, path, `${path}:${chunk.line}`, when);
      db.prepare(
        "INSERT INTO team_doc_files(team_id,path,size,mtime_ms,chunks) VALUES(?,?,?,?,?) ON CONFLICT(team_id,path) DO UPDATE SET size=excluded.size, mtime_ms=excluded.mtime_ms, chunks=excluded.chunks",
      ).run(teamId, path, info.size, mtime, chunks.length);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    result.updated++;
    result.chunks += chunks.length;
  }
  for (const path of known.keys())
    if (!seen.has(path)) {
      removeDoc(path);
      result.removed++;
    }
  return result;
}
