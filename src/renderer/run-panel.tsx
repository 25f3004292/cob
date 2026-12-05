/**
 * Run and ship: the project's run, build and test commands, and deploys to the
 * user's own hosts with the last deploy per target and Roll back.
 */
import React, { useCallback, useEffect, useState } from "react";
import type { DeployMode, DeployRecord, DeployTarget, RunSettings } from "../core/run-ship";

type TargetRow = { target: DeployTarget; name: string; variables: string[]; signedIn?: boolean; last?: DeployRecord };

export function RunPanelView({
  settings,
  targets,
  onSave,
  onDeploy,
  onRollback,
  onCheck,
  busy,
  note,
}: {
  settings: RunSettings;
  targets: TargetRow[];
  onSave: (patch: { run?: string; build?: string; test?: string; output?: string }) => void;
  onDeploy: (target: DeployTarget, mode: DeployMode) => void;
  onRollback: (target: DeployTarget) => void;
  onCheck: () => void;
  busy?: boolean;
  note?: string;
}) {
  const [draft, setDraft] = useState({ run: settings.run ?? "", build: settings.build ?? "", test: settings.test ?? "", output: settings.output ?? "" });
  return (
    <div className="run-panel">
      <form
        className="run-settings"
        onSubmit={(e) => {
          e.preventDefault();
          onSave(draft);
        }}
      >
        {(["run", "build", "test", "output"] as const).map((key) => (
          <label key={key}>
            {key === "output" ? "Build folder" : key[0]!.toUpperCase() + key.slice(1)}{" "}
            <input value={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} aria-label={`${key} command`} />
          </label>
        ))}
        <button type="submit" disabled={busy}>
          Save
        </button>
        <span className="run-kind">Detected: {settings.kind}</span>
      </form>
      <table className="run-targets">
        <thead>
          <tr>
            <th>Host</th>
            <th>Signed in</th>
            <th>Last deploy</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {targets.map((t) => (
            <tr key={t.target}>
              <td title={t.variables.length ? `Uses: ${t.variables.join("; ")}` : ""}>{t.name}</td>
              <td>{t.signedIn === undefined ? "—" : t.signedIn ? "Yes" : "No: sign in with its own CLI"}</td>
              <td>
                {t.last ? (
                  <>
                    {t.last.mode} · {t.last.status} · {new Date(t.last.at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                    {t.last.url ? (
                      <>
                        {" "}
                        · <span className="run-url">{t.last.url}</span>
                      </>
                    ) : null}
                    {t.last.detail ? <div className="run-detail">{t.last.detail}</div> : null}
                  </>
                ) : (
                  "—"
                )}
              </td>
              <td>
                <button type="button" disabled={busy} onClick={() => onDeploy(t.target, "preview")}>
                  Preview deploy
                </button>
                <button type="button" disabled={busy} onClick={() => onDeploy(t.target, "production")}>
                  Production…
                </button>
                <button type="button" disabled={busy} onClick={() => onRollback(t.target)}>
                  Roll back
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="run-help">
        Deploys use your own signed-in tools; Cobble never types keys. Production needs your OK and a passing local stage for this commit.{" "}
        <button type="button" disabled={busy} onClick={onCheck}>
          Check sign-ins
        </button>
      </p>
      {note ? <p className="run-note">{note}</p> : null}
    </div>
  );
}

export function RunPanel() {
  const [settings, setSettings] = useState<RunSettings | null>(null);
  const [targets, setTargets] = useState<TargetRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const load = useCallback(async (check = false) => {
    setSettings((await window.cobble?.runSettings?.().catch(() => null)) ?? { kind: "unknown" });
    setTargets((await window.cobble?.deployTargets?.(check).catch(() => [])) ?? []);
  }, []);
  useEffect(() => void load(), [load]);
  const act = async (fn: () => Promise<unknown> | undefined) => {
    setBusy(true);
    setNote("");
    try {
      const r = (await fn()) as { status?: string; detail?: string; url?: string } | undefined;
      if (r?.status) setNote(`${r.status}${r.url ? `: ${r.url}` : ""}${r.detail ? ` — ${r.detail}` : ""}`);
    } catch (cause) {
      setNote(String(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : cause));
    } finally {
      setBusy(false);
      void load();
    }
  };
  if (!settings) return <p>Loading…</p>;
  return (
    <RunPanelView
      settings={settings}
      targets={targets}
      busy={busy}
      note={note}
      onSave={(patch) => void act(() => window.cobble?.saveRunSettings?.(patch))}
      onCheck={() => void act(() => load(true))}
      onDeploy={(target, mode) => {
        if (mode === "production" && !window.confirm(`Deploy this commit to ${target} production?`)) return;
        void act(() => window.cobble?.deploy?.(target, mode));
      }}
      onRollback={(target) => {
        if (!window.confirm(`Put the previous ${target} production version back?`)) return;
        void act(() => window.cobble?.rollback?.(target));
      }}
    />
  );
}
