/**
 * Readable logs: the app's log, the background service's (daemon) log and
 * each run's events in one list, filtered by level, source and run, with
 * secrets removed before anything reaches the screen.
 */
import { appendFileSync, existsSync, openSync, readSync, closeSync, renameSync, statSync } from "node:fs";
import { redactSecrets } from "./team/project-memory";
import type { TeamEvent } from "./team/types";

export type LogLevel = "error" | "warn" | "info";
export type LogSource = "app" | "daemon" | "run";

export interface LogEntry {
  source: LogSource;
  level: LogLevel;
  time?: string;
  runId?: string;
  text: string;
}

export interface LogFilter {
  level?: LogLevel;
  source?: LogSource;
  runId?: string;
  search?: string;
  limit?: number;
}

const RANK: Record<LogLevel, number> = { error: 0, warn: 1, info: 2 };
const SECRET =
  /(sk-(?:ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[abp]-[\w-]{10,}|Bearer\s+[A-Za-z0-9._-]{16,})/g;

export function cleanLogText(text: string): string {
  return redactSecrets(text).replace(SECRET, "[removed]").replace(/[\u0000-\u0008\u000b-\u001f\u007f]|\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

export function levelOf(text: string): LogLevel {
  if (/\b(error|failed|fatal|exception|crash(?:ed)?|✖)\b|^\s*✖/i.test(text)) return "error";
  if (/\b(warn(?:ing)?|retry(?:ing)?|timed out|slow|paused)\b/i.test(text)) return "warn";
  return "info";
}

/** Lines of a log file as entries; a time at the start of a line is kept. */
export function parseLogText(text: string, source: LogSource): LogEntry[] {
  const out: LogEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    // Stack frames and indented continuation lines belong to the line above.
    if (/^\s{2,}\S/.test(line) && out.length) {
      out[out.length - 1]!.text += `\n${cleanLogText(line.trim())}`;
      continue;
    }
    const time = line.match(/^\[?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)\]?\s*/);
    const body = time ? line.slice(time[0].length) : line;
    const level = (body.match(/^\[?(error|warn|info)\]?\s/i)?.[1]?.toLowerCase() as LogLevel | undefined) ?? levelOf(body);
    const runId = body.match(/\brun[ :=]+([0-9a-f]{8})\b/i)?.[1];
    out.push({ source, level, ...(time ? { time: time[1] } : {}), ...(runId ? { runId } : {}), text: cleanLogText(body.replace(/^\[?(?:error|warn|info)\]?\s/i, "")) });
  }
  return out;
}

export function runLogEntries(events: readonly TeamEvent[]): LogEntry[] {
  return events.map((e) => ({
    source: "run" as const,
    level: /fail|error/i.test(e.kind) ? "error" : levelOf(e.message),
    time: e.createdAt,
    runId: e.runId.slice(0, 8),
    text: cleanLogText(`${e.taskId ? `${e.taskId}: ` : ""}${e.message}`),
  }));
}

/** The end of a log file (the newest part), without reading all of it. */
export function readLogTail(file: string, maxBytes = 256 * 1024): string {
  if (!existsSync(file)) return "";
  const size = statSync(file).size;
  const start = Math.max(0, size - maxBytes);
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(fd);
  }
}

export function filterLogs(entries: readonly LogEntry[], filter: LogFilter = {}): LogEntry[] {
  const search = filter.search?.toLowerCase();
  const kept = entries.filter(
    (e) =>
      (!filter.level || RANK[e.level] <= RANK[filter.level]) &&
      (!filter.source || e.source === filter.source) &&
      (!filter.runId || e.runId === filter.runId.slice(0, 8)) &&
      (!search || e.text.toLowerCase().includes(search)),
  );
  // Newest first where times are known; file order otherwise.
  const indexed = kept.map((e, i) => ({ e, i }));
  indexed.sort((a, b) => (a.e.time && b.e.time ? b.e.time.localeCompare(a.e.time) : b.i - a.i));
  return indexed.slice(0, filter.limit ?? 300).map((x) => x.e);
}

/** Appends a line to the app's log, keeping it under 2 MB (one older file is kept). */
export function appendAppLog(file: string, level: LogLevel, text: string, now = new Date(), maxBytes = 2 * 1024 * 1024): void {
  try {
    if (existsSync(file) && statSync(file).size > maxBytes) renameSync(file, `${file}.1`);
    appendFileSync(file, `${now.toISOString()} [${level}] ${cleanLogText(text).replace(/\r?\n/g, "\n    ")}\n`);
  } catch {
    // logging never breaks the app
  }
}

export function appLogFile(data: string): string {
  return `${data}.app.log`;
}
