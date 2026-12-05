/**
 * Your standing rules: preferences that hold for every run and answer
 * ("always run the tests before saying done", "bugs before features",
 * "never touch the payments code"). Learned when you state one in Your chat,
 * or added with "rules: ...". Given to every planner, worker and answer.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { redactSecrets } from "./project-memory";
import { findSameWork } from "./triage";

export interface UserRule {
  id: string;
  text: string;
  createdAt: string;
}

export function installUserRules(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS team_user_rules(
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    text TEXT NOT NULL,
    source_message_id TEXT,
    created_at TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS team_user_rules_team ON team_user_rules(team_id, active);`);
}

const LASTING =
  /^(?:please\s+)?(?:from now on|always|never|whenever|every time|each time|don'?t ever|do not ever|going forward|in future|in the future)\b|\b(?:bugs? (?:always )?(?:come )?before features?|fixes? (?:always )?(?:come )?first)\b/i;

/** Whether a chat message states a lasting preference worth keeping. */
export function statesRule(text: string): boolean {
  const clean = text.trim();
  if (clean.length < 12 || clean.length > 300 || clean.endsWith("?")) return false;
  return LASTING.test(clean);
}

export function activeRules(db: DatabaseSync, teamId: string): UserRule[] {
  return (
    db
      .prepare("SELECT id, text, created_at FROM team_user_rules WHERE team_id=? AND active=1 ORDER BY created_at")
      .all(teamId) as { id: string; text: string; created_at: string }[]
  ).map((r) => ({ id: r.id, text: r.text, createdAt: r.created_at }));
}

/** Saves a rule; a rule that repeats an existing one is not saved twice. Returns the rule or null. */
export function addRule(db: DatabaseSync, teamId: string, text: string, sourceMessageId?: string): UserRule | null {
  const clean = redactSecrets(text.trim()).slice(0, 300);
  if (clean.length < 8) return null;
  const known = activeRules(db, teamId).map((r) => ({ key: r.id, text: r.text, state: "" }));
  if (findSameWork(clean, known, 0.75, true)) return null;
  const rule = { id: randomUUID(), text: clean, createdAt: new Date().toISOString() };
  db.prepare("INSERT INTO team_user_rules(id,team_id,text,source_message_id,created_at,active) VALUES(?,?,?,?,?,1)").run(
    rule.id,
    teamId,
    rule.text,
    sourceMessageId ?? null,
    rule.createdAt,
  );
  return rule;
}

export function forgetRule(db: DatabaseSync, teamId: string, id: string): boolean {
  return Number(db.prepare("UPDATE team_user_rules SET active=0 WHERE team_id=? AND id=?").run(teamId, id).changes) > 0;
}

/** The rules as numbered lines for prompts; "" when there are none. */
export function userRulesText(db: DatabaseSync, teamId: string): string {
  return activeRules(db, teamId)
    .map((r, i) => `${i + 1}. ${r.text}`)
    .join("\n");
}
