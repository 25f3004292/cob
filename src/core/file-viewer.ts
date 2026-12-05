/**
 * Files in the app: a light file tree, a read-only viewer with simple
 * syntax highlighting, and symbol search through the code index. No editing.
 */
import type { DatabaseSync } from "node:sqlite";

export interface TreeNode {
  name: string;
  path: string;
  children?: TreeNode[];
}

/** A tree from file paths: folders first, then files, each sorted by name. */
export function fileTree(paths: readonly string[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", children: [] };
  for (const raw of paths) {
    const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
    let node = root;
    parts.forEach((part, i) => {
      const path = parts.slice(0, i + 1).join("/");
      const leaf = i === parts.length - 1;
      let next = node.children!.find((c) => c.name === part && !!c.children === !leaf);
      if (!next) {
        next = leaf ? { name: part, path } : { name: part, path, children: [] };
        node.children!.push(next);
      }
      node = next;
    });
  }
  const sort = (nodes: TreeNode[]): TreeNode[] =>
    nodes
      .sort((a, b) => (a.children ? 0 : 1) - (b.children ? 0 : 1) || a.name.localeCompare(b.name))
      .map((n) => (n.children ? { ...n, children: sort(n.children) } : n));
  return sort(root.children!);
}

export type Language = "ts" | "js" | "py" | "json" | "css" | "html" | "md" | "text";

export function languageOf(path: string): Language {
  const ext = path.toLowerCase().split(".").pop() ?? "";
  if (["ts", "tsx", "mts", "cts"].includes(ext)) return "ts";
  if (["js", "jsx", "mjs", "cjs"].includes(ext)) return "js";
  if (ext === "py") return "py";
  if (["json", "jsonl"].includes(ext)) return "json";
  if (["css", "scss"].includes(ext)) return "css";
  if (["html", "htm", "xml", "svg"].includes(ext)) return "html";
  if (["md", "mdx", "markdown"].includes(ext)) return "md";
  return "text";
}

export type TokenKind = "keyword" | "string" | "comment" | "number" | "plain";
export interface Token {
  kind: TokenKind;
  text: string;
}

const KEYWORDS: Partial<Record<Language, Set<string>>> = {
  ts: new Set("import export from const let var function return if else for while do switch case break continue new class extends implements interface type enum async await try catch finally throw of in as default public private protected readonly static void null undefined true false this typeof keyof".split(" ")),
  js: new Set("import export from const let var function return if else for while do switch case break continue new class extends async await try catch finally throw of in default void null undefined true false this typeof".split(" ")),
  py: new Set("import from as def class return if elif else for while in not and or is None True False try except finally raise with lambda yield async await pass break continue global nonlocal".split(" ")),
  json: new Set(["true", "false", "null"]),
};

/** Tokens of one line, for simple highlighting (no parser: strings, comments, numbers, keywords). */
export function highlightLine(line: string, language: Language): Token[] {
  if (language === "text" || language === "md") return [{ kind: "plain", text: line }];
  const comment = language === "py" ? "#" : language === "html" ? "<!--" : language === "css" ? "/*" : "//";
  const re = new RegExp(
    `(${comment.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}.*$)|("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`)|(\\b\\d+(?:\\.\\d+)?\\b)|([A-Za-z_$][\\w$]*)`,
    "g",
  );
  const words = KEYWORDS[language];
  const out: Token[] = [];
  let last = 0;
  for (const m of line.matchAll(re)) {
    const start = m.index ?? 0;
    if (start > last) {
      const prev = out[out.length - 1];
      if (prev?.kind === "plain") prev.text += line.slice(last, start);
      else out.push({ kind: "plain", text: line.slice(last, start) });
    }
    const kind: TokenKind = m[1] ? "comment" : m[2] ? "string" : m[3] ? "number" : words?.has(m[4]!) ? "keyword" : "plain";
    const prev = out[out.length - 1];
    if (kind === "plain" && prev?.kind === "plain") prev.text += m[0];
    else out.push({ kind, text: m[0] });
    last = start + m[0].length;
  }
  if (last < line.length) {
    const prev = out[out.length - 1];
    if (prev?.kind === "plain") prev.text += line.slice(last);
    else out.push({ kind: "plain", text: line.slice(last) });
  }
  return out;
}

export interface FileView {
  path: string;
  language: Language;
  lines: string[];
  truncated: boolean;
  binary: boolean;
}

/** A file's text for the viewer; binary files and very large files are not shown in full. */
export function fileView(path: string, data: Buffer, maxBytes = 512 * 1024): FileView {
  const binary = data.subarray(0, 8000).includes(0);
  const truncated = data.length > maxBytes;
  const text = binary ? "" : data.subarray(0, maxBytes).toString("utf8");
  return { path, language: languageOf(path), lines: binary ? [] : text.replace(/\r\n?/g, "\n").split("\n"), truncated, binary };
}

export interface SymbolHit {
  name: string;
  kind: string;
  path: string;
  line: number;
}

/** Symbols matching a name, from the code index (rows like "name (kind) in path:line: ..."). */
export function findSymbols(db: DatabaseSync, teamId: string, query: string, limit = 20): SymbolHit[] {
  const q = query.trim();
  if (!q || !/^[\w$.-]+$/.test(q)) return [];
  let rows: { text: string }[] = [];
  try {
    rows = db
      .prepare("SELECT text FROM team_search WHERE team_search MATCH ? AND kind='code' AND team_id=? LIMIT 400")
      .all(`"${q.replace(/"/g, "")}"*`, teamId) as { text: string }[];
  } catch {
    return [];
  }
  const hits: SymbolHit[] = [];
  const lower = q.toLowerCase();
  for (const row of rows)
    for (const line of row.text.split("\n")) {
      const m = /^([\w$]+) \((\w+)\) in (.+?):(\d+):/.exec(line);
      if (m && m[1]!.toLowerCase().includes(lower)) hits.push({ name: m[1]!, kind: m[2]!, path: m[3]!, line: Number(m[4]) });
    }
  return hits
    .sort((a, b) => Number(b.name.toLowerCase() === lower) - Number(a.name.toLowerCase() === lower) || Number(b.name.toLowerCase().startsWith(lower)) - Number(a.name.toLowerCase().startsWith(lower)) || a.name.length - b.name.length)
    .slice(0, limit);
}

/** "src/x.ts:12", "src/x.ts:12:5" or "src/x.ts" in text, as a path, line and column. */
export function fileReference(text: string): { path: string; line?: number; column?: number } | null {
  const m = /^([\w.@-][\w./@-]*\.[A-Za-z0-9]{1,6})(?::(\d+)(?::(\d+))?)?$/.exec(text.trim());
  if (!m || !m[1]!.includes("/") || m[1]!.includes("..") || /^\w+:\/\//.test(text.trim())) return null;
  return { path: m[1]!, ...(m[2] ? { line: Number(m[2]) } : {}), ...(m[3] ? { column: Number(m[3]) } : {}) };
}

/** File references in plain text, with where they are; web addresses and times like 10:30 are not files. */
export function fileReferencesIn(text: string): { start: number; end: number; ref: { path: string; line?: number; column?: number } }[] {
  const out: { start: number; end: number; ref: { path: string; line?: number; column?: number } }[] = [];
  const re = /(^|[\s("'\[])((?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z0-9]{1,6}(?::\d+(?::\d+)?)?)(?=$|[\s)"',;\].!?])/g;
  for (const m of text.matchAll(re)) {
    const token = m[2]!;
    const start = (m.index ?? 0) + m[1]!.length;
    // Part of a web address: "https://host/a/b.ts" or "host.com/a.ts".
    const before = text.slice(Math.max(0, start - 12), start);
    if (/:\/\/[^\s]*$/.test(before) || /^[\w-]+\.(?:com|org|net|io|dev|app|ai)\//i.test(token)) continue;
    const ref = fileReference(token.replace(/[.!?]$/, ""));
    if (ref) out.push({ start, end: start + token.length, ref });
  }
  return out;
}

/** The editor argument that opens a file at a line and column (VS Code family: \`-g path:line:column\`). */
export function editorGotoArgs(fullPath: string, line?: number, column?: number): string[] {
  return ["-g", `${fullPath}${line ? `:${line}${column ? `:${column}` : ""}` : ""}`];
}
