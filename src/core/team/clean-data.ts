/**
 * Clean, structured, private team data in Cobble's SQLite database.
 *
 * - Readable views over the JSON records (v_runs, v_tasks, v_members,
 *   v_decisions, v_team_chat, v_your_chat, v_events), so people and the AI can
 *   query the data with plain SQL.
 * - One full-text search index (team_search) over chats, decisions, tasks and
 *   runs, kept current by triggers, for Cobble's answers.
 * - cleanText(): what is stored never holds keys, tokens or passwords, and
 *   logs never hold email addresses or the user's home folder.
 */
import { homedir } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { redactSecrets } from "./project-memory";

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
let homePattern: RegExp | null | undefined;
function home(): RegExp | null {
  if (homePattern !== undefined) return homePattern;
  const dir = homedir();
  homePattern =
    dir && dir.length > 3
      ? new RegExp(
          [dir, dir.replace(/\\/g, "/"), dir.replace(/\\/g, "\\\\")]
            .map(escapeRegExp)
            .join("|"),
          "gi",
        )
      : null;
  return homePattern;
}

/**
 * Text as it may be stored. Keys, tokens and passwords are always removed.
 * With `personal` (agents' and Cobble's messages, logs, decisions), email
 * addresses become [email] and the home folder becomes ~. A person's own
 * typed message keeps its emails, which may be part of an instruction.
 */
export function cleanText(text: string, opts: { personal?: boolean } = {}): string {
  let out = redactSecrets(text);
  if (opts.personal !== false) {
    out = out.replace(EMAIL, "[email]");
    const h = home();
    if (h) out = out.replace(h, "~");
  }
  return out;
}

const VIEWS: Record<string, string> = {
  v_runs: `SELECT r.id, r.team_id, r.state,
      json_extract(r.data,'$.goal') AS goal,
      json_extract(r.data,'$.plannerAgent') AS planner_agent,
      json_extract(r.data,'$.createdAt') AS created_at,
      r.updated_at,
      (SELECT COUNT(*) FROM team_tasks t WHERE t.run_id=r.id) AS tasks,
      (SELECT COUNT(*) FROM team_tasks t WHERE t.run_id=r.id AND t.state='done') AS tasks_done
    FROM team_runs r`,
  v_tasks: `SELECT t.run_id, t.id, t.state,
      json_extract(t.data,'$.role') AS role,
      json_extract(t.data,'$.agent') AS agent,
      json_extract(t.data,'$.member') AS member,
      json_extract(t.data,'$.title') AS title,
      json_extract(t.data,'$.report.summary') AS summary,
      json_extract(t.data,'$.createdAt') AS created_at,
      json_extract(t.data,'$.finishedAt') AS finished_at
    FROM team_tasks t`,
  v_members: `SELECT m.team_id, json_extract(tm.data,'$.name') AS team, m.name, m.role, m.agent, m.backup, m.full_access
    FROM team_members m LEFT JOIN teams tm ON tm.id=m.team_id`,
  v_decisions: `SELECT d.run_id, d.created_at,
      json_extract(d.data,'$.question') AS question,
      json_extract(d.data,'$.choice') AS choice,
      json_extract(d.data,'$.why') AS why
    FROM team_decisions d`,
  v_team_chat: `SELECT c.run_id, json_extract(c.data,'$.createdAt') AS created_at,
      json_extract(c.data,'$.author') AS author, json_extract(c.data,'$.agent') AS agent,
      json_extract(c.data,'$.role') AS role, json_extract(c.data,'$.member') AS member,
      json_extract(c.data,'$.kind') AS kind, json_extract(c.data,'$.text') AS text
    FROM team_chat c`,
  v_your_chat: `SELECT c.team_id, json_extract(c.data,'$.createdAt') AS created_at,
      json_extract(c.data,'$.author') AS author, json_extract(c.data,'$.agent') AS agent,
      json_extract(c.data,'$.kind') AS kind, json_extract(c.data,'$.text') AS text
    FROM team_project_chat c`,
  v_events: `SELECT e.run_id, json_extract(e.data,'$.createdAt') AS created_at,
      json_extract(e.data,'$.kind') AS kind, json_extract(e.data,'$.taskId') AS task_id,
      json_extract(e.data,'$.message') AS message
    FROM team_events e`,
};

const RUN_TEAM = "(SELECT team_id FROM team_runs WHERE id=new.run_id)";
const TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS team_search_chat_ai AFTER INSERT ON team_chat BEGIN
  INSERT INTO team_search(text,kind,team_id,run_id,ref,created_at)
  VALUES(json_extract(new.data,'$.text'),'team chat',${RUN_TEAM},new.run_id,json_extract(new.data,'$.id'),json_extract(new.data,'$.createdAt'));
END;
CREATE TRIGGER IF NOT EXISTS team_search_chat_ad AFTER DELETE ON team_chat BEGIN
  DELETE FROM team_search WHERE kind='team chat' AND ref=json_extract(old.data,'$.id');
END;
CREATE TRIGGER IF NOT EXISTS team_search_pchat_ai AFTER INSERT ON team_project_chat BEGIN
  INSERT INTO team_search(text,kind,team_id,run_id,ref,created_at)
  VALUES(json_extract(new.data,'$.text'),'your chat',new.team_id,'',json_extract(new.data,'$.id'),json_extract(new.data,'$.createdAt'));
END;
CREATE TRIGGER IF NOT EXISTS team_search_pchat_ad AFTER DELETE ON team_project_chat BEGIN
  DELETE FROM team_search WHERE kind='your chat' AND ref=json_extract(old.data,'$.id');
END;
CREATE TRIGGER IF NOT EXISTS team_search_dec_ai AFTER INSERT ON team_decisions BEGIN
  INSERT INTO team_search(text,kind,team_id,run_id,ref,created_at)
  VALUES(json_extract(new.data,'$.question')||' -> '||json_extract(new.data,'$.choice')||' ('||coalesce(json_extract(new.data,'$.why'),'')||')','decision',${RUN_TEAM},new.run_id,new.id,new.created_at);
END;
CREATE TRIGGER IF NOT EXISTS team_search_dec_ad AFTER DELETE ON team_decisions BEGIN
  DELETE FROM team_search WHERE kind='decision' AND ref=old.id;
END;
CREATE TRIGGER IF NOT EXISTS team_search_task_ai AFTER INSERT ON team_tasks BEGIN
  INSERT INTO team_search(text,kind,team_id,run_id,ref,created_at)
  VALUES(json_extract(new.data,'$.title')||'. '||coalesce(json_extract(new.data,'$.report.summary'),''),'task',${RUN_TEAM},new.run_id,new.id,json_extract(new.data,'$.createdAt'));
END;
CREATE TRIGGER IF NOT EXISTS team_search_task_au AFTER UPDATE ON team_tasks BEGIN
  DELETE FROM team_search WHERE kind='task' AND run_id=old.run_id AND ref=old.id;
  INSERT INTO team_search(text,kind,team_id,run_id,ref,created_at)
  VALUES(json_extract(new.data,'$.title')||'. '||coalesce(json_extract(new.data,'$.report.summary'),''),'task',${RUN_TEAM},new.run_id,new.id,json_extract(new.data,'$.createdAt'));
END;
CREATE TRIGGER IF NOT EXISTS team_search_task_ad AFTER DELETE ON team_tasks BEGIN
  DELETE FROM team_search WHERE kind='task' AND run_id=old.run_id AND ref=old.id;
END;
CREATE TRIGGER IF NOT EXISTS team_search_run_ai AFTER INSERT ON team_runs BEGIN
  INSERT INTO team_search(text,kind,team_id,run_id,ref,created_at)
  VALUES(json_extract(new.data,'$.goal'),'run',new.team_id,new.id,new.id,json_extract(new.data,'$.createdAt'));
END;
CREATE TRIGGER IF NOT EXISTS team_search_run_ad AFTER DELETE ON team_runs BEGIN
  DELETE FROM team_search WHERE run_id=old.id;
END;`;

/** Creates the views, the search index and its triggers; fills the index once. */
export function installCleanData(db: DatabaseSync): void {
  for (const [name, sql] of Object.entries(VIEWS)) {
    db.exec(`DROP VIEW IF EXISTS ${name}`);
    db.exec(`CREATE VIEW ${name} AS ${sql}`);
  }
  try {
    db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS team_search USING fts5(text, kind UNINDEXED, team_id UNINDEXED, run_id UNINDEXED, ref UNINDEXED, created_at UNINDEXED, tokenize='porter unicode61')",
    );
  } catch {
    return; // A SQLite without FTS5: everything else still works.
  }
  db.exec(TRIGGERS);
  const filled = (db.prepare("SELECT COUNT(*) AS n FROM team_search").get() as { n: number }).n;
  if (filled) return;
  db.exec(`
    INSERT INTO team_search(text,kind,team_id,run_id,ref,created_at)
      SELECT json_extract(data,'$.goal'),'run',team_id,id,id,json_extract(data,'$.createdAt') FROM team_runs;
    INSERT INTO team_search(text,kind,team_id,run_id,ref,created_at)
      SELECT json_extract(t.data,'$.title')||'. '||coalesce(json_extract(t.data,'$.report.summary'),''),'task',r.team_id,t.run_id,t.id,json_extract(t.data,'$.createdAt')
      FROM team_tasks t JOIN team_runs r ON r.id=t.run_id;
    INSERT INTO team_search(text,kind,team_id,run_id,ref,created_at)
      SELECT json_extract(d.data,'$.question')||' -> '||json_extract(d.data,'$.choice')||' ('||coalesce(json_extract(d.data,'$.why'),'')||')','decision',r.team_id,d.run_id,d.id,d.created_at
      FROM team_decisions d JOIN team_runs r ON r.id=d.run_id;
    INSERT INTO team_search(text,kind,team_id,run_id,ref,created_at)
      SELECT json_extract(c.data,'$.text'),'team chat',r.team_id,c.run_id,json_extract(c.data,'$.id'),json_extract(c.data,'$.createdAt')
      FROM team_chat c JOIN team_runs r ON r.id=c.run_id;
    INSERT INTO team_search(text,kind,team_id,run_id,ref,created_at)
      SELECT json_extract(data,'$.text'),'your chat',team_id,'',json_extract(data,'$.id'),json_extract(data,'$.createdAt') FROM team_project_chat;
  `);
}

/**
 * Meaning-based search next to the keyword index: vectors from a local
 * embedding model (when one is installed) for the search rows, merged with
 * keyword matches by reciprocal rank; newer rows win ties.
 */
export function installVectors(db: DatabaseSync): void {
  db.exec("CREATE TABLE IF NOT EXISTS team_vectors(row_id INTEGER PRIMARY KEY, team_id TEXT NOT NULL, vector TEXT NOT NULL)");
}
type Embed = (texts: string[]) => Promise<number[][] | null>;
/** Embeds search rows that have no vector yet (a batch at a time). */
export async function embedNewRows(db: DatabaseSync, teamId: string, embed: Embed, max = 64): Promise<number> {
  installVectors(db);
  const rows = db
    .prepare("SELECT rowid AS id, text FROM team_search WHERE team_id=? AND rowid NOT IN (SELECT row_id FROM team_vectors) ORDER BY rowid DESC LIMIT ?")
    .all(teamId, max) as { id: number; text: string | null }[];
  const usable = rows.filter((r) => r.text);
  if (!usable.length) return 0;
  const vectors = await embed(usable.map((r) => String(r.text).slice(0, 2_000)));
  if (!vectors || vectors.length !== usable.length) return 0;
  const insert = db.prepare("INSERT OR REPLACE INTO team_vectors(row_id, team_id, vector) VALUES(?,?,?)");
  usable.forEach((r, i) => insert.run(r.id, teamId, JSON.stringify(vectors[i]!.map((v) => Math.round(v * 10_000) / 10_000))));
  return usable.length;
}
function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}
/** Keyword and meaning matches together; keyword search alone without a model. */
export async function hybridSearch(
  db: DatabaseSync,
  teamId: string,
  question: string,
  embed?: Embed,
  limit = 6,
): Promise<SearchHit[]> {
  const keyword = searchTeam(db, teamId, question, 20);
  if (!embed) return keyword.slice(0, limit);
  installVectors(db);
  const [q] = (await embed([question]).catch(() => null)) ?? [];
  if (!q) return keyword.slice(0, limit);
  const rows = db
    .prepare("SELECT s.rowid AS id, s.kind, s.run_id, s.ref, s.text, s.created_at, v.vector FROM team_vectors v JOIN team_search s ON s.rowid = v.row_id WHERE v.team_id=?")
    .all(teamId) as { id: number; kind: string; run_id: string; ref: string | null; text: string | null; created_at: string | null; vector: string }[];
  const meaning = rows
    .map((r) => ({ r, score: cosine(q, JSON.parse(r.vector) as number[]) }))
    .filter((x) => x.score > 0.3)
    .sort((a, b) => b.score - a.score)
    .slice(0, 20)
    .map(({ r }) => ({ kind: r.kind, runId: r.run_id, ref: r.ref ?? "", text: redactSecrets(String(r.text ?? "")).slice(0, 400), createdAt: r.created_at ?? "" }));
  const score = new Map<string, { hit: SearchHit; score: number }>();
  const add = (list: SearchHit[]) =>
    list.forEach((hit, rank) => {
      const key = `${hit.kind}|${hit.ref}|${hit.text.slice(0, 80)}`;
      const entry = score.get(key) ?? { hit, score: 0 };
      entry.score += 1 / (60 + rank);
      score.set(key, entry);
    });
  add(keyword);
  add(meaning);
  return [...score.values()]
    .sort((a, b) => b.score - a.score || b.hit.createdAt.localeCompare(a.hit.createdAt))
    .slice(0, limit)
    .map((e) => e.hit);
}

export interface SearchHit {
  kind: string;
  runId: string;
  /** Where it came from: a message or task id, or "path:line" for a document. */
  ref: string;
  text: string;
  createdAt: string;
}

/** Best matches for a question in this team's chats, decisions, tasks and runs. */
export function searchTeam(
  db: DatabaseSync,
  teamId: string,
  question: string,
  limit = 6,
): SearchHit[] {
  const words = [
    ...new Set((question.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).slice(0, 12)),
  ];
  if (!words.length) return [];
  try {
    return (
      db
        .prepare(
          `SELECT kind, run_id, ref, text, created_at FROM team_search
           WHERE team_search MATCH ? AND team_id=? ORDER BY rank LIMIT ?`,
        )
        .all(words.map((w) => `"${w}"`).join(" OR "), teamId, limit) as {
        kind: string;
        run_id: string;
        ref: string | null;
        text: string | null;
        created_at: string | null;
      }[]
    )
      .filter((r) => r.text)
      .map((r) => ({
        kind: r.kind,
        runId: r.run_id,
        ref: r.ref ?? "",
        text: redactSecrets(String(r.text)).slice(0, 400),
        createdAt: r.created_at ?? "",
      }));
  } catch {
    return [];
  }
}
