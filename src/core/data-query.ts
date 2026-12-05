/**
 * Data questions in plain English: "how many tasks did Codex finish this
 * week?" becomes one read-only SQL query over Cobble's readable views, run
 * safely, and answered together with the query so it can be checked.
 *
 * Safety: one statement, SELECT (or WITH ... SELECT) only, only the readable
 * views, no writing or schema words, and at most 50 rows.
 */
import type { DatabaseSync } from "node:sqlite";
import { formatDataDictionary, getDataDictionary } from "./data-dictionary";

export const DATA_QUERY_VIEWS = [
  "v_runs",
  "v_tasks",
  "v_members",
  "v_decisions",
  "v_team_chat",
  "v_your_chat",
  "v_events",
  "v_plan_items",
  "v_requests",
  "v_dataset_rows",
] as const;
const FORBIDDEN =
  /\b(insert|update|delete|drop|alter|create|attach|detach|pragma|vacuum|replace|reindex|analyze|load_extension|readfile|writefile|begin|commit|rollback|savepoint|release)\b/i;

/** Whether a question is about the team's own records (counts, lists, totals). */
export function isDataQuestion(text: string): boolean {
  return /\b(how many|count of|number of|list (?:all|every|the)|which (?:runs?|tasks?|items?|agents?)|average|total|most|least|per (?:day|week|agent)|this week|today|yesterday|last (?:week|month|\d+ days))\b/i.test(text) &&
    /\b(runs?|tasks?|items?|codex|claude|gemini|agents?|decisions?|messages?|plan|requests?|fixes|bugs?|events?|checks?)\b/i.test(text);
}

/** The query made safe to run, or an explanation of why it is not. */
export function safeDataQuery(sql: string): { sql: string } | { error: string } {
  let q = sql.trim().replace(/;+\s*$/, "").trim();
  if (!q) return { error: "no query" };
  if (q.includes(";")) return { error: "only one statement is allowed" };
  if (/--|\/\*/.test(q)) return { error: "comments are not allowed" };
  if (!/^(select|with)\b/i.test(q)) return { error: "only SELECT queries are allowed" };
  if (FORBIDDEN.test(q)) return { error: "the query must only read" };
  const allowed = new Set<string>(DATA_QUERY_VIEWS);
  const ctes = new Set([...q.matchAll(/\b(?:with|,)\s*([A-Za-z_]\w*)\s+as\s*\(/gi)].map((m) => m[1]!.toLowerCase()));
  for (const m of q.matchAll(/\b(?:from|join)\s+([A-Za-z_][\w.]*)/gi)) {
    const name = m[1]!.toLowerCase();
    if (!allowed.has(name) && !ctes.has(name)) return { error: `only the readable views can be used (not ${m[1]})` };
  }
  q = `SELECT * FROM (${q}) LIMIT 50`;
  return { sql: q };
}

/** A short plain answer from the rows: one value, or a small table. */
export function rowsText(rows: readonly Record<string, unknown>[]): string {
  if (!rows.length) return "No matching records.";
  const columns = Object.keys(rows[0]!);
  if (rows.length === 1 && columns.length === 1) return String(rows[0]![columns[0]!]);
  const cell = (v: unknown) => String(v ?? "").replace(/\|/g, "/").replace(/\s+/g, " ").slice(0, 80);
  return [
    `| ${columns.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...rows.slice(0, 20).map((r) => `| ${columns.map((c) => cell(r[c])).join(" | ")} |`),
    ...(rows.length > 20 ? [`(${rows.length - 20} more rows)`] : []),
  ].join("\n");
}

export function dataQuestionPrompt(db: DatabaseSync, teamId: string, question: string, today = new Date().toISOString().slice(0, 10)): string {
  let dictionary = "";
  try {
    dictionary = formatDataDictionary(getDataDictionary(db));
  } catch {
    dictionary = DATA_QUERY_VIEWS.join(", ");
  }
  return [
    "Write ONE SQLite SELECT query that answers the question from these read-only views. Reply with only the query in a ```sql block, nothing else.",
    `Today is ${today}. Dates are ISO text (compare with date('now', '-7 days') etc.). Filter by team_id = '${teamId}' where the view has a team_id column; v_tasks and v_events join v_runs on run_id for the team.`,
    "Data brought in from data sources: v_dataset_rows(team_id, dataset, source_id, data, source_ref, fetched_at), where data is one JSON row: read fields with json_extract(data, '$.field').",
    "Extra views: v_plan_items(team_id, id, state, position, text, run_id, run_state, merged_commit, first_seen, updated_at); v_requests(team_id, id, kind, text, priority, dismissed, item_id, item_state, item_text, run_id, repeat_of, message_id, created_at, updated_at).",
    dictionary,
    `Question: ${question.slice(0, 500)}`,
  ].join("\n\n");
}

export interface DataAnswer {
  text: string;
  sql?: string;
  rows?: Record<string, unknown>[];
}

/** Answers a data question with one safe query written by the given model. */
export async function answerDataQuestion(
  db: DatabaseSync,
  teamId: string,
  question: string,
  model: (prompt: string) => Promise<string>,
): Promise<DataAnswer> {
  const reply = await model(dataQuestionPrompt(db, teamId, question));
  const sql = (/```sql\s*\n([\s\S]*?)```/i.exec(reply)?.[1] ?? reply).trim();
  const safe = safeDataQuery(sql);
  if ("error" in safe) return { text: `I could not answer that from the records safely (${safe.error}).`, sql };
  try {
    const rows = db.prepare(safe.sql).all() as Record<string, unknown>[];
    return { text: rowsText(rows), sql, rows };
  } catch (error) {
    return { text: `The query did not run (${error instanceof Error ? error.message : String(error)}).`, sql };
  }
}
