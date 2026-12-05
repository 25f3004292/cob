/**
 * Crash recovery: while Cobble runs it keeps a small "running" marker next to
 * its database with what is happening (the screen, the active runs). A clean
 * quit removes it; if Cobble crashes, the marker is still there at the next
 * start, so the crash is logged with what was happening, the screen is
 * reopened where it was, and runs are handed to the background service.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

export interface UiState {
  tab?: string;
  /** Open panels in the team panel, by name. */
  panels?: string[];
}

export interface RunningContext {
  pid: number;
  startedAt: string;
  updatedAt: string;
  ui?: UiState;
  runs?: { id: string; label: string; state: string }[];
  /** The last thing Cobble was doing, in a few words. */
  doing?: string;
}

export interface CrashInfo extends RunningContext {
  /** When the crash was noticed (the next start). */
  noticedAt: string;
}

export function markerFile(data: string): string {
  return `${data}.running.json`;
}

const TABS = new Set(["Agents", "Home", "Chats", "Teams", "Invites"]);
const PANELS = new Set(["git", "whats-new", "health", "logs", "stage", "files", "memory", "changes", "preview", "run", "data", "research"]);

/** Only known screens and panels are kept. */
export function cleanUiState(raw: unknown): UiState {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const tab = typeof r.tab === "string" && TABS.has(r.tab) ? r.tab : undefined;
  const panels = Array.isArray(r.panels) ? [...new Set(r.panels.filter((p): p is string => typeof p === "string" && PANELS.has(p)))] : undefined;
  return { ...(tab ? { tab } : {}), ...(panels?.length ? { panels } : {}) };
}

export function writeRunning(data: string, context: Omit<RunningContext, "updatedAt">, now = new Date()): void {
  try {
    writeFileSync(markerFile(data), JSON.stringify({ ...context, updatedAt: now.toISOString() }));
  } catch {
    // never stops the app
  }
}

export function readRunning(data: string): RunningContext | null {
  try {
    const parsed = JSON.parse(readFileSync(markerFile(data), "utf8")) as RunningContext;
    return typeof parsed.pid === "number" ? parsed : null;
  } catch {
    return null;
  }
}

/** A clean quit: nothing to recover next time. */
export function markCleanExit(data: string): void {
  rmSync(markerFile(data), { force: true });
}

/**
 * The crash from last time, if Cobble did not quit cleanly. A marker whose
 * process is still alive belongs to another Cobble that is running now.
 */
export function previousCrash(data: string, alive: (pid: number) => boolean, now = new Date()): CrashInfo | null {
  if (!existsSync(markerFile(data))) return null;
  const last = readRunning(data);
  if (!last) {
    markCleanExit(data);
    return null;
  }
  // This process's own marker, or another Cobble that is running now.
  if (last.pid === process.pid || alive(last.pid)) return null;
  return { ...last, noticedAt: now.toISOString() };
}

export function crashLogText(crash: CrashInfo): string {
  const runs = crash.runs?.length ? crash.runs.map((r) => `${r.label} (${r.id.slice(0, 8)}, ${r.state})`).join("; ") : "none";
  return [
    `Cobble closed unexpectedly (last seen ${crash.updatedAt}, started ${crash.startedAt}, process ${crash.pid}).`,
    `It was doing: ${crash.doing ?? "nothing in particular"}. Screen: ${crash.ui?.tab ?? "unknown"}${crash.ui?.panels?.length ? ` with ${crash.ui.panels.join(", ")} open` : ""}. Runs: ${runs}.`,
  ].join("\n");
}

export function crashChatText(crash: CrashInfo, handedToDaemon: number): string {
  const when = new Date(crash.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return `Cobble closed unexpectedly around ${when}. It reopened where you were${handedToDaemon ? `, and ${handedToDaemon === 1 ? "the run that was going carries" : `the ${handedToDaemon} runs that were going carry`} on` : ""}. Details are in Logs.`;
}
