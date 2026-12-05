/**
 * Changes: each run's changed files with their diff, the task that made each
 * change and its check; runs held for review are approved or rejected here.
 */
import React, { useCallback, useEffect, useState } from "react";
import type { RunChanges } from "../core/service-review";

export function ChangesView({
  changes,
  onApprove,
  onReject,
  busy,
}: {
  changes: RunChanges;
  onApprove?: () => void;
  onReject?: (note: string) => void;
  busy?: boolean;
}) {
  const [note, setNote] = useState("");
  return (
    <div className="changes-view">
      <h4>
        {changes.goal} <code>{changes.runId.slice(0, 8)}</code> · {changes.held ? "waiting for your review" : changes.state}
      </h4>
      {changes.files.length ? (
        <ul className="changes-files">
          {changes.files.map((f) => (
            <li key={f.path}>
              <details>
                <summary>
                  <code>{f.path}</code>
                  {f.task ? (
                    <span className="changes-task">
                      {" "}
                      · {f.task.id} {f.task.title}
                      {f.task.checkPassed === undefined ? "" : f.task.checkPassed ? " · check passed" : " · check failed"}
                    </span>
                  ) : null}
                </summary>
                <pre className="changes-diff">{f.diff || "(no text diff)"}</pre>
              </details>
            </li>
          ))}
        </ul>
      ) : (
        <p>No changed files.</p>
      )}
      {changes.held && onApprove && onReject ? (
        <div className="changes-review">
          <button type="button" disabled={busy} onClick={onApprove}>
            Approve and merge
          </button>
          <input value={note} placeholder="What is wrong? (goes to the planner)" onChange={(e) => setNote(e.target.value)} aria-label="Reason for rejecting" />
          <button type="button" disabled={busy || note.trim().length < 3} onClick={() => onReject(note.trim())}>
            Reject
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function ChangesPanel() {
  const [runs, setRuns] = useState<{ id: string; label: string; held: boolean }[]>([]);
  const [hold, setHold] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [changes, setChanges] = useState<RunChanges | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const load = useCallback(async () => {
    const all: unknown[] = (await window.cobble?.teamRuns?.().catch(() => [])) ?? [];
    const held: string[] = (await window.cobble?.heldRuns?.().catch(() => [] as string[])) ?? [];
    const on = (await window.cobble?.holdForReview?.().catch(() => false)) ?? false;
    setHold(!!on);
    const list = (all as { id: string; goal: string; state: string }[])
      .filter((r) => held.includes(r.id) || r.state === "done")
      .slice(0, 15)
      .map((r) => ({ id: r.id, held: held.includes(r.id), label: r.goal.replace(/^Backlog item:\s*/i, "").split(/ — done when:| -- done when:|: /)[0]!.slice(0, 70) }));
    list.sort((a, b) => Number(b.held) - Number(a.held));
    setRuns(list);
    setSelected((s) => s ?? list[0]?.id);
  }, []);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    if (!selected) return setChanges(null);
    void window.cobble?.runChanges?.(selected).then(setChanges, () => setChanges(null));
  }, [selected]);
  const act = async (fn: () => Promise<unknown> | undefined) => {
    setBusy(true);
    setNote("");
    try {
      setNote(String((await fn()) ?? ""));
    } catch (cause) {
      setNote(String(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : cause));
    } finally {
      setBusy(false);
      setSelected(undefined);
      void load();
    }
  };
  return (
    <div className="changes-panel">
      <label className="changes-hold">
        <input type="checkbox" checked={hold} onChange={(e) => void act(() => window.cobble?.setHoldForReview?.(e.target.checked))} /> Hold work for my review
      </label>
      {runs.length ? (
        <select value={selected} onChange={(e) => setSelected(e.target.value)} aria-label="Run">
          {runs.map((r) => (
            <option key={r.id} value={r.id}>
              {r.held ? "● " : ""}
              {r.label}
            </option>
          ))}
        </select>
      ) : (
        <p>No finished work to show yet.</p>
      )}
      {changes ? (
        <ChangesView
          changes={changes}
          busy={busy}
          onApprove={() => void act(() => window.cobble?.approveRun?.(changes.runId))}
          onReject={(why) => void act(() => window.cobble?.rejectRun?.(changes.runId, why))}
        />
      ) : null}
      {note ? <p className="changes-note">{note}</p> : null}
    </div>
  );
}
