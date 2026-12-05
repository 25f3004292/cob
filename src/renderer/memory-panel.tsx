/** Memory: what the team has learned about the project, with delete and add. */
import React, { useCallback, useEffect, useState } from "react";
import type { MemoryPage } from "../core/service-app";

function when(iso: string): string {
  return new Date(iso).toLocaleDateString([], { day: "numeric", month: "short" });
}

export function MemoryView({ page, onForget, onAdd, busy, note }: { page: MemoryPage; onForget: (id: string) => void; onAdd: (text: string) => void; busy?: boolean; note?: string }) {
  const [draft, setDraft] = useState("");
  return (
    <div className="memory-panel">
      <p className="memory-notes">
        {page.notesFiles.length ? `The team reads ${page.notesFiles.join(", ")} from the project.` : "The project has no notes file for agents (AGENTS.md, CLAUDE.md or CONTRIBUTING.md)."}
      </p>
      <h4>Lessons</h4>
      {page.lessons.length ? (
        <ul className="memory-lessons">
          {page.lessons.map((l) => (
            <li key={l.id}>
              <span className="memory-text">{l.text}</span>
              <span className="memory-meta">
                {l.hits > 1 ? `seen ${l.hits} times` : "seen once"} · last {when(l.lastSeen)} · from {l.source}
              </span>
              <button type="button" disabled={busy} onClick={() => onForget(l.id)} aria-label={`Forget: ${l.text}`}>
                Forget
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p>No lessons yet. The team learns them from its own notes as it works.</p>
      )}
      <form
        className="memory-add"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) onAdd(draft.trim());
          setDraft("");
        }}
      >
        <input value={draft} placeholder="Add a lesson, e.g. The relay test is slow on this PC." onChange={(e) => setDraft(e.target.value)} aria-label="New lesson" />
        <button type="submit" disabled={busy || draft.trim().length < 10}>
          Add
        </button>
      </form>
      {note ? <p className="memory-error">{note}</p> : null}
      {page.similar ? (
        <details>
          <summary>Similar earlier work</summary>
          <pre>{page.similar}</pre>
        </details>
      ) : null}
    </div>
  );
}

export function MemoryPanel() {
  const [page, setPage] = useState<MemoryPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const load = useCallback(() => void window.cobble?.memoryPage?.().then(setPage, () => undefined), []);
  useEffect(load, [load]);
  const act = async (fn: () => Promise<unknown> | undefined) => {
    setBusy(true);
    setNote("");
    try {
      await fn();
    } catch (cause) {
      setNote(String(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : cause));
    } finally {
      setBusy(false);
      load();
    }
  };
  if (!page) return <p>Loading…</p>;
  return <MemoryView page={page} busy={busy} note={note} onForget={(id) => void act(() => window.cobble?.forgetLesson?.(id))} onAdd={(text) => void act(() => window.cobble?.addLesson?.(text))} />;
}
