import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { roadmapWhat } from "./roadmap";
import { cleanText } from "./clean-data";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { validatePerfReport } from "../research/perf-contract";
import { createUpgrade, listUpgrades, updateUpgrade, type UpgradeMeasurement, type UpgradeRecord, type UpgradeCheck } from "./upgrades";
import { judgeUpgrade, undoNote } from "./keep-or-undo";

export const upgradeKey = (item: string): string => createHash("sha256").update(roadmapWhat(item)).digest("hex");
export interface UpgradeLoopDeps {
  db: DatabaseSync;
  measure?: (workspace: string, phase: "before" | "after") => Promise<UpgradeMeasurement>;
  announce: (teamId: string, text: string) => void;
  transaction: (fn: () => void) => void;
  /** Reverts a landed upgrade that made things worse; returns the revert commit. */
  revert?: (workspace: string, commit: string, message: string) => Promise<string>;
}
/** Production hooks share persisted identities; callers serialize completion with Autopilot. */
export class UpgradeLoop {
  constructor(private readonly deps: UpgradeLoopDeps) {}
  proposal(teamId: string, proposal: string, why: string, evidence: string[]) {
    const row = createUpgrade(this.deps.db, teamId, { proposalKey: upgradeKey(proposal), proposal, why, evidence });
    return row.stage === "research" ? this.patch(row, { stage: "proposal" }) : row;
  }
  find(teamId: string, item: string) {
    return listUpgrades(this.deps.db, teamId).find(r => r.proposalKey === upgradeKey(item)) ?? null;
  }
  /** An idea already tried and undone by its numbers: research does not propose it again. */
  tried(teamId: string, item: string): boolean {
    return this.find(teamId, item)?.status === "undone";
  }
  planned(teamId: string, item: string) {
    const row = this.find(teamId, item);
    if (row && !row.runId && row.status === "active") this.patch(row, { stage: "plan_item", planItem: item });
  }
  async starting(teamId: string, item: string, workspace: string) {
    const row = this.find(teamId, item);
    if (row?.runId) throw new Error("Upgrade already has a build run");
    if (row && row.status !== "active") throw new Error("Upgrade needs attention before another build");
    if (row && row.status === "active" && !row.before) {
      this.planned(teamId, item);
      this.patch(row, { before: await this.measure(workspace, "before") });
    }
  }
  started(teamId: string, item: string, runId: string) {
    const row = this.find(teamId, item);
    if (row && row.status === "active") {
      if (row.runId && row.runId !== runId) throw new Error("Upgrade already has a build run");
      this.patch(row, { stage: "build", runId, planItem: row.planItem ?? item });
    }
  }
  adopted(teamId: string, item: string, runId: string) {
    const row = this.find(teamId, item);
    if (!row || row.runId || !row.planItem || row.status !== "active") return;
    this.patch(row, { runId, stage: "build", before: row.before ?? { metrics: [], context: "Before build", unavailableReason: "The build was already running when it was linked; no baseline was captured." } });
  }
  testing(row: UpgradeRecord) { this.patch(row, { stage: "local_test" }); }
  checked(row: UpgradeRecord, checks: UpgradeCheck[]) {
    this.patch(row, { checks });
    if (!checks.length || checks.some(c => !c.passed)) {
      this.failed(row, "Local checks did not pass.");
      return false;
    }
    this.patch(row, { stage: "merge" });
    return true;
  }
  failed(row: UpgradeRecord, failure: string) {
    const current = this.find(row.teamId, row.proposal);
    if (current && !current.mergeCommit && current.status !== "landed") this.patch(current, { status: "failed", failure });
  }
  async landed(row: UpgradeRecord, commit: string, workspace: string) {
    row = this.find(row.teamId, row.proposal)!;
    if (row.status === "landed" && row.announcedAt) return;
    if (!row.checks.length || row.checks.some(c => !c.passed) || row.status === "failed") throw new Error("Upgrade cannot land without passing local checks");
    // Save the merge identity before measurement: recovery must never merge twice.
    row = this.patch(row, { stage: "measure", mergeCommit: commit, change: commit });
    const after = row.after ?? await this.measure(workspace, "after");
    // Keep or undo by numbers: an upgrade that made a tracked number worse is reverted.
    const verdict = judgeUpgrade(row.before, after);
    if (!verdict.keep && this.deps.revert && row.status !== "landed") {
      const note = undoNote(roadmapWhat(row.proposal).slice(0, 200), verdict.worse);
      let revertCommit: string | null = null;
      try {
        revertCommit = await this.deps.revert(workspace, commit, `autopilot: undone: ${roadmapWhat(row.proposal).slice(0, 100)}`);
      } catch (error) {
        this.patch(this.find(row.teamId, row.proposal)!, { after, status: "failed", failure: `It made things worse, but the revert failed: ${cleanText(String(error)).slice(0, 300)}` });
        this.deps.announce(row.teamId, `${note.replace(/ so the change was reverted.*$/, "")} The automatic revert failed, so it needs a look.`);
        return;
      }
      this.patch(this.find(row.teamId, row.proposal)!, { after, status: "undone", failure: note, change: revertCommit ?? commit, announcedAt: new Date().toISOString() });
      this.deps.announce(row.teamId, note);
      return;
    }
    this.deps.transaction(() => {
      const current = this.find(row.teamId, row.proposal)!;
      this.patch(current, { after, status: "landed", failure: null });
      if (!current.announcedAt) {
        const before = current.before;
        const metric = after.metrics[0];
        const prior = before?.context === after.context && metric ? before.metrics.find(m => m.key === metric.key && m.unit === metric.unit) : undefined;
        const measurement = prior && metric
          ? `${metric.key === "source.bytes" ? "source files" : metric.key}: ${prior.value} to ${metric.value} ${metric.unit}`
          : before?.metrics.length && after.metrics.length ? "measurements were recorded with their conditions" : "measurements are unavailable";
        this.deps.announce(row.teamId, cleanText(`Landed: ${roadmapWhat(row.proposal).slice(0, 350)}. Local checks passed; ${measurement}.`).replace(/\s+/g, " ").slice(0, 700));
        this.patch(current, { announcedAt: new Date().toISOString() });
      }
    });
  }
  private patch(row: UpgradeRecord, patch: Parameters<typeof updateUpgrade>[3]) {
    return updateUpgrade(this.deps.db, row.teamId, row.id, patch);
  }
  private async measure(workspace: string, phase: "before" | "after"): Promise<UpgradeMeasurement> {
    try {
      if (this.deps.measure) {
        const measurement = await this.deps.measure(workspace, phase);
        if (measurement.metrics.some(m => !Number.isFinite(m.value)) || (!measurement.metrics.length && !measurement.unavailableReason?.trim())) throw new Error("Measurement returned no valid data");
        return measurement;
      }
      return await measureUpgradeSources(workspace);
    } catch (error) {
      return { metrics: [], context: `${phase}: local project`, unavailableReason: cleanText(String(error)).slice(0, 1000) };
    }
  }
}

/** A bounded source-size measure, never presented as a runtime speed improvement. */
export async function measureUpgradeSources(workspace: string): Promise<UpgradeMeasurement> {
  let files = 0;
  let bytes = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 12) throw new Error("Source measurement depth limit reached");
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (++files > 5000) throw new Error("Source measurement file limit reached");
      if (entry.isSymbolicLink()) throw new Error("Source measurement excludes linked folders");
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path, depth + 1);
      else if (entry.isFile()) bytes += (await stat(path)).size;
    }
  };
  await walk(join(workspace, "src"), 0);
  const report = validatePerfReport({ schemaVersion: 1, version: "source-tree", measuredAt: new Date().toISOString(), environment: "Local source files", metrics: [{ key: "source.bytes", value: bytes, unit: "bytes" }] });
  return { metrics: report.metrics, context: "Total local src file bytes; excludes dependencies and build output. This does not measure runtime performance." };
}
