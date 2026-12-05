/**
 * The work record: what you asked for, the plan item it became, the run and
 * tasks that build it, the commit that merged it and whether your app has it.
 *
 * Tables (plain columns, readable with SQL):
 * - team_plan_items: every build-plan line with a stable id, its state and
 *   place, the run building it and the commit that merged it.
 * - team_requests: each bug, feature or change you asked for in Your chat,
 *   linked to its plan item (or to an earlier request it repeats).
 * - team_request_events: how each request moved, oldest first.
 * Views v_plan_items and v_requests join them for people and the AI.
 *
 * The build plan file (docs/BACKLOG.md) stays what the agents work from;
 * syncPlanItems() mirrors it here so every item has an id and links.
 */
import type { ProjectMap } from "../../shared/types";
import { cleanText } from "./clean-data";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TeamRun, TeamTask } from "./types";

export type RequestKind = "bug" | "feature" | "change" | "question";
export type PlanItemState = "open" | "done" | "flagged" | "doing" | "review" | "removed";
export type RequestStatus =
  | "proposed"
  | "queued"
  | "building"
  | "waiting"
  | "checking"
  | "merged"
  | "in_app"
  | "attention"
  | "dismissed"
  | "answered"
  | "confirmed";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS team_project_maps(
  team_id TEXT PRIMARY KEY, workspace TEXT NOT NULL, map TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS team_plan_items(
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  text TEXT NOT NULL,
  state TEXT NOT NULL,
  position INTEGER NOT NULL,
  run_id TEXT,
  merged_commit TEXT,
  first_seen TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS team_plan_items_team ON team_plan_items(team_id, state, position);
CREATE TABLE IF NOT EXISTS team_requests(
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  card_message_id TEXT,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  item_id TEXT,
  repeat_of TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  dismissed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS team_requests_team ON team_requests(team_id, created_at);
CREATE TABLE IF NOT EXISTS team_request_events(
  request_id TEXT NOT NULL,
  at TEXT NOT NULL,
  status TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS team_request_events_request ON team_request_events(request_id, at);
`;
const VIEWS: Record<string, string> = {
  v_plan_items: `SELECT p.team_id, p.id, p.state, p.position, p.text, p.run_id,
      (SELECT r.state FROM team_runs r WHERE r.id=p.run_id) AS run_state,
      p.merged_commit, p.first_seen, p.updated_at
    FROM team_plan_items p`,
  v_requests: `SELECT q.team_id, q.id, q.kind, q.text, q.priority, q.dismissed,
      q.item_id, p.state AS item_state, p.text AS item_text, p.run_id,
      q.repeat_of, q.message_id, q.created_at, q.updated_at
    FROM team_requests q LEFT JOIN team_plan_items p ON p.id=q.item_id`,
};

/** Creates the work record's tables and views (safe to call every start). */
export function installWorkLedger(db: DatabaseSync): void {
  db.exec(SCHEMA);
  for (const [name, sql] of Object.entries(VIEWS)) {
    db.exec(`DROP VIEW IF EXISTS ${name}`);
    db.exec(`CREATE VIEW ${name} AS ${sql}`);
  }
}

const MARKERS: Record<string, PlanItemState> = {
  " ": "open",
  x: "done",
  X: "done",
  "!": "flagged",
  m: "doing",
  r: "review",
};

/** A plan item's text without its marker, cut as the backlog reader cuts it. */
export function planItemText(text: string): string {
  return text
    .replace(/^\s*[-*] \[[^\]]\]\s*/, "")
    .trim()
    .slice(0, 1_000);
}
/** Stable id of a plan item: the same text always has the same id. */
export function planItemId(teamId: string, text: string): string {
  const key = planItemText(text).toLowerCase().replace(/\s+/g, " ").slice(0, 300);
  return createHash("sha1").update(`${teamId}\n${key}`).digest("hex").slice(0, 16);
}

export interface PlanItemRow {
  id: string;
  text: string;
  state: PlanItemState;
  position: number;
  runId: string | null;
  mergedCommit: string | null;
}

/** The run building an item: newest run whose goal is this backlog item. */
function runForItem(text: string, runs: readonly TeamRun[]): TeamRun | undefined {
  const head = text.slice(0, 200);
  return runs
    .filter((r) => r.goal.startsWith("Backlog item: "))
    .filter((r) => {
      const goal = r.goal.slice("Backlog item: ".length).split(/\r?\n\r?\n/)[0]!.trim();
      return goal === text || goal.startsWith(head) || text.startsWith(goal.slice(0, 200));
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

/**
 * Mirrors the build plan into team_plan_items: new lines get an id, states
 * and places follow the file, each item is linked to its newest run and to
 * the commit that merged it (`mergedCommits` maps run id prefixes to commits).
 * Lines no longer in the file are kept as "removed".
 */
export function syncPlanItems(
  db: DatabaseSync,
  teamId: string,
  backlogText: string,
  runs: readonly TeamRun[],
  mergedCommits: ReadonlyMap<string, string> = new Map(),
  now = new Date().toISOString(),
): PlanItemRow[] {
  const rows: PlanItemRow[] = [];
  let position = 0;
  for (const line of backlogText.split(/\r?\n/)) {
    const match = /^\s*[-*] \[([ xX!mr])\] (.+)$/.exec(line);
    if (!match) continue;
    const text = planItemText(line);
    if (!text) continue;
    const run = runForItem(text, runs);
    rows.push({
      id: planItemId(teamId, text),
      text,
      state: MARKERS[match[1]!] ?? "open",
      position: position++,
      runId: run?.id ?? null,
      mergedCommit: run ? (mergedCommits.get(run.id.slice(0, 8)) ?? null) : null,
    });
  }
  const seen = new Set(rows.map((r) => r.id));
  db.exec("BEGIN");
  try {
    const upsert = db.prepare(
      `INSERT INTO team_plan_items(id,team_id,text,state,position,run_id,merged_commit,first_seen,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET text=excluded.text, state=excluded.state, position=excluded.position,
         run_id=coalesce(excluded.run_id, team_plan_items.run_id),
         merged_commit=coalesce(excluded.merged_commit, team_plan_items.merged_commit),
         updated_at=CASE WHEN team_plan_items.state=excluded.state AND team_plan_items.position=excluded.position
           AND coalesce(team_plan_items.run_id,'')=coalesce(excluded.run_id, team_plan_items.run_id,'')
           THEN team_plan_items.updated_at ELSE excluded.updated_at END`,
    );
    for (const r of rows)
      upsert.run(r.id, teamId, r.text, r.state, r.position, r.runId, r.mergedCommit, now, now);
    const gone = db
      .prepare("SELECT id FROM team_plan_items WHERE team_id=? AND state<>'removed'")
      .all(teamId) as { id: string }[];
    const remove = db.prepare("UPDATE team_plan_items SET state='removed', updated_at=? WHERE id=?");
    for (const { id } of gone) if (!seen.has(id)) remove.run(now, id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return rows;
}

export function planItems(db: DatabaseSync, teamId: string, includeRemoved = false): PlanItemRow[] {
  return (
    db
      .prepare(
        `SELECT id, text, state, position, run_id, merged_commit FROM team_plan_items
         WHERE team_id=? ${includeRemoved ? "" : "AND state<>'removed'"} ORDER BY position`,
      )
      .all(teamId) as {
      id: string;
      text: string;
      state: PlanItemState;
      position: number;
      run_id: string | null;
      merged_commit: string | null;
    }[]
  ).map((r) => ({
    id: r.id,
    text: r.text,
    state: r.state,
    position: r.position,
    runId: r.run_id,
    mergedCommit: r.merged_commit,
  }));
}

export interface RequestRow {
  id: string;
  messageId: string;
  cardMessageId: string | null;
  kind: RequestKind;
  text: string;
  itemId: string | null;
  repeatOf: string | null;
  priority: boolean;
  dismissed: boolean;
  createdAt: string;
}

/** Records a step in a request's story ("told", "confirmed", "still broken"). */
export function requestEvent(db: DatabaseSync, requestId: string, status: string, note = ""): void {
  event(db, requestId, status, note);
}
/** The statuses recorded for a request, oldest first. */
export function requestEvents(db: DatabaseSync, requestId: string): string[] {
  return (db.prepare("SELECT status FROM team_request_events WHERE request_id=? ORDER BY at").all(requestId) as { status: string }[]).map((r) => r.status);
}
function event(db: DatabaseSync, requestId: string, status: string, note = "", at = new Date().toISOString()) {
  db.prepare("INSERT INTO team_request_events(request_id,at,status,note) VALUES(?,?,?,?)").run(
    requestId,
    at,
    status,
    note.slice(0, 500),
  );
}

/** Records something you asked for in Your chat. */
export function createRequest(
  db: DatabaseSync,
  input: { teamId: string; messageId: string; kind: RequestKind; text: string; now?: string },
): string {
  const id = randomUUID();
  const at = input.now ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO team_requests(id,team_id,message_id,kind,text,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`,
  ).run(id, input.teamId, input.messageId, input.kind, input.text.slice(0, 2_000), at, at);
  event(db, id, "received", input.kind, at);
  return id;
}

/** Links a request to its plan item, its proposal card or the request it repeats. */
export function linkRequest(
  db: DatabaseSync,
  requestId: string,
  link: { itemText?: string; teamId?: string; cardMessageId?: string; repeatOf?: string; priority?: boolean; dismissed?: boolean; note?: string },
): void {
  const at = new Date().toISOString();
  const sets: string[] = ["updated_at=?"];
  const values: (string | number | null)[] = [at];
  if (link.itemText !== undefined && link.teamId) {
    sets.push("item_id=?");
    values.push(planItemId(link.teamId, link.itemText));
  }
  if (link.cardMessageId !== undefined) {
    sets.push("card_message_id=?");
    values.push(link.cardMessageId);
  }
  if (link.repeatOf !== undefined) {
    sets.push("repeat_of=?");
    values.push(link.repeatOf);
  }
  if (link.priority !== undefined) {
    sets.push("priority=?");
    values.push(link.priority ? 1 : 0);
  }
  if (link.dismissed !== undefined) {
    sets.push("dismissed=?");
    values.push(link.dismissed ? 1 : 0);
  }
  db.prepare(`UPDATE team_requests SET ${sets.join(", ")} WHERE id=?`).run(...values, requestId);
  const note =
    link.note ??
    (link.itemText ? `in the plan: ${planItemText(link.itemText).slice(0, 120)}` : link.repeatOf ? "same as an earlier request" : link.dismissed ? "dismissed" : "");
  if (note) event(db, requestId, "linked", note, at);
}

export function requestByCard(db: DatabaseSync, cardMessageId: string): RequestRow | undefined {
  return requests(db, undefined, cardMessageId)[0];
}

export function requests(db: DatabaseSync, teamId?: string, cardMessageId?: string): RequestRow[] {
  const rows = (
    teamId
      ? db.prepare("SELECT * FROM team_requests WHERE team_id=? ORDER BY created_at").all(teamId)
      : db.prepare("SELECT * FROM team_requests WHERE card_message_id=?").all(cardMessageId ?? "")
  ) as {
    id: string;
    message_id: string;
    card_message_id: string | null;
    kind: RequestKind;
    text: string;
    item_id: string | null;
    repeat_of: string | null;
    priority: number;
    dismissed: number;
    created_at: string;
  }[];
  return rows.map((r) => ({
    id: r.id,
    messageId: r.message_id,
    cardMessageId: r.card_message_id,
    kind: r.kind,
    text: r.text,
    itemId: r.item_id,
    repeatOf: r.repeat_of,
    priority: r.priority === 1,
    dismissed: r.dismissed === 1,
    createdAt: r.created_at,
  }));
}

export interface RequestView {
  id: string;
  messageId: string;
  kind: RequestKind;
  status: RequestStatus;
  /** Short chip text, e.g. "Building · Codex T3". */
  label: string;
  /** One plain sentence on where it stands. */
  detail: string;
  itemText?: string;
}

const AGENT_NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  free: "the local model",
  "claude-api": "Claude API",
  teammate: "a teammate",
};

/**
 * Where an item stands, from the plan item, its run and tasks, the commit
 * that merged it and whether the running app has that commit.
 */
export function itemStatus(
  item: PlanItemRow | undefined,
  ctx: {
    openPosition?: number;
    run?: TeamRun;
    tasks?: readonly TeamTask[];
    inApp?: (commit: string) => boolean;
  },
): { status: RequestStatus; label: string; detail: string } {
  if (!item) return { status: "proposed", label: "Not added yet", detail: "It is suggested but not in the build plan yet." };
  const name = (item.text.split(/ — done when:|: /)[0] ?? item.text).slice(0, 80);
  if (item.state === "done") {
    if (item.mergedCommit && ctx.inApp?.(item.mergedCommit))
      return { status: "in_app", label: "In your app", detail: `“${name}” is done and in the app you are running.` };
    return {
      status: "merged",
      label: "Done · restart to update",
      detail: `“${name}” is done and merged; it reaches your app with the next update (the Restart to update button).`,
    };
  }
  if (item.state === "flagged" || item.state === "review")
    return { status: "attention", label: "Needs attention", detail: `“${name}” was set aside: its checks did not pass, so someone needs to look at it.` };
  const run = ctx.run;
  if (run && run.state === "needs_human")
    return { status: "waiting", label: "Waiting for you", detail: `“${name}” is waiting for your answer before it can carry on.` };
  if (run && (run.state === "running" || run.state === "paused")) {
    const task =
      ctx.tasks?.find((t) => t.state === "running") ??
      ctx.tasks?.find((t) => !["done", "failed", "skipped", "cancelled"].includes(t.state as string));
    const who = task ? `${AGENT_NAMES[task.agent] ?? task.agent}${task.member ? ` (${task.member})` : ""}` : "the team";
    const done = ctx.tasks?.filter((t) => t.state === "done").length ?? 0;
    const total = ctx.tasks?.length ?? 0;
    return {
      status: "building",
      label: task ? `Building · ${AGENT_NAMES[task.agent] ?? task.agent} ${task.id}` : "Building",
      detail: `${who} is building “${name}”${task ? `: ${task.id} ${task.title.slice(0, 80)}` : ""}${total ? ` (${done} of ${total} tasks done)` : ""}${run.state === "paused" ? "; the run is paused right now" : ""}.`,
    };
  }
  if (run && run.state === "done")
    return { status: "checking", label: "Checking", detail: `“${name}” is built and being merged and checked.` };
  const place = ctx.openPosition;
  return {
    status: "queued",
    label: place !== undefined ? `Queued · #${place + 1} in plan` : "Queued",
    detail: `“${name}” is in the build plan${place !== undefined ? `, number ${place + 1} of the open items` : ""}; the team starts it when a slot is free.`,
  };
}

/**
 * Place in the queue: open items nobody is working on yet, in plan order
 * (items with a live or finished run are being built or checked).
 */
export function queueOrder(
  items: readonly PlanItemRow[],
  runState: (runId: string) => string | undefined,
): PlanItemRow[] {
  return items.filter((i) => {
    if (i.state !== "open") return false;
    const state = i.runId ? runState(i.runId) : undefined;
    return !state || !["running", "paused", "needs_human", "done"].includes(state);
  });
}

/** Every request of a team with where it stands now. */
export function requestViews(
  db: DatabaseSync,
  teamId: string,
  ctx: {
    run(id: string): TeamRun | null | undefined;
    tasks(runId: string): readonly TeamTask[];
    inApp?: (commit: string) => boolean;
  },
): RequestView[] {
  const items = planItems(db, teamId, true);
  const byId = new Map(items.map((i) => [i.id, i]));
  const open = queueOrder(items, (id) => ctx.run(id)?.state);
  const all = requests(db, teamId);
  const byRequest = new Map(all.map((r) => [r.id, r]));
  return all.map((r) => {
    // A repeat follows the request it repeats.
    let target = r;
    for (let hops = 0; !target.itemId && target.repeatOf && hops < 5; hops++)
      target = byRequest.get(target.repeatOf) ?? target;
    if (r.dismissed)
      return { id: r.id, messageId: r.messageId, kind: r.kind, status: "dismissed" as const, label: "Dismissed", detail: "You dismissed this." };
    if (requestEvents(db, r.id).includes("confirmed"))
      return { id: r.id, messageId: r.messageId, kind: r.kind, status: "confirmed" as const, label: "Confirmed", detail: "You confirmed it works." };
    if (!target.itemId && !target.cardMessageId)
      return { id: r.id, messageId: r.messageId, kind: r.kind, status: "answered" as const, label: "", detail: "" };
    const item = target.itemId ? byId.get(target.itemId) : undefined;
    const run = item?.runId ? (ctx.run(item.runId) ?? undefined) : undefined;
    const position = item ? open.findIndex((o) => o.id === item.id) : -1;
    const status = itemStatus(item, {
      ...(position >= 0 ? { openPosition: position } : {}),
      ...(run ? { run, tasks: ctx.tasks(run.id) } : {}),
      ...(ctx.inApp ? { inApp: ctx.inApp } : {}),
    });
    return {
      id: r.id,
      messageId: r.messageId,
      kind: r.kind,
      ...status,
      ...(item ? { itemText: item.text } : {}),
    };
  });
}

export function saveProjectMap(db: DatabaseSync, teamId: string, workspace: string, map: ProjectMap): void {
  db.prepare("INSERT INTO team_project_maps(team_id,workspace,map,updated_at) VALUES(?,?,?,?) ON CONFLICT(team_id) DO UPDATE SET workspace=excluded.workspace,map=excluded.map,updated_at=excluded.updated_at")
    .run(teamId, workspace, cleanText(JSON.stringify(map)), new Date().toISOString());
}
export function storedProjectMap(db: DatabaseSync, teamId: string): ProjectMap | undefined {
  const row = db.prepare("SELECT map FROM team_project_maps WHERE team_id=?").get(teamId) as { map: string } | undefined;
  return row ? JSON.parse(row.map) as ProjectMap : undefined;
}
