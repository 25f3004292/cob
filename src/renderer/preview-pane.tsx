/**
 * Live preview: the controls over the preview's side view (reload, open in
 * the browser, stop, expand) and a panel to start it, set its command and
 * read the dev server's last log lines.
 */
import React, { useCallback, useEffect, useState } from "react";
import type { PreviewStatus } from "../core/preview";

type PanelState = { open: boolean; expanded: boolean; width: number; url?: string };

export function PreviewControls({ state, onAction }: { state: PanelState; onAction: (kind: "reload" | "browser" | "close" | "expand" | "restore") => void }) {
  if (!state.open) return null;
  return (
    <div className="preview-header sign-in-panel-header" style={{ position: "fixed", top: 0, right: 0, width: state.expanded ? "100%" : state.width, zIndex: 50, background: "var(--surface, #fff)" }}>
      <span className="sign-in-panel-title">Preview · {state.url}</span>
      <button type="button" onClick={() => onAction("reload")}>Reload</button>
      <button type="button" onClick={() => onAction("browser")}>Open in browser</button>
      <button type="button" onClick={() => onAction(state.expanded ? "restore" : "expand")}>{state.expanded ? "Restore" : "Expand"}</button>
      <button type="button" onClick={() => onAction("close")}>Stop</button>
    </div>
  );
}

export function PreviewPaneView({ status, command, onCommand, onStart, busy, note }: { status: PreviewStatus; command: string; onCommand: (c: string) => void; onStart: () => void; busy?: boolean; note?: string }) {
  return (
    <div className="preview-pane">
      <p>
        {status.running ? (status.url ? `Running at ${status.url} (${status.command}).` : `Starting ${status.command}…`) : "The preview runs the project's own dev server here, on this PC."}
      </p>
      <div className="preview-controls">
        <button type="button" disabled={busy} onClick={onStart}>
          {status.running ? "Restart the preview" : "Start the preview"}
        </button>
        <input value={command} placeholder="Command (empty: the project's dev or start script)" onChange={(e) => onCommand(e.target.value)} aria-label="Preview command" />
      </div>
      {note ? <p className="preview-note">{note}</p> : null}
      {status.log.length ? <pre className="preview-log" aria-label="Server log">{status.log.slice(-15).join("\n")}</pre> : null}
    </div>
  );
}

export function PreviewPane() {
  const [status, setStatus] = useState<PreviewStatus>({ running: false, log: [] });
  const [command, setCommand] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const load = useCallback(() => void window.cobble?.previewStatus?.().then(setStatus, () => undefined), []);
  useEffect(() => {
    load();
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [load]);
  return (
    <PreviewPaneView
      status={status}
      command={command}
      busy={busy}
      note={note}
      onCommand={setCommand}
      onStart={async () => {
        setBusy(true);
        setNote("");
        try {
          await window.cobble?.savePreviewCommand?.(command);
          const s = await window.cobble?.startPreview?.();
          if (s) setStatus(s);
          if (s && !s.url) setNote("The dev server did not say its address yet; its log is below.");
        } catch (cause) {
          setNote(String(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : cause));
        } finally {
          setBusy(false);
        }
      }}
    />
  );
}

/** The controls over the side view, always shown while the preview is open. */
export function PreviewHeader() {
  const [state, setState] = useState<PanelState>({ open: false, expanded: false, width: 560 });
  useEffect(() => window.cobble?.onPreviewPanel?.(setState), []);
  return <PreviewControls state={state} onAction={(kind) => void window.cobble?.previewPanel?.({ kind }).then(setState, () => undefined)} />;
}
