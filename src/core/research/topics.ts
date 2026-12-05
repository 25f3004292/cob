/**
 * Research topics: what the researcher should look into next, per project.
 * Topics come from you ("research: ..."), the session brief, new data,
 * repeated failures and earlier findings; a topic that repeats one already
 * queued (by meaning) is merged, not added twice.
 *
 * Findings: what a research round found, with its sources and confidence,
 * and the improvements it suggests (turned into plan items later).
 */
import { cleanText } from "../team/clean-data";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { redactSecrets } from "../team/project-memory";
import { findSameWork } from "../team/triage";

export type TopicOrigin = "user" | "brief" | "data" | "failure" | "research";
export type TopicStatus = "open" | "researching" | "done" | "dropped";
export interface ResearchTopic {
  id: string;
  question: string;
  why: string;
  priority: number;
  status: TopicStatus;
  origin: TopicOrigin;
  createdAt: string;
}
export interface ResearchFinding {
  id: string;
  topicId: string;
  text: string;
  sources: string[];
  confidence: number;
  proposals: string[];
  createdAt: string;
}

export function installResearch(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS team_research_topics(
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    question TEXT NOT NULL,
    why TEXT NOT NULL DEFAULT '',
    priority INTEGER NOT NULL DEFAULT 3,
    status TEXT NOT NULL DEFAULT 'open',
    origin TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS team_research_topics_team ON team_research_topics(team_id, status, priority);
  CREATE TABLE IF NOT EXISTS team_research_findings(
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    topic_id TEXT NOT NULL,
    text TEXT NOT NULL,
    sources TEXT NOT NULL,
    confidence REAL NOT NULL,
    proposals TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS team_research_findings_team ON team_research_findings(team_id, created_at);`);
}

/** Origins in the order they matter: what you ask first. */
const ORIGIN_PRIORITY: Record<TopicOrigin, number> = { user: 1, failure: 2, brief: 3, data: 3, research: 4 };

type TopicRow = { id: string; question: string; why: string; priority: number; status: TopicStatus; origin: TopicOrigin; created_at: string };
const toTopic = (r: TopicRow): ResearchTopic => ({ id: r.id, question: r.question, why: r.why, priority: r.priority, status: r.status, origin: r.origin, createdAt: r.created_at });

/** Open (and in-progress) topics, most important first, oldest first within a priority. */
export function topics(db: DatabaseSync, teamId: string, all = false): ResearchTopic[] {
  installResearch(db);
  return (
    db
      .prepare(
        `SELECT id, question, why, priority, status, origin, created_at FROM team_research_topics
         WHERE team_id=? ${all ? "" : "AND status IN ('open','researching')"} ORDER BY priority, created_at, rowid`,
      )
      .all(teamId) as TopicRow[]
  ).map(toTopic);
}

/** Adds a topic unless one with the same meaning is already open; returns it (new or existing). */
export function addTopic(
  db: DatabaseSync,
  teamId: string,
  input: { question: string; why?: string; origin: TopicOrigin; priority?: number },
): { topic: ResearchTopic; added: boolean } {
  installResearch(db);
  const question = redactSecrets(input.question.trim()).slice(0, 500);
  if (question.length < 8) throw new Error("Ask the research question in a sentence");
  const open = topics(db, teamId);
  const same = findSameWork(question, open.map((t) => ({ key: t.id, text: t.question, state: t.status })), 0.6, true);
  if (same) {
    const existing = open.find((t) => t.id === same.key)!;
    // Asked again by you: it becomes more important.
    const priority = Math.min(existing.priority, input.priority ?? ORIGIN_PRIORITY[input.origin]);
    if (priority !== existing.priority)
      db.prepare("UPDATE team_research_topics SET priority=?, updated_at=? WHERE id=?").run(priority, new Date().toISOString(), existing.id);
    return { topic: { ...existing, priority }, added: false };
  }
  const at = new Date().toISOString();
  const topic: ResearchTopic = {
    id: randomUUID(),
    question,
    why: (input.why ?? "").slice(0, 300),
    priority: input.priority ?? ORIGIN_PRIORITY[input.origin],
    status: "open",
    origin: input.origin,
    createdAt: at,
  };
  db.prepare("INSERT INTO team_research_topics(id,team_id,question,why,priority,status,origin,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").run(
    topic.id,
    teamId,
    topic.question,
    topic.why,
    topic.priority,
    topic.status,
    topic.origin,
    at,
    at,
  );
  return { topic, added: true };
}

export function setTopicStatus(db: DatabaseSync, id: string, status: TopicStatus): void {
  db.prepare("UPDATE team_research_topics SET status=?, updated_at=? WHERE id=?").run(status, new Date().toISOString(), id);
}

/** Shared runtime validation for stored and model-produced findings. */
export function findingContent(input: unknown): { text: string; sources: string[]; confidence: number; proposals: string[] } | null {
  if (!input || typeof input !== "object") return null;
  const f = input as Record<string, unknown>;
  const strings = (value: unknown, limit: number, length: number): string[] => Array.isArray(value)
    ? value.filter((s): s is string => typeof s === "string").map((s) => cleanText(s).trim().slice(0, length)).filter(Boolean).slice(0, limit) : [];
  const text = typeof f.text === "string" ? cleanText(f.text).trim().slice(0, 2_000) : "";
  const sources = strings(f.sources, 12, 300);
  if (!text || !sources.length || typeof f.confidence !== "number" || !Number.isFinite(f.confidence) || f.confidence < 0 || f.confidence > 1) return null;
  return { text, sources, confidence: f.confidence, proposals: strings(f.proposals, 3, 400) };
}

export function saveFinding(
  db: DatabaseSync,
  teamId: string,
  input: { topicId: string; text: string; sources: string[]; confidence: number; proposals?: string[] },
): ResearchFinding {
  installResearch(db);
  const content = findingContent(input);
  if (!content) throw new Error("A research finding needs text, sources and a confidence from 0 to 1.");
  const finding: ResearchFinding = {
    id: randomUUID(),
    topicId: input.topicId,
    ...content,
    createdAt: new Date().toISOString(),
  };
  db.prepare("INSERT INTO team_research_findings(id,team_id,topic_id,text,sources,confidence,proposals,created_at) VALUES(?,?,?,?,?,?,?,?)").run(
    finding.id,
    teamId,
    finding.topicId,
    finding.text,
    JSON.stringify(finding.sources),
    finding.confidence,
    JSON.stringify(finding.proposals),
    finding.createdAt,
  );
  return finding;
}

export function findings(db: DatabaseSync, teamId: string, limit = 50): ResearchFinding[] {
  installResearch(db);
  return (
    db
      .prepare("SELECT id, topic_id, text, sources, confidence, proposals, created_at FROM team_research_findings WHERE team_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(teamId, limit) as { id: string; topic_id: string; text: string; sources: string; confidence: number; proposals: string; created_at: string }[]
  ).map((r) => ({ id: r.id, topicId: r.topic_id, text: r.text, sources: JSON.parse(r.sources), confidence: r.confidence, proposals: JSON.parse(r.proposals), createdAt: r.created_at }));
}

export function topicsText(list: readonly ResearchTopic[]): string {
  if (!list.length) return "No research topics. Say “research: <question>” to add one.";
  const origin: Record<TopicOrigin, string> = { user: "you", brief: "the brief", data: "new data", failure: "a repeated failure", research: "an earlier finding" };
  return list
    .map((t, i) => `${i + 1}. ${t.question}${t.status === "researching" ? " (being researched now)" : ""} — from ${origin[t.origin]}`)
    .join("\n");
}
