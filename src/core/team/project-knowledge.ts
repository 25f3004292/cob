/**
 * What the team knows about the project between runs, so no run starts from
 * scratch:
 * - Project notes: the repository's own guide for agents (AGENTS.md,
 *   CLAUDE.md, CONTRIBUTING.md), read as written.
 * - Lessons: things agents found out the hard way (a flaky test, a file
 *   that must keep CRLF, a command that needs a flag), learned from their
 *   reports and kept with how often they came up. Repeats are merged.
 * - Similar earlier work: earlier runs whose goal is close to the new one,
 *   with how they ended and which files they changed.
 */
import { inspectProject, projectMapText } from "../project-setup";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { redactSecrets } from "./project-memory";
import { findSameWork, keyWords, workTitle } from "./triage";
import type { TeamRun, TeamTask } from "./types";

export const KNOWLEDGE_LIMITS = { notesChars: 3_000, lessons: 12, lessonChars: 300, similar: 4 };

export function installProjectKnowledge(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS team_lessons(
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    text TEXT NOT NULL,
    source TEXT NOT NULL,
    hits INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    last_seen TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS team_lessons_team ON team_lessons(team_id, hits);`);
}

const NOTE_FILES = ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md", "CONTRIBUTING.md"];
/** The project notes files the team reads, in order. */
export function projectNotesFiles(workspace: string | undefined): string[] {
  return workspace ? NOTE_FILES.filter((name) => existsSync(join(workspace, name))) : [];
}
/** The repository's own guide for agents, if it has one. */
export function projectNotesText(workspace: string | undefined): string {
  if (!workspace) return "";
  const parts: string[] = [];
  let map = "";
  try { map = projectMapText(inspectProject(workspace), 1500); } catch { /* Unreadable project. */ }
  let left = KNOWLEDGE_LIMITS.notesChars - map.length - (map ? 2 : 0);
  for (const name of NOTE_FILES) {
    const file = join(workspace, name);
    if (!existsSync(file) || left <= 0) continue;
    try {
      const text = redactSecrets(readFileSync(file, "utf8")).trim();
      if (!text) continue;
      const header = `From ${name}:\n`;
      const budget = left - header.length - (parts.length ? 2 : 0);
      if (budget <= 0) continue;
      const clip = text.slice(0, budget);
      parts.push(`${header}${clip}`);
      left -= header.length + clip.length + (parts.length > 1 ? 2 : 0);
    } catch {
      /* Unreadable notes are skipped. */
    }
  }
  if (map) parts.push(map);
  return parts.join("\n\n");
}

const LESSON =
  /\b(flaky|times? out|timed out|timeout|EBUSY|EPERM|locked|file lock|CRLF|line endings?|encoding|UTF-?8|sandbox|permission|must|never|always|don'?t|do not|requires?|needs? to|workaround|instead of|only works|careful|beware|note that|watch out)\b/i;
/** Sentences in a worker's notes worth remembering for later runs. */
export function lessonCandidates(notes: string): string[] {
  return notes
    .replace(/\r/g, "")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/^[-*\d.)\s]+/, "").trim())
    .filter((s) => s.length >= 25 && s.length <= KNOWLEDGE_LIMITS.lessonChars && LESSON.test(s))
    .slice(0, 5);
}

/** Saves lessons; one that repeats an earlier lesson raises its count instead. */
export function learnLessons(
  db: DatabaseSync,
  teamId: string,
  lessons: readonly string[],
  source: string,
  now = new Date().toISOString(),
): number {
  if (!lessons.length) return 0;
  const known = (
    db.prepare("SELECT id, text FROM team_lessons WHERE team_id=?").all(teamId) as { id: string; text: string }[]
  ).map((r) => ({ key: r.id, text: r.text, state: "" }));
  let added = 0;
  for (const raw of lessons) {
    const text = redactSecrets(raw).slice(0, KNOWLEDGE_LIMITS.lessonChars);
    if (keyWords(text).size < 3) continue;
    const same = findSameWork(text, known, 0.7, true);
    if (same) {
      db.prepare("UPDATE team_lessons SET hits=hits+1, last_seen=? WHERE id=?").run(now, same.key);
      continue;
    }
    const id = randomUUID();
    db.prepare("INSERT INTO team_lessons(id,team_id,text,source,hits,created_at,last_seen) VALUES(?,?,?,?,1,?,?)").run(
      id,
      teamId,
      text,
      source.slice(0, 200),
      now,
      now,
    );
    known.push({ key: id, text, state: "" });
    added++;
  }
  return added;
}

export interface Lesson {
  id: string;
  text: string;
  source: string;
  hits: number;
  createdAt: string;
  lastSeen: string;
}
/** Every lesson of a project, most often seen first. */
export function listLessons(db: DatabaseSync, teamId: string): Lesson[] {
  return (
    db
      .prepare("SELECT id, text, source, hits, created_at, last_seen FROM team_lessons WHERE team_id=? ORDER BY hits DESC, last_seen DESC")
      .all(teamId) as { id: string; text: string; source: string; hits: number; created_at: string; last_seen: string }[]
  ).map((r) => ({ id: r.id, text: r.text, source: r.source, hits: r.hits, createdAt: r.created_at, lastSeen: r.last_seen }));
}
export function forgetLesson(db: DatabaseSync, teamId: string, id: string): boolean {
  return Number(db.prepare("DELETE FROM team_lessons WHERE team_id=? AND id=?").run(teamId, id).changes) > 0;
}
/** A lesson that came up once and not again for this long stops being given to agents. */
export const LESSON_STALE_DAYS = 30;

/** The lessons to give agents: most often seen first, then newest; stale one-offs left out. */
export function lessonsText(db: DatabaseSync, teamId: string, max = KNOWLEDGE_LIMITS.lessons, now = Date.now()): string {
  const staleBefore = new Date(now - LESSON_STALE_DAYS * 86_400_000).toISOString();
  const rows = db
    .prepare("SELECT text, hits FROM team_lessons WHERE team_id=? AND (hits >= 2 OR last_seen >= ? OR source = 'you') ORDER BY hits DESC, last_seen DESC LIMIT ?")
    .all(teamId, staleBefore, max) as { text: string; hits: number }[];
  return rows.map((r) => `- ${r.text}${r.hits > 1 ? ` (seen ${r.hits} times)` : ""}`).join("\n");
}

/** Earlier runs close to a new goal: how they ended and what they changed. */
export function similarWorkText(
  goal: string,
  runs: readonly TeamRun[],
  tasksOf: (runId: string) => readonly TeamTask[],
  excludeRunId?: string,
): string {
  const name = (r: TeamRun) => r.goal.replace(/^Backlog item:\s*/i, "").split(/\r?\n/)[0]!;
  const candidates = runs
    .filter((r) => r.id !== excludeRunId && ["done", "failed", "stopped"].includes(r.state))
    .map((r) => ({ key: r.id, text: workTitle(name(r)), state: r.state }));
  const picked: string[] = [];
  const left = [...candidates];
  const target = name({ goal } as TeamRun);
  while (picked.length < KNOWLEDGE_LIMITS.similar) {
    const match = findSameWork(target, left, 0.35);
    if (!match) break;
    left.splice(left.findIndex((c) => c.key === match.key), 1);
    const tasks = tasksOf(match.key);
    const files = [...new Set(tasks.flatMap((t) => t.report?.files ?? t.drift?.paths ?? []))].slice(0, 8);
    const failed = tasks.filter((t) => t.state === "failed" || t.check?.passed === false).length;
    picked.push(
      `- “${match.text.slice(0, 120)}” — ${match.state}${failed ? `, ${failed} task(s) failed a check on the way` : ""}${files.length ? `; changed ${files.join(", ")}` : ""}`,
    );
  }
  return picked.join("\n");
}

/** The knowledge sections for a planner's first turn or a worker's prompt. */
export function knowledgeSections(input: {
  notes: string;
  lessons: string;
  similar?: string;
  /** The user's standing rules. */
  rules?: string;
  /** The project's datasets (for research tasks). */
  data?: string;
}): string {
  return [
    input.data ? `## The project's data (from its data sources; cite as dataset:<name>)\n${input.data}` : "",
    input.rules ? `## The user's standing rules (always follow them)\n${input.rules}` : "",
    input.notes ? `## Project notes (the repository's own guide; follow it)\n${input.notes}` : "",
    input.lessons ? `## Lessons learned in this project (from earlier runs; avoid repeating these mistakes)\n${input.lessons}` : "",
    input.similar ? `## Similar earlier work (reuse what exists; do not redo or undo it by accident)\n${input.similar}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
