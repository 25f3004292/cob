import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { cleanText } from "./clean-data";

export type UpgradeStage = "research" | "proposal" | "plan_item" | "build" | "local_test" | "merge" | "measure";
export type UpgradeStatus = "active" | "failed" | "landed" | "undone";
export type UpgradeMeasurement = {
  metrics: Array<{ key: string; value: number; unit: string }>;
  context: string;
  unavailableReason?: string;
};
export type UpgradeCheck = { name: string; passed: boolean; detail: string };
export type UpgradeRecord = {
  id: string;
  teamId: string;
  proposalKey: string;
  why: string;
  evidence: string[];
  proposal: string;
  planItem: string | null;
  runId: string | null;
  stage: UpgradeStage;
  status: UpgradeStatus;
  change: string;
  checks: UpgradeCheck[];
  before: UpgradeMeasurement | null;
  after: UpgradeMeasurement | null;
  mergeCommit: string | null;
  failure: string | null;
  announcedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

type UpgradePatch = Partial<Pick<UpgradeRecord, "planItem" | "runId" | "stage" | "status" | "change" | "checks" | "before" | "after" | "mergeCommit" | "failure" | "announcedAt">>;
const stages: UpgradeStage[] = ["research", "proposal", "plan_item", "build", "local_test", "merge", "measure"];
const statuses: UpgradeStatus[] = ["active", "failed", "landed", "undone"];

function text(value: string, limit = 4_000): string {
  if (typeof value !== "string") throw new Error("Upgrade text must be a string");
  return cleanText(value).replace(/\0/g, "").slice(0, limit);
}

// Reject changed identities rather than allowing sanitization to alias two teams or keys.
function identity(value: string): string {
  if (!value || value.length > 512 || text(value, 512) !== value) throw new Error("Invalid upgrade identity");
  return value;
}

function boundedArray<T>(value: T[], limit: number): T[] {
  if (!Array.isArray(value)) throw new Error("Upgrade values must be an array");
  return value.slice(0, limit);
}

function measurement(value: UpgradeMeasurement | null): UpgradeMeasurement | null {
  if (value === null) return null;
  const metrics = boundedArray(value.metrics, 64).map((metric) => {
    if (typeof metric.value !== "number" || !Number.isFinite(metric.value)) throw new Error("Upgrade measurements must be finite numbers");
    return { key: text(metric.key, 120), value: metric.value, unit: text(metric.unit, 80) };
  });
  const context = text(value.context);
  const unavailableReason = value.unavailableReason === undefined ? undefined : text(value.unavailableReason);
  if (!metrics.length && !unavailableReason?.trim()) throw new Error("Missing measurements need an unavailable reason");
  return { metrics, context, ...(unavailableReason === undefined ? {} : { unavailableReason }) };
}

export function installUpgrades(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS team_upgrades (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    proposal_key TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(team_id, proposal_key)
  );
  CREATE INDEX IF NOT EXISTS team_upgrades_team ON team_upgrades(team_id, created_at);`);
}

export function createUpgrade(
  db: DatabaseSync,
  teamId: string,
  input: { proposalKey: string; why: string; evidence: string[]; proposal: string },
): UpgradeRecord {
  installUpgrades(db);
  identity(teamId);
  identity(input.proposalKey);
  const at = new Date().toISOString();
  const record: UpgradeRecord = {
    id: randomUUID(), teamId, proposalKey: input.proposalKey,
    why: text(input.why), evidence: boundedArray(input.evidence, 32).map((entry) => text(entry, 2_000)),
    proposal: text(input.proposal), planItem: null, runId: null, stage: "research", status: "active",
    change: "", checks: [], before: null, after: null, mergeCommit: null, failure: null,
    announcedAt: null, createdAt: at, updatedAt: at,
  };
  db.prepare(`INSERT INTO team_upgrades(id,team_id,proposal_key,data,created_at,updated_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(team_id,proposal_key) DO NOTHING`).run(
    record.id, teamId, record.proposalKey, JSON.stringify(record), at, at,
  );
  const row = db.prepare("SELECT data FROM team_upgrades WHERE team_id=? AND proposal_key=?").get(teamId, record.proposalKey) as { data: string };
  return JSON.parse(row.data) as UpgradeRecord;
}

export function getUpgrade(db: DatabaseSync, teamId: string, id: string): UpgradeRecord | null {
  installUpgrades(db);
  const row = db.prepare("SELECT data FROM team_upgrades WHERE team_id=? AND id=?").get(identity(teamId), id) as { data: string } | undefined;
  return row ? JSON.parse(row.data) as UpgradeRecord : null;
}

export function listUpgrades(db: DatabaseSync, teamId: string): UpgradeRecord[] {
  installUpgrades(db);
  return (db.prepare("SELECT data FROM team_upgrades WHERE team_id=? ORDER BY created_at, rowid").all(identity(teamId)) as { data: string }[])
    .map((row) => JSON.parse(row.data) as UpgradeRecord);
}

export function updateUpgrade(db: DatabaseSync, teamId: string, id: string, patch: UpgradePatch): UpgradeRecord {
  const current = getUpgrade(db, teamId, id);
  if (!current) throw new Error("Upgrade not found");
  const next = { ...current };
  for (const key of ["planItem", "runId", "mergeCommit", "failure", "announcedAt"] as const) {
    if (patch[key] !== undefined) next[key] = patch[key] === null ? null : text(patch[key]);
  }
  if (patch.change !== undefined) next.change = text(patch.change);
  if (patch.stage !== undefined) {
    if (!stages.includes(patch.stage)) throw new Error("Invalid upgrade stage");
    next.stage = patch.stage;
  }
  if (patch.status !== undefined) {
    if (!statuses.includes(patch.status)) throw new Error("Invalid upgrade status");
    next.status = patch.status;
  }
  if (patch.checks !== undefined) next.checks = boundedArray(patch.checks, 64).map((check) => {
    if (typeof check.passed !== "boolean") throw new Error("Upgrade check result must be boolean");
    return { name: text(check.name, 200), passed: check.passed, detail: text(check.detail) };
  });
  if (patch.before !== undefined) next.before = measurement(patch.before);
  if (patch.after !== undefined) next.after = measurement(patch.after);
  next.updatedAt = new Date().toISOString();
  db.prepare("UPDATE team_upgrades SET data=?, updated_at=? WHERE team_id=? AND id=?")
    .run(JSON.stringify(next), next.updatedAt, teamId, id);
  return next;
}
