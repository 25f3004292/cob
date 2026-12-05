/** Agent health: each agent's state with one-click fixes. */
import React, { useCallback, useEffect, useState } from "react";
import type { AgentHealthRow, HealthFix } from "../core/agent-health";

const STATE_LABEL: Record<AgentHealthRow["state"], string> = {
  ready: "Ready",
  "signed-out": "Signed out",
  "at-limit": "At limit",
  "not-installed": "Not installed",
  error: "Last task failed",
};

export function AgentHealthView({ rows, onFix, busy }: { rows: AgentHealthRow[]; onFix: (fix: HealthFix) => void; busy?: boolean }) {
  return (
    <table className="agent-health">
      <thead>
        <tr>
          <th>Agent</th>
          <th>State</th>
          <th>Signed in</th>
          <th>Usage</th>
          <th>Roles</th>
          <th>Fix</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.agent} className={`agent-health-${r.state}`} data-agent={r.agent}>
            <td>{r.name}</td>
            <td title={r.summary}>
              {STATE_LABEL[r.state]}
              {r.lastError ? <div className="agent-health-error">{r.lastError}</div> : null}
            </td>
            <td>{r.signedIn === undefined ? "—" : r.signedIn ? "Yes" : "No"}</td>
            <td>{r.installed ? `${r.usagePercent}%${r.atLimit && r.resetsAt ? ` · resets ${new Date(r.resetsAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}` : "—"}</td>
            <td>{r.roles.length ? r.roles.join(", ") : "—"}</td>
            <td>
              {r.fixes.map((fix) => (
                <button key={fix.kind} type="button" disabled={busy} onClick={() => onFix(fix)}>
                  {fix.label}
                </button>
              ))}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function AgentHealthPanel() {
  const [rows, setRows] = useState<AgentHealthRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const load = useCallback(async (refresh = false) => {
    try {
      setRows((await window.cobble?.agentHealth?.(refresh)) ?? []);
    } catch (cause) {
      setNote(String(cause instanceof Error ? cause.message : cause));
    }
  }, []);
  useEffect(() => {
    void load();
    return window.cobble?.onTeam?.(() => void load());
  }, [load]);
  const fix = async (f: HealthFix) => {
    setBusy(true);
    setNote("");
    try {
      if (f.kind === "sign-in") await window.cobble?.signInStart?.(f.agent);
      else if (f.kind === "use-fallback") await window.cobble?.giveRolesTo?.(f.agent, f.to);
      else setNote(`Install ${f.agent} from its website, then press Check again.`);
      await load();
    } catch (cause) {
      setNote(String(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : cause));
    } finally {
      setBusy(false);
    }
  };
  if (rows === null) return <p>Checking the agents…</p>;
  return (
    <div className="agent-health-panel">
      <AgentHealthView rows={rows} onFix={(f) => void fix(f)} busy={busy} />
      <button type="button" disabled={busy} onClick={() => void load(true)}>
        Check again
      </button>
      {note ? <p className="agent-health-note">{note}</p> : null}
    </div>
  );
}
