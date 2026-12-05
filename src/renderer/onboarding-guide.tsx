/**
 * The first-run guide: agents, sign-in, a first project and a tiny demo plan.
 * It can be skipped at any step and does not show again once finished.
 */
import React, { useCallback, useEffect, useState } from "react";
import type { OnboardingView } from "../core/onboarding";

export interface OnboardingActions {
  check: () => void;
  signIn: (agent: string) => void;
  openProject: () => void;
  startDemo: () => void;
  finish: () => void;
}

export function OnboardingGuideView({ view, actions, busy, note }: { view: OnboardingView; actions: OnboardingActions; busy?: boolean; note?: string }) {
  return (
    <div className="onboarding-backdrop">
      <div className="onboarding" role="dialog" aria-label="Get started with Cobble">
        <h2>Get started</h2>
        <p className="onboarding-lead">Four short steps. Your agents run on this PC with your own sign-ins.</p>
        <ol className="onboarding-steps">
          {view.steps.map((step) => (
            <li key={step.id} className={step.done ? "is-done" : step.id === view.current ? "is-current" : ""}>
              <strong>
                {step.done ? "✓ " : ""}
                {step.title}
              </strong>
              <p>{step.detail}</p>
              {step.id === "agents" && view.current === "agents" ? (
                <button type="button" disabled={busy} onClick={actions.check}>
                  Check again
                </button>
              ) : null}
              {step.id === "sign-in" && view.current === "sign-in" ? (
                <div className="onboarding-agents">
                  {view.agents
                    .filter((a) => a.installed && a.signedIn === false)
                    .map((a) => (
                      <button key={a.agent} type="button" disabled={busy} onClick={() => actions.signIn(a.agent)}>
                        Sign in to {a.name}
                      </button>
                    ))}
                  <button type="button" disabled={busy} onClick={actions.check}>
                    I signed in
                  </button>
                </div>
              ) : null}
              {step.id === "project" && view.current === "project" ? (
                <button type="button" disabled={busy} onClick={actions.openProject}>
                  Start or open a project
                </button>
              ) : null}
              {step.id === "demo" && view.current === "demo" ? (
                <button type="button" disabled={busy} onClick={actions.startDemo}>
                  Start the demo plan
                </button>
              ) : null}
            </li>
          ))}
        </ol>
        {note ? <p className="onboarding-note">{note}</p> : null}
        <button type="button" className="onboarding-skip" onClick={actions.finish}>
          {view.current === "done" ? "Done" : "Skip for now"}
        </button>
      </div>
    </div>
  );
}

/** Shows the guide while it is needed; the project step opens the usual project dialog. */
export function OnboardingGuide({ openProject, projectCount }: { openProject: () => void; projectCount: number }) {
  const [view, setView] = useState<OnboardingView | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [closed, setClosed] = useState(false);
  const load = useCallback((refresh = false) => void window.cobble?.onboarding?.(refresh).then(setView, () => undefined), []);
  useEffect(() => load(), [load, projectCount]);
  useEffect(() => window.cobble?.onSignInPanel?.((p) => !p.open && load(true)), [load]);
  if (!view || closed || (!view.needed && view.current !== "done") || !window.cobble?.onboarding) return null;
  if (!view.needed) return null;
  const run = async (fn: () => Promise<unknown> | undefined) => {
    setBusy(true);
    setNote("");
    try {
      await fn();
    } catch (cause) {
      setNote(String(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : cause));
    } finally {
      setBusy(false);
      load(true);
    }
  };
  return (
    <OnboardingGuideView
      view={view}
      busy={busy}
      note={note}
      actions={{
        check: () => void run(async () => undefined),
        signIn: (agent) => void run(() => window.cobble!.signInStart?.(agent)),
        openProject,
        startDemo: () => void run(() => window.cobble!.startDemoPlan?.()),
        finish: () => {
          setClosed(true);
          void window.cobble?.finishOnboarding?.();
        },
      }}
    />
  );
}
