/** Readable logs: app, daemon and run logs, filtered by level, source and run. */
import React, { useCallback, useEffect, useState } from "react";
import type { LogEntry, LogFilter, LogLevel, LogSource } from "../core/logs";

export function LogsView({ entries, filter, onFilter }: { entries: LogEntry[]; filter: LogFilter; onFilter: (f: LogFilter) => void }) {
  return (
    <div className="logs-panel">
      <div className="logs-filters">
        <label>
          Level{" "}
          <select value={filter.level ?? ""} onChange={(e) => onFilter({ ...filter, level: (e.target.value || undefined) as LogLevel | undefined })}>
            <option value="">All</option>
            <option value="error">Errors</option>
            <option value="warn">Warnings and errors</option>
            <option value="info">Everything</option>
          </select>
        </label>
        <label>
          From{" "}
          <select value={filter.source ?? ""} onChange={(e) => onFilter({ ...filter, source: (e.target.value || undefined) as LogSource | undefined })}>
            <option value="">All</option>
            <option value="app">App</option>
            <option value="daemon">Background service</option>
            <option value="run">Runs</option>
          </select>
        </label>
        <label>
          Run{" "}
          <input value={filter.runId ?? ""} placeholder="run id" size={9} onChange={(e) => onFilter({ ...filter, runId: e.target.value.trim() || undefined })} />
        </label>
      </div>
      {entries.length ? (
        <ol className="logs-list">
          {entries.map((e, i) => (
            <li key={i} className={`log-${e.level}`}>
              <span className="log-meta">
                {[
                  e.time ? new Date(e.time).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "",
                  e.source,
                  e.runId ?? "",
                  e.level,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              <pre>{e.text}</pre>
            </li>
          ))}
        </ol>
      ) : (
        <p>No log lines match.</p>
      )}
    </div>
  );
}

export function LogsPanel() {
  const [filter, setFilter] = useState<LogFilter>({ level: "warn" });
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const load = useCallback(async (f: LogFilter) => {
    setEntries((await window.cobble?.logs?.(f).catch(() => [])) ?? []);
  }, []);
  useEffect(() => {
    void load(filter);
  }, [filter, load]);
  return <LogsView entries={entries} filter={filter} onFilter={setFilter} />;
}
