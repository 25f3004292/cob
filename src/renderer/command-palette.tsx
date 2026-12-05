/**
 * Command palette: Ctrl+K (Cmd+K on a Mac) opens a search over every chat
 * command, screen and recent item (runs, plan items, files), with keyboard
 * navigation: arrows to move, Enter to run, Escape to close.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { paletteItems, searchPalette, type PaletteItem, type PaletteSource } from "../core/palette";
import { openFileInApp } from "./open-file";

const KIND_LABEL: Record<PaletteItem["kind"], string> = { command: "Command", screen: "Screen", run: "Run", plan: "Plan", file: "File" };

/** What choosing an item does. */
export async function runPaletteItem(item: PaletteItem, api: { sendTeamChat?: (runId: string | null, text: string) => Promise<unknown>; openProjectFile?: (path: string) => Promise<unknown> } = window.cobble ?? {}): Promise<void> {
  if (item.kind === "command" && item.prefill) {
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("cobble:prefill-chat", { detail: item.value }));
  } else if (item.kind === "command") await api.sendTeamChat?.(null, item.value);
  else if (item.kind === "run") await api.sendTeamChat?.(null, `logs ${item.value.slice(0, 8)}`);
  else if (item.kind === "file") openFileInApp(item.value);
  else if (item.kind === "plan") window.dispatchEvent(new CustomEvent("cobble:navigate", { detail: "tab:Teams" }));
  else window.dispatchEvent(new CustomEvent("cobble:navigate", { detail: item.value }));
}

/** Arrow keys and Enter over a list of results. */
export function paletteKey(key: string, active: number, count: number): { active: number; choose?: boolean; close?: boolean } {
  if (key === "ArrowDown") return { active: count ? (active + 1) % count : 0 };
  if (key === "ArrowUp") return { active: count ? (active - 1 + count) % count : 0 };
  if (key === "Enter") return { active, choose: count > 0 };
  if (key === "Escape") return { active, close: true };
  return { active };
}

export function PaletteList({ results, active, onChoose }: { results: PaletteItem[]; active: number; onChoose: (item: PaletteItem) => void }) {
  if (!results.length) return <p className="palette-empty">Nothing matches.</p>;
  return (
    <ul className="palette-results" role="listbox">
      {results.map((item, i) => (
        <li
          key={`${item.kind}:${item.value}`}
          role="option"
          aria-selected={i === active}
          className={i === active ? "is-active" : ""}
          onMouseDown={(e) => {
            e.preventDefault();
            onChoose(item);
          }}
        >
          <span className="palette-kind">{KIND_LABEL[item.kind]}</span>
          <span className="palette-label">{item.label}</span>
          {item.hint ? <span className="palette-hint">{item.hint}</span> : null}
        </li>
      ))}
    </ul>
  );
}

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [source, setSource] = useState<PaletteSource>({ runs: [], planItems: [], files: [] });
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    void window.cobble?.paletteSource?.().then(setSource, () => undefined);
    setTimeout(() => input.current?.focus(), 0);
  }, [open]);
  const items = useMemo(() => paletteItems(source), [source]);
  const results = useMemo(() => searchPalette(items, query), [items, query]);
  if (!open) return null;
  const choose = (item: PaletteItem) => {
    setOpen(false);
    void runPaletteItem(item).catch(() => undefined);
  };
  return (
    <div className="palette-backdrop" onMouseDown={() => setOpen(false)}>
      <div className="palette" role="dialog" aria-label="Command palette" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={input}
          value={query}
          placeholder="Type a command, screen, run, plan item or file…"
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            const next = paletteKey(e.key, active, results.length);
            if (next.active !== active) e.preventDefault();
            setActive(next.active);
            if (next.close) setOpen(false);
            if (next.choose) {
              e.preventDefault();
              choose(results[next.active]!);
            }
          }}
        />
        <PaletteList results={results} active={active} onChoose={choose} />
      </div>
    </div>
  );
}
