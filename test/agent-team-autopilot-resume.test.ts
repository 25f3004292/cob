import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Autopilot, AUTOPILOT_BRANCH } from "../src/core/team/autopilot";
import type { TeamRun, TeamTask } from "../src/core/team/types";

test("a retried item starts from the earlier stopped attempt's work, merged onto the latest team work", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-resume-"));
  const work = join(root, "work");
  mkdirSync(join(work, "docs"), { recursive: true });
  const g = (...a: string[]) => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...a]).toString().trim();
  writeFileSync(join(work, "docs", "BACKLOG.md"), "- [ ] Export — done when: x\n");
  g("init", "-q", "-b", "main");
  g("add", ".");
  g("commit", "-qm", "init");
  g("branch", AUTOPILOT_BRANCH);
  // The earlier attempt built part of it on its own branch, then was stopped.
  g("checkout", "-q", "-b", "team/aaaa1111");
  writeFileSync(join(work, "export.ts"), "export const half = true;\n");
  g("add", ".");
  g("commit", "-qm", "T1: half the export");
  // Meanwhile the team branch moved on.
  g("checkout", "-q", AUTOPILOT_BRANCH);
  writeFileSync(join(work, "other.ts"), "export const other = 1;\n");
  g("add", ".");
  g("commit", "-qm", "other work");
  g("checkout", "-q", "main");
  const now = new Date().toISOString();
  const earlier = { id: "aaaa1111-0000", teamId: "t", state: "stopped", runBranch: "team/aaaa1111", goal: "Backlog item: Export — done when: x\n\nThis item comes from docs/BACKLOG.md.", createdAt: now, updatedAt: now } as unknown as TeamRun;
  const tasks = [{ id: "T1", state: "done", title: "Half the export" }, { id: "T2", state: "cancelled", title: "Other half" }] as TeamTask[];
  const pilot = new Autopilot({
    orchestrator: {} as never,
    team: () => ({ workspace: work }) as never,
    worktreeRoot: join(root, "trees"),
    teamStore: { runs: () => [earlier], tasks: () => tasks } as never,
  });
  try {
    const resume = await pilot.resumeBase("t", { line: 0, text: "Export — done when: x" });
    assert.ok(resume);
    assert.equal(resume.ref, "team-resume/aaaa1111");
    assert.match(resume.note, /An earlier attempt at this item \(run aaaa1111, stopped\) already did part of the work, and it is in your starting point: T1 Half the export\./);
    const files = g("ls-tree", "--name-only", resume.ref).split("\n");
    assert.ok(files.includes("export.ts") && files.includes("other.ts"), "both the earlier work and the newer team work");
    assert.equal(await pilot.resumeBase("t", { line: 0, text: "Something else — done when: y" }), undefined, "only the same item");
  } finally {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* Windows locks */
    }
  }
});
