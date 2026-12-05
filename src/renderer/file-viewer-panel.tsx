/**
 * Files in the app: a light file tree, a read-only code viewer with simple
 * highlighting, and search over symbols (code index) and file names.
 * Opened from chat links like `src/x.ts:12` and from the Git panel.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { highlightLine, type FileView, type SymbolHit, type TreeNode } from "../core/file-viewer";

export { openFileInApp } from "./open-file";

export function FileTreeView({ nodes, open, onToggle, onOpen, selected }: { nodes: TreeNode[]; open: ReadonlySet<string>; onToggle: (path: string) => void; onOpen: (path: string) => void; selected?: string }) {
  return (
    <ul className="file-tree">
      {nodes.map((n) =>
        n.children ? (
          <li key={n.path} className="is-folder">
            <button type="button" aria-expanded={open.has(n.path)} onClick={() => onToggle(n.path)}>
              {open.has(n.path) ? "▾" : "▸"} {n.name}
            </button>
            {open.has(n.path) ? <FileTreeView nodes={n.children} open={open} onToggle={onToggle} onOpen={onOpen} selected={selected} /> : null}
          </li>
        ) : (
          <li key={n.path} className={n.path === selected ? "is-file is-selected" : "is-file"}>
            <button type="button" onClick={() => onOpen(n.path)}>
              {n.name}
            </button>
          </li>
        ),
      )}
    </ul>
  );
}

export function CodeView({ file, line }: { file: FileView; line?: number }) {
  if (file.binary) return <p className="code-note">This file is not text, so it is not shown.</p>;
  return (
    <div className="code-view">
      <div className="code-path">
        {file.path}
        {file.truncated ? " · only the start is shown" : ""}
      </div>
      <pre>
        {file.lines.map((text, i) => (
          <div key={i} id={`code-line-${i + 1}`} className={i + 1 === line ? "code-line is-target" : "code-line"}>
            <span className="code-number">{i + 1}</span>
            <span className="code-text">
              {highlightLine(text, file.language).map((t, j) =>
                t.kind === "plain" ? (
                  <React.Fragment key={j}>{t.text}</React.Fragment>
                ) : (
                  <span key={j} className={`tok-${t.kind}`}>
                    {t.text}
                  </span>
                ),
              )}
            </span>
          </div>
        ))}
      </pre>
    </div>
  );
}

/** File names matching every typed word. */
export function matchFiles(nodes: TreeNode[], query: string, limit = 12): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const out: string[] = [];
  const walk = (list: TreeNode[]) => {
    for (const n of list) {
      if (out.length >= limit) return;
      if (n.children) walk(n.children);
      else if (words.every((w) => n.path.toLowerCase().includes(w))) out.push(n.path);
    }
  };
  walk(nodes);
  return out;
}

export function FilesPanel() {
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [file, setFile] = useState<FileView | null>(null);
  const [line, setLine] = useState<number>();
  const [query, setQuery] = useState("");
  const [symbols, setSymbols] = useState<SymbolHit[]>([]);
  const [error, setError] = useState("");
  const viewer = useRef<HTMLDivElement>(null);
  useEffect(() => void window.cobble?.projectFileTree?.().then(setTree, () => setTree([])), []);
  const show = async (path: string, at?: number) => {
    setError("");
    try {
      const view = await window.cobble!.readProjectFile!(path);
      setFile(view);
      setLine(at);
      // Unfold the folders down to the file.
      const parts = path.split("/");
      setOpen((prev) => new Set([...prev, ...parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"))]));
      setTimeout(() => viewer.current?.querySelector(`#code-line-${at ?? 1}`)?.scrollIntoView({ block: "center" }), 30);
    } catch (cause) {
      setError(String(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : cause));
    }
  };
  useEffect(() => {
    const onOpen = (e: Event) => {
      const d = (e as CustomEvent).detail as { path?: string; line?: number };
      if (d?.path) void show(d.path, d.line);
    };
    window.addEventListener("cobble:open-file", onOpen);
    return () => window.removeEventListener("cobble:open-file", onOpen);
  }, []);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) return setSymbols([]);
    const timer = setTimeout(() => void window.cobble?.findSymbols?.(q).then(setSymbols, () => setSymbols([])), 150);
    return () => clearTimeout(timer);
  }, [query]);
  const files = useMemo(() => matchFiles(tree, query), [tree, query]);
  return (
    <div className="files-panel">
      <div className="files-side">
        <input value={query} placeholder="Find a symbol or file…" onChange={(e) => setQuery(e.target.value)} aria-label="Find a symbol or file" />
        {query.trim().length >= 2 ? (
          <ul className="files-results">
            {symbols.map((s) => (
              <li key={`${s.path}:${s.line}:${s.name}`}>
                <button type="button" onClick={() => void show(s.path, s.line)}>
                  <strong>{s.name}</strong> <span>{s.kind} · {s.path}:{s.line}</span>
                </button>
              </li>
            ))}
            {files.map((p) => (
              <li key={p}>
                <button type="button" onClick={() => void show(p)}>
                  {p}
                </button>
              </li>
            ))}
            {!symbols.length && !files.length ? <li className="code-note">Nothing found.</li> : null}
          </ul>
        ) : (
          <FileTreeView
            nodes={tree}
            open={open}
            selected={file?.path}
            onToggle={(p) => setOpen((prev) => {
              const next = new Set(prev);
              if (next.has(p)) next.delete(p);
              else next.add(p);
              return next;
            })}
            onOpen={(p) => void show(p)}
          />
        )}
      </div>
      <div className="files-main" ref={viewer}>
        {error ? <p className="code-note">{error}</p> : file ? <CodeView file={file} line={line} /> : <p className="code-note">Choose a file to read it here.</p>}
      </div>
    </div>
  );
}
