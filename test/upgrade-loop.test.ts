import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { Autopilot } from "../src/core/team/autopilot";
import { UpgradeLoop } from "../src/core/team/upgrade-loop";
import { listUpgrades } from "../src/core/team/upgrades";
import type { TeamOrchestrator } from "../src/core/team/orchestrator";
import type { TeamRun } from "../src/core/team/types";

// Only external execution boundaries are replaced. Planning, lifecycle gates,
// backlog writes, SQLite transactions and Your chat all use production code.
for (const mode of ["success", "checks fail", "measurement unavailable", "auto off", "recovery"] as const) {
  test(`production research upgrade loop: ${mode}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "cobble-upgrade-loop-"));
    const database = join(root, "team.sqlite");
    const options = { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} };
    let service = new CobbleService(database, undefined, options);
    const order: string[] = [];
    let merges = 0;
    let interrupt = mode === "recovery";
    try {
      service.store.saveProfile("Owner", "");
      const team = service.store.createTeam("Upgrade fixture", "Plan", root);
      const teamId = team.id;
      service.store.set("activeTeamId", teamId);
      service.store.set(`teamAutoMode:${teamId}`, mode !== "auto off");
      const file = join(root, "plan.md");
      await writeFile(file, "# Plan\n");
      // Observe every stored transition, including createUpgrade's research row.
      service.store.db.exec(`CREATE TABLE observed_stages(stage TEXT);
        CREATE TRIGGER upgrade_insert AFTER INSERT ON team_upgrades BEGIN
          INSERT INTO observed_stages VALUES (json_extract(NEW.data, '$.stage')); END;
        CREATE TRIGGER upgrade_update AFTER UPDATE OF data ON team_upgrades BEGIN
          INSERT INTO observed_stages VALUES (json_extract(NEW.data, '$.stage')); END;`);
      const install = () => {
        const loop = new UpgradeLoop({
          db: service.store.db,
          transaction: fn => service.store.transaction(fn),
          announce: (id, text) => {
            if (interrupt) { interrupt = false; throw new Error("Simulated interrupted announcement"); }
            service.teamStore.projectChat(id, { author: "cobble", kind: "message", text });
          },
          measure: async (workspace, phase) => {
            assert.equal(workspace, root);
            order.push(phase);
            if (mode === "measurement unavailable") throw new Error("Fixture target unavailable");
            return { metrics: [{ key: "duration", value: phase === "before" ? 42 : 21, unit: "ms" }], context: "Same deterministic fixture" };
          },
        });
        Object.defineProperty(service.teamStore, "upgrades", { value: loop, configurable: true });
        const run = { id: "fixture-run", state: "done", workspace: root, runBranch: "fixture-branch", checkCommand: "fixture-check" } as TeamRun;
        const orchestrator = {
          snapshot: () => ({ run, tasks: [] }),
          startRun: async (_id: string, goal: string, _budget: unknown, _policy: unknown, opts: { baseRef: string }) => {
            assert.match(goal, /Proposed by research/);
            assert.equal(opts.baseRef, "cobble/autopilot");
            assert.equal(listUpgrades(service.store.db, teamId)[0].before?.metrics[0]?.value, mode === "measurement unavailable" ? undefined : 42);
            order.push("build");
            return run;
          },
        } as unknown as TeamOrchestrator;
        const pilot = new Autopilot({
          orchestrator, team: () => team, worktreeRoot: options.teamWorktreeRoot, upgradeLoop: loop,
          checkUpgrade: async (command, cwd) => {
            assert.equal(command, "fixture-check");
            assert.equal(cwd, join(options.teamWorktreeRoot, run.id.slice(0, 8), "_run"));
            assert.equal(listUpgrades(service.store.db, teamId)[0].stage, "local_test");
            order.push("check");
            return { passed: mode !== "checks fail", output: "Executed fixture assertions" };
          },
        });
        const boundary = pilot as unknown as {
          git: (cwd: string, ...args: string[]) => Promise<string>;
          backlogFile: () => Promise<string>;
          prepare: () => Promise<{ path: string }>;
          resumeBase: () => Promise<undefined>;
        };
        pilot.path = () => root;
        boundary.prepare = async () => ({ path: root });
        boundary.backlogFile = async () => file;
        boundary.resumeBase = async () => undefined;
        boundary.git = async (_cwd, ...args) => {
          if (args.includes("MERGE_HEAD")) throw new Error("No merge in progress");
          if (args.includes("status")) return "";
          if (args.includes("rev-list")) return "1";
          if (args.includes("diff")) return "src/example.ts";
          if (args.includes("--no-commit")) {
            assert.equal(listUpgrades(service.store.db, teamId)[0].stage, "merge");
            order.push("merge"); merges++;
          }
          return "fixture-commit";
        };
        const hooks = service as unknown as { autopilot: Autopilot; planBacklog: () => Promise<{ text: string }>; trackedWork: () => Promise<never[]> };
        hooks.autopilot = pilot;
        hooks.planBacklog = async () => ({ text: await readFile(file, "utf8") });
        hooks.trackedWork = async () => [];
        return { pilot, run };
      };
      let { pilot, run } = install();
      const proposal = "- [ ] Cache fixture results -- done when: test passes in test/cache.test.ts";
      const finding = { text: "Repeated fixture reads take 42 ms", sources: ["src/example.ts:12", "fixture:benchmark"], confidence: 0.8, createdAt: new Date().toISOString() };
      await service.researchUpgrades(teamId, [proposal], finding);
      let row = listUpgrades(service.store.db, teamId)[0];
      assert.equal(row.why, finding.text);
      assert.deepEqual(row.evidence, finding.sources);
      assert.equal(row.stage, mode === "auto off" ? "proposal" : "plan_item");
      if (mode === "auto off") {
        assert.equal(row.runId, null);
        assert.equal(row.planItem, null);
        assert.equal(await readFile(file, "utf8"), "# Plan\n");
        assert.equal(service.teamStore.projectChatMessages(teamId)[0].kind, "proposal");
        assert.deepEqual(order, []);
        return;
      }
      const [item] = await pilot.open(teamId, "plan.md");
      assert.ok(item);
      assert.equal(row.planItem?.replace(/^- \[ \] /, ""), item.text);
      run = await pilot.start(teamId, item, "plan.md", { checkCommand: "fixture-check" });
      assert.equal(listUpgrades(service.store.db, teamId)[0].runId, run.id);
      if (mode === "recovery") {
        await assert.rejects(pilot.complete(teamId, run, item, "plan.md"), /interrupted announcement/);
        row = listUpgrades(service.store.db, teamId)[0];
        assert.equal(row.mergeCommit, "fixture-commit");
        assert.equal(row.announcedAt, null);
        await service.close();
        service = new CobbleService(database, undefined, options);
        ({ pilot, run } = install());
      }
      const outcomes = await Promise.all([pilot.complete(teamId, run, item, "plan.md"), pilot.complete(teamId, run, item, "plan.md")]);
      assert.equal(outcomes[0].status, mode === "checks fail" ? "check_failed" : "merged");
      await assert.rejects(service.researchUpgrades(teamId, [proposal], finding), /already in the backlog/);
      await service.close();
      service = new CobbleService(database, undefined, options);
      const rows = listUpgrades(service.store.db, teamId);
      assert.equal(rows.length, 1);
      row = rows[0];
      assert.equal(row.runId, run.id);
      assert.ok(row.planItem);
      assert.deepEqual(row.evidence, finding.sources);
      assert.equal(row.checks.length, 1);
      assert.equal(row.checks[0].passed, mode !== "checks fail");
      assert.match(row.checks[0].detail, /Revision fixture-commit: Executed fixture assertions/);
      const notes = service.teamStore.projectChatMessages(teamId).filter(m => m.text.startsWith("Landed:"));
      if (mode === "checks fail") {
        assert.equal(merges, 0);
        assert.equal(row.status, "failed");
        assert.equal(row.mergeCommit, null);
        assert.equal(row.after, null);
        assert.equal(notes.length, 0);
        assert.deepEqual(order, ["before", "build", "check"]);
      } else {
        assert.equal(merges, 1);
        assert.equal(row.status, "landed");
        assert.equal(row.stage, "measure");
        assert.equal(row.change, "fixture-commit");
        assert.equal(row.mergeCommit, "fixture-commit");
        assert.ok(row.announcedAt);
        assert.equal(notes.length, 1);
        assert.doesNotMatch(notes[0].text, /[\r\n]/);
        const stages = service.store.db.prepare("SELECT DISTINCT stage FROM observed_stages").all().map(r => r.stage);
        assert.deepEqual(stages, ["research", "proposal", "plan_item", "build", "local_test", "merge", "measure"]);
        if (mode === "measurement unavailable") {
          for (const measurement of [row.before, row.after]) {
            assert.deepEqual(measurement?.metrics, []);
            assert.match(measurement?.unavailableReason ?? "", /Fixture target unavailable/);
          }
          assert.match(notes[0].text, /measurements are unavailable/);
        } else {
          assert.equal(row.before?.metrics[0].value, 42);
          assert.equal(row.after?.metrics[0].value, 21);
          assert.equal(row.before?.context, row.after?.context);
          assert.match(notes[0].text, /42 to 21 ms/);
        }
        assert.deepEqual(order.slice(0, 5), ["before", "build", "check", "merge", "after"]);
        assert.equal(order.filter(x => x === "check").length, 1);
      }
    } finally {
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}
