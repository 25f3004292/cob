/**
 * Stage report: the last local stage run of each commit, with checks passed
 * and failed, screenshots, scenario results, resource use and the server log.
 */
import React, { useCallback, useEffect, useState } from "react";
import type { StageReport } from "../core/service";

function fileUrl(path: string): string {
  return `file:///${path.replace(/\\/g, "/").replace(/^\/+/, "")}`;
}

export function StageReportView({ report }: { report: StageReport }) {
  const shots = report.pages.filter((p) => p.screenshot);
  return (
    <article className={`stage-report ${report.passed ? "is-passed" : "is-failed"}`}>
      <h4>
        {report.passed ? "Passed" : "Failed"} · <code>{report.commit.slice(0, 7)}</code> ·{" "}
        {new Date(report.at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
      </h4>
      {report.failures.length ? (
        <ul className="stage-failures">
          {report.failures.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      ) : null}
      {report.notes.length ? (
        <ul className="stage-notes">
          {report.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
      <p className="stage-resources">
        {report.resources
          ? `Peak memory ${report.resources.peakMemoryMb} MB · CPU time ${report.resources.cpuSeconds} s · ${report.resources.processes} process${report.resources.processes === 1 ? "" : "es"}`
          : "Resource use was not measured."}
      </p>
      {report.pages.length ? (
        <table className="stage-pages">
          <thead>
            <tr>
              <th>Page</th>
              <th>Status</th>
              <th>Load</th>
              <th>Console errors</th>
            </tr>
          </thead>
          <tbody>
            {report.pages.map((p) => (
              <tr key={p.path} className={p.status >= 400 || p.consoleErrors.length ? "is-bad" : ""}>
                <td>{p.path}</td>
                <td>{p.status}</td>
                <td>{(p.loadMs / 1000).toFixed(1)} s</td>
                <td>{p.consoleErrors.length || "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {report.scenarios.length ? (
        <ul className="stage-scenarios">
          {report.scenarios.map((s) => (
            <li key={s.name} className={s.passed ? "is-passed" : "is-failed"}>
              {s.passed ? "✓" : "✗"} {s.name}
              {s.failedStep ? ` — step ${s.failedStep.number} (${s.failedStep.step}): ${s.failedStep.reason}` : ""}
              {s.screenshot ? <img src={fileUrl(s.screenshot)} alt={`${s.name} at the failing step`} loading="lazy" /> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {shots.length ? (
        <div className="stage-shots">
          {shots.map((p) => (
            <figure key={p.path}>
              <img src={fileUrl(p.screenshot!)} alt={`Screenshot of ${p.path}`} loading="lazy" />
              <figcaption>{p.path}</figcaption>
            </figure>
          ))}
        </div>
      ) : null}
      {report.log ? (
        <details>
          <summary>Server log</summary>
          <pre>{report.log}</pre>
        </details>
      ) : null}
    </article>
  );
}

export function StagePanelView({
  reports,
  selected,
  onSelect,
  onRun,
  running,
}: {
  reports: StageReport[];
  selected?: string;
  onSelect: (commit: string) => void;
  onRun?: () => void;
  running?: boolean;
}) {
  const current = reports.find((r) => r.commit === selected) ?? reports[0];
  return (
    <div className="stage-panel">
      <div className="stage-panel-head">
        {onRun ? (
          <button type="button" disabled={running} onClick={onRun}>
            {running ? "Running the stage…" : "Run the stage"}
          </button>
        ) : null}
        {reports.length > 1 ? (
          <select value={current?.commit} onChange={(e) => onSelect(e.target.value)} aria-label="Commit">
            {reports.map((r) => (
              <option key={r.commit} value={r.commit}>
                {r.commit.slice(0, 7)} · {r.passed ? "passed" : "failed"}
              </option>
            ))}
          </select>
        ) : null}
      </div>
      {current ? <StageReportView report={current} /> : <p>The local stage has not run yet. It hosts the project on this PC and checks it, with no AI.</p>}
    </div>
  );
}

export function StagePanel() {
  const [reports, setReports] = useState<StageReport[]>([]);
  const [selected, setSelected] = useState<string>();
  const [running, setRunning] = useState(false);
  const load = useCallback(() => void window.cobble?.stageReports?.().then(setReports, () => undefined), []);
  useEffect(load, [load]);
  return (
    <StagePanelView
      reports={reports}
      selected={selected}
      onSelect={setSelected}
      running={running}
      onRun={
        window.cobble?.runStage
          ? () => {
              setRunning(true);
              void window.cobble!.runStage!().finally(() => {
                setRunning(false);
                setSelected(undefined);
                load();
              });
            }
          : undefined
      }
    />
  );
}
