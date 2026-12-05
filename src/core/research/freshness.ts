import type { DatabaseSync } from "node:sqlite";
import { freshVerification } from "./reader";
import type { SearchHit } from "../team/clean-data";
import { findingContent, findings, topics, setTopicStatus, type ResearchFinding } from "./topics";

export const FINDING_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

export function isCurrentFinding(finding: Pick<ResearchFinding, "createdAt" | "text" | "sources" | "confidence">, now = new Date()): boolean {
  return freshVerification(finding.createdAt, now) && findingContent(finding) !== null;
}

export function currentFindings(list: readonly ResearchFinding[], now = new Date()): ResearchFinding[] {
  return list.filter((f) => isCurrentFinding(f, now));
}

/** Keep history, but reopen questions whose evidence needs a new research round. */
export function queueFindingRechecks(db: DatabaseSync, teamId: string, now = new Date()): void {
  const history = findings(db, teamId, 1000000);
  const freshTopics = new Set(currentFindings(history, now).map((f) => f.topicId));
  const staleTopics = new Set(history.filter((f) => !isCurrentFinding(f, now)).map((f) => f.topicId));
  for (const topic of topics(db, teamId, true)) {
    if (topic.status === "done" && staleTopics.has(topic.id) && !freshTopics.has(topic.id)) setTopicStatus(db, topic.id, "open");
  }
}

/** Search retains history; research prompts must check the full report behind a hit. */
export function isCurrentResearchRecord(db: DatabaseSync, teamId: string, hit: SearchHit, now = new Date()): boolean {
  if (hit.kind !== "your chat" && hit.kind !== "team chat") return true;
  const row = (hit.kind === "your chat"
    ? db.prepare("SELECT data FROM team_project_chat WHERE team_id=? AND json_extract(data,'$.id')=?").get(teamId, hit.ref)
    : db.prepare("SELECT c.data FROM team_chat c JOIN team_runs r ON r.id=c.run_id WHERE r.team_id=? AND c.run_id=? AND json_extract(c.data,'$.id')=?").get(teamId, hit.runId, hit.ref)) as { data: string } | undefined;
  if (!row) return false;
  const message = JSON.parse(row.data) as { role?: string; kind?: string; text?: string; createdAt?: string };
  if (message.role !== "researcher" || message.kind !== "report") return true;
  return freshVerification(message.createdAt, now) && freshVerification(/^Evidence summarized at: (\S+)/.exec(message.text ?? "")?.[1], now);
}
