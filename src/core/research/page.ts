import type { DatabaseSync } from "node:sqlite";
import type { ResearchFindingOutcome, ResearchPageState } from "../../shared/types";
import { findings, installResearch, topics } from "./topics";

export function installResearchPage(db: DatabaseSync): void {
  installResearch(db);
  db.exec(`CREATE TABLE IF NOT EXISTS team_research_page_state(
    team_id TEXT NOT NULL, finding_id TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0, dismissed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(team_id, finding_id)
  );
  CREATE TABLE IF NOT EXISTS team_research_plan_links(
    team_id TEXT NOT NULL, finding_id TEXT NOT NULL, plan_item_id TEXT NOT NULL,
    PRIMARY KEY(team_id, finding_id, plan_item_id)
  );`);
}

function requireFinding(db: DatabaseSync, teamId: string, findingId: string): void {
  installResearchPage(db);
  if (typeof findingId !== "string" || !db.prepare("SELECT id FROM team_research_findings WHERE team_id=? AND id=?").get(teamId, findingId))
    throw new Error("Choose a research finding from this project");
}

/** Internal adoption seam. Call only after an actual plan item has been persisted. */
export function linkResearchFindingPlanItem(db: DatabaseSync, teamId: string, findingId: string, planItemId: string): void {
  requireFinding(db, teamId, findingId);
  if (typeof planItemId !== "string" || !hasPlanItems(db) || !db.prepare("SELECT id FROM team_plan_items WHERE team_id=? AND id=?").get(teamId, planItemId))
    throw new Error("Choose a plan item from this project");
  db.prepare("INSERT OR IGNORE INTO team_research_plan_links(team_id,finding_id,plan_item_id) VALUES(?,?,?)").run(teamId, findingId, planItemId);
}

function hasPlanItems(db: DatabaseSync): boolean {
  return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='team_plan_items'").get();
}

export function researchPage(db: DatabaseSync, teamId: string): ResearchPageState {
  installResearchPage(db);
  const states = new Map((db.prepare("SELECT finding_id, pinned, dismissed FROM team_research_page_state WHERE team_id=?").all(teamId) as {
    finding_id: string; pinned: number; dismissed: number;
  }[]).map((row) => [row.finding_id, row]));
  const outcomes = new Map<string, ResearchFindingOutcome[]>();
  if (hasPlanItems(db)) {
    const rows = db.prepare(`SELECT l.finding_id, p.id, p.text, p.merged_commit
      FROM team_research_plan_links l JOIN team_plan_items p ON p.id=l.plan_item_id AND p.team_id=l.team_id
      WHERE l.team_id=? ORDER BY l.rowid`).all(teamId) as {
      finding_id: string; id: string; text: string; merged_commit: string | null;
    }[];
    for (const row of rows) {
      const list = outcomes.get(row.finding_id) ?? [];
      list.push({ kind: "plan-item", planItemId: row.id, label: row.text });
      if (row.merged_commit?.trim()) list.push({ kind: "merged-change", commit: row.merged_commit, label: row.text });
      outcomes.set(row.finding_id, list);
    }
  }
  return {
    topics: topics(db, teamId),
    findings: findings(db, teamId, -1).map((finding) => ({
      ...finding, pinned: states.get(finding.id)?.pinned === 1,
      dismissed: states.get(finding.id)?.dismissed === 1, outcomes: outcomes.get(finding.id) ?? [],
    })).sort((a, b) => Number(b.pinned) - Number(a.pinned)),
  };
}

export function setResearchFindingPinned(db: DatabaseSync, teamId: string, findingId: string, pinned: boolean): ResearchPageState {
  requireFinding(db, teamId, findingId);
  if (typeof pinned !== "boolean") throw new Error("Choose whether to pin the finding");
  db.prepare(`INSERT INTO team_research_page_state(team_id,finding_id,pinned) VALUES(?,?,?)
    ON CONFLICT(team_id,finding_id) DO UPDATE SET pinned=excluded.pinned`).run(teamId, findingId, Number(pinned));
  return researchPage(db, teamId);
}

export function dismissResearchFinding(db: DatabaseSync, teamId: string, findingId: string): ResearchPageState {
  requireFinding(db, teamId, findingId);
  db.prepare(`INSERT INTO team_research_page_state(team_id,finding_id,dismissed) VALUES(?,?,1)
    ON CONFLICT(team_id,finding_id) DO UPDATE SET dismissed=1`).run(teamId, findingId);
  return researchPage(db, teamId);
}
