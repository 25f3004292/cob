/**
 * Notifications: everything that needs the user or has finished (sign-ins,
 * questions, fixes in, stage failures, upgrades, finished or failed work),
 * taken from what Cobble says in Your chat, grouped by kind and marked read.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type NotificationKind = "sign-in" | "question" | "fix-in" | "stage" | "upgrade" | "failed" | "finished";

export const NOTIFICATION_KINDS: readonly NotificationKind[] = ["sign-in", "question", "stage", "failed", "fix-in", "upgrade", "finished"];
export const NOTIFICATION_LABELS: Record<NotificationKind, string> = {
  "sign-in": "Sign-ins",
  question: "Questions for you",
  stage: "Local stage",
  failed: "Problems",
  "fix-in": "Fixes in",
  upgrade: "Upgrades",
  finished: "Finished",
};
/** Kinds that need the user (shown first, sent to the phone as "needs you"). */
export const NEEDS_YOU: ReadonlySet<NotificationKind> = new Set(["sign-in", "question", "stage", "failed"]);

export interface AppNotification {
  id: string;
  teamId: string;
  kind: NotificationKind;
  text: string;
  createdAt: string;
  readAt?: string;
  /** The chat message it came from. */
  ref?: string;
}

export interface NotificationGroup {
  kind: NotificationKind;
  label: string;
  unread: number;
  items: AppNotification[];
}

/** What kind of notification a line from Cobble is, if any. */
export function notificationKind(text: string): NotificationKind | null {
  const t = text.trim();
  if (/needs? you to sign in|signed out|not (?:signed|logged) in|sign in again/i.test(t)) return "sign-in";
  if (/^Local stage failed|stage (?:failed|did not pass)/i.test(t)) return "stage";
  if (/^What's new in this version|Proposed by research|suggested improvement|upgrade (?:kept|undone|merged|reverted)/i.test(t)) return "upgrade";
  if (/\bfix(?:es)? (?:is|are) in\b|is fixed and in the app|now in the app/i.test(t)) return "fix-in";
  if (/\?\s*(?:Or tell me|$)|Shall I|Do you want|needs your (?:answer|approval|decision)|waiting for you/i.test(t)) return "question";
  if (/\b(?:failed|could not|clashed|stuck|refused)\b/i.test(t) && !/Research round failed/i.test(t)) return "failed";
  if (/\b(?:is done|finished|Promoted|merged|ready with the team's finished work|Restart to update)\b/i.test(t)) return "finished";
  return null;
}

function install(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS team_notifications(
    id TEXT PRIMARY KEY, team_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
    created_at TEXT NOT NULL, read_at TEXT, ref TEXT);
  CREATE INDEX IF NOT EXISTS team_notifications_team ON team_notifications(team_id, created_at);`);
}

/**
 * Adds a notification unless the same text arrived in the last 10 minutes.
 * Keeps the newest 300 per project.
 */
export function addNotification(
  db: DatabaseSync,
  n: { teamId: string; kind: NotificationKind; text: string; ref?: string; createdAt?: string },
): AppNotification | null {
  install(db);
  const createdAt = n.createdAt ?? new Date().toISOString();
  const text = n.text.trim().slice(0, 600);
  const since = new Date(Date.parse(createdAt) - 10 * 60_000).toISOString();
  if (db.prepare("SELECT 1 FROM team_notifications WHERE team_id=? AND text=? AND created_at>=?").get(n.teamId, text, since)) return null;
  const row: AppNotification = { id: randomUUID(), teamId: n.teamId, kind: n.kind, text, createdAt, ...(n.ref ? { ref: n.ref } : {}) };
  db.prepare("INSERT INTO team_notifications(id,team_id,kind,text,created_at,ref) VALUES (?,?,?,?,?,?)").run(row.id, row.teamId, row.kind, row.text, row.createdAt, row.ref ?? null);
  db.prepare(
    "DELETE FROM team_notifications WHERE team_id=? AND id NOT IN (SELECT id FROM team_notifications WHERE team_id=? ORDER BY created_at DESC LIMIT 300)",
  ).run(n.teamId, n.teamId);
  return row;
}

export function listNotifications(db: DatabaseSync, teamId: string, limit = 100): AppNotification[] {
  install(db);
  return (db
    .prepare("SELECT * FROM team_notifications WHERE team_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .all(teamId, limit) as { id: string; team_id: string; kind: NotificationKind; text: string; created_at: string; read_at: string | null; ref: string | null }[]).map((r) => ({
    id: r.id,
    teamId: r.team_id,
    kind: r.kind,
    text: r.text,
    createdAt: r.created_at,
    ...(r.read_at ? { readAt: r.read_at } : {}),
    ...(r.ref ? { ref: r.ref } : {}),
  }));
}

/** Grouped by kind: the ones that need the user first, then the rest; empty groups left out. */
export function groupNotifications(list: readonly AppNotification[]): NotificationGroup[] {
  return NOTIFICATION_KINDS.map((kind) => {
    const items = list.filter((n) => n.kind === kind);
    return { kind, label: NOTIFICATION_LABELS[kind], unread: items.filter((n) => !n.readAt).length, items };
  }).filter((g) => g.items.length);
}

export function unreadCount(db: DatabaseSync, teamId: string): number {
  install(db);
  return Number((db.prepare("SELECT COUNT(*) AS n FROM team_notifications WHERE team_id=? AND read_at IS NULL").get(teamId) as { n: number }).n);
}

/** Marks notifications read: some by id, one kind, or all. Returns how many changed. */
export function markRead(db: DatabaseSync, teamId: string, which: { ids?: string[]; kind?: NotificationKind } = {}, at = new Date()): number {
  install(db);
  const now = at.toISOString();
  if (which.ids?.length) {
    const update = db.prepare("UPDATE team_notifications SET read_at=? WHERE team_id=? AND id=? AND read_at IS NULL");
    return which.ids.reduce((sum, id) => sum + Number(update.run(now, teamId, id).changes), 0);
  }
  if (which.kind) return Number(db.prepare("UPDATE team_notifications SET read_at=? WHERE team_id=? AND kind=? AND read_at IS NULL").run(now, teamId, which.kind).changes);
  return Number(db.prepare("UPDATE team_notifications SET read_at=? WHERE team_id=? AND read_at IS NULL").run(now, teamId).changes);
}
