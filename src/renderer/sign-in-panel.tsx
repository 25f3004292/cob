/**
 * Sign in from Cobble: a Sign in button on chat lines that say an agent needs
 * a sign-in, and the header of the side window where the provider's own
 * sign-in page opens (resize by dragging its edge, expand, or close).
 */
import React, { useEffect, useRef, useState } from "react";
import type { DesktopApi, SignInPanelView } from "../shared/types";
import { signInAgentIn } from "../shared/sign-in-text";

const NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

function api(): DesktopApi | undefined {
  return typeof window === "undefined" ? undefined : (window as unknown as { cobble?: DesktopApi }).cobble;
}

export function SignInButton({ text }: { text: string }) {
  const agent = signInAgentIn(text);
  const [state, setState] = useState<"idle" | "busy" | "error">("idle");
  const [error, setError] = useState("");
  const desktop = api();
  if (!agent || !desktop?.signInStart) return null;
  return (
    <div className="sign-in-action">
      <button
        type="button"
        className="sign-in-button"
        disabled={state === "busy"}
        onClick={async () => {
          setState("busy");
          setError("");
          try {
            await desktop.signInStart!(agent);
            setState("idle");
          } catch (cause) {
            setState("error");
            setError(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : String(cause));
          }
        }}
      >
        {state === "busy" ? "Opening sign-in…" : `Sign in to ${NAMES[agent]}`}
      </button>
      {error ? <span className="sign-in-error">{error}</span> : null}
    </div>
  );
}

export function SignInPanel() {
  const [panel, setPanel] = useState<SignInPanelView>({ open: false, expanded: false, width: 480 });
  const dragging = useRef(false);
  const desktop = api();
  useEffect(() => desktop?.onSignInPanel?.(setPanel), [desktop]);
  useEffect(() => {
    document.documentElement.style.setProperty("--sign-in-panel-width", panel.open && !panel.expanded ? `${panel.width}px` : "0px");
  }, [panel]);
  if (!panel.open || !desktop?.signInPanel) return null;
  const act = (action: Parameters<NonNullable<DesktopApi["signInPanel"]>>[0]) => void desktop.signInPanel!(action).then(setPanel, () => undefined);
  const startDrag = (event: React.PointerEvent) => {
    event.preventDefault();
    dragging.current = true;
    let last = 0;
    const move = (e: PointerEvent) => {
      if (!dragging.current || Date.now() - last < 30) return;
      last = Date.now();
      act({ kind: "resize", width: window.innerWidth - e.clientX });
    };
    const up = () => {
      dragging.current = false;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const width = panel.expanded ? window.innerWidth : panel.width;
  return (
    <aside className="sign-in-panel" style={{ width }} aria-label="Sign-in window">
      {!panel.expanded ? <div className="sign-in-panel-edge" onPointerDown={startDrag} title="Drag to resize" /> : null}
      <header className="sign-in-panel-header">
        <span className="sign-in-panel-title">Sign in to {NAMES[panel.agent ?? ""] ?? panel.agent}</span>
        <button type="button" onClick={() => act({ kind: "browser" })} title="Open this page in your browser">
          Open in browser
        </button>
        <button type="button" onClick={() => act({ kind: panel.expanded ? "restore" : "expand" })}>
          {panel.expanded ? "Restore" : "Expand"}
        </button>
        <button type="button" aria-label="Close" onClick={() => act({ kind: "close" })}>
          ×
        </button>
      </header>
    </aside>
  );
}
