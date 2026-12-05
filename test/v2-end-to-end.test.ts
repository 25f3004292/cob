import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { Autopilot } from "../src/core/team/autopilot";
import { UpgradeLoop } from "../src/core/team/upgrade-loop";
import { listUpgrades } from "../src/core/team/upgrades";
import { lastStageResult } from "../src/core/stage/gate";
import type { TeamOrchestrator } from "../src/core/team/orchestrator";
import type { TeamRun } from "../src/core/team/types";

const reply = (body: object) => "Here is what I found.\n```cobble-research\n" + JSON.stringify(body) + "\n```";

// One scripted scenario with fake agents: data added, research, a proposal,
// a build, the local stage and a merge, to the upgrade note in Your chat.
// Only the agents and the git/orchestrator boundaries are fakes; the data
// intake, research round, guardrails, plan writing, upgrade loop, stage
// runner and its checks, the deploy gate and Your chat are the real code.
test("the whole v2 flow, end to end", async () => {
  const root = await mkdtemp(join(tmpdir(), "cobble-v2-e2e-"));
  const project = join(root, "shop");
  execFileSync("git", ["init", "-q", project]);
  await writeFile(join(project, "server.js"), 'require("node:http").createServer((q, s) => { s.setHeader("content-type", "text/html"); s.end(q.url === "/" ? "<h1>Shop</h1><a href=\\"/pune\\">Pune</a>" : "<p>Deals for Pune</p>"); }).listen(Number(process.env.PORT), "127.0.0.1");');
  await writeFile(join(project, "package.json"), JSON.stringify({ scripts: { start: "node server.js" } }));
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "."], { cwd: project });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "shop"], { cwd: project });
  const plan = join(root, "plan.md");
  await writeFile(plan, "# Plan\n");
  const researcher = {
    id: "gemini" as const,
    detect: async () => ({ agent: "gemini" as const, installed: true }),
    run: async () => ({
      exitCode: 0,
      durationMs: 1,
      finalText: reply({
        findings: [{ text: "Most orders come from Pune", sources: ["dataset:orders"], confidence: 0.9 }],
        proposals: ["- [ ] Show a Pune deals page linked from the home page -- done when: the local stage finds /pune"],
        newTopics: [],
      }),
    }),
  };
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: { gemini: researcher } });
  const steps: string[] = [];
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("Shop", "Sell more", project);
    const teamId = team.id;
    service.store.set("activeTeamId", teamId);
    service.store.set(`teamAutoMode:${teamId}`, true);
    service.setTeamRole("planner", "gemini");

    // The boundaries: the plan file, git and the orchestrator.
    const run = { id: "e2e-run-0001", state: "done", workspace: project, runBranch: "team/e2e-run", checkCommand: "cobble:stage" } as TeamRun;
    const loop = new UpgradeLoop({
      db: service.store.db,
      transaction: (fn) => service.store.transaction(fn),
      announce: (id, text) => void service.teamStore.projectChat(id, { author: "cobble", kind: "message", text }),
      measure: async (_w, phase) => (steps.push(`measure ${phase}`), { metrics: [{ key: "startup.first_screen", value: phase === "before" ? 900 : 880, unit: "ms" }], context: "Same PC" }),
      revert: async () => assert.fail("a neutral upgrade is never reverted"),
    });
    Object.defineProperty(service.teamStore, "upgrades", { value: loop, configurable: true });
    const orchestrator = {
      snapshot: () => ({ run, tasks: [] }),
      startRun: async (_id: string, goal: string) => {
        assert.match(goal, /Pune deals page/);
        steps.push("build");
        return run;
      },
    } as unknown as TeamOrchestrator;
    const pilot = new Autopilot({
      orchestrator,
      team: () => team,
      worktreeRoot: join(root, "trees"),
      upgradeLoop: loop,
      // The local stage is the check: the project is hosted on this PC and its pages are visited.
      checkUpgrade: async () => {
        steps.push("local stage");
        const stage = await service.runStage(teamId, { command: "node server.js" });
        return { passed: stage.passed, output: stage.failures.join("\n") || "The local stage passed" };
      },
    });
    const boundary = pilot as unknown as { git: (cwd: string, ...a: string[]) => Promise<string>; backlogFile: () => Promise<string>; prepare: () => Promise<{ path: string }>; resumeBase: () => Promise<undefined> };
    pilot.path = () => root;
    boundary.prepare = async () => ({ path: root });
    boundary.backlogFile = async () => plan;
    boundary.resumeBase = async () => undefined;
    boundary.git = async (_cwd, ...args) => {
      if (args.includes("MERGE_HEAD")) throw new Error("No merge in progress");
      if (args.includes("status")) return "";
      if (args.includes("rev-list")) return "1";
      if (args.includes("diff")) return "server.js";
      if (args.includes("--no-commit")) steps.push("merge");
      return "e2e-merge-commit";
    };
    const hooks = service as unknown as { autopilot: Autopilot; planBacklog: () => Promise<{ text: string }>; trackedWork: () => Promise<never[]> };
    hooks.autopilot = pilot;
    hooks.planBacklog = async () => ({ text: await readFile(plan, "utf8") });
    hooks.trackedWork = async () => [];

    // 1. Data is added.
    service.receiveData(teamId, "orders", [{ city: "Pune", total: 10 }, { city: "Pune", total: 12 }, { city: "Mumbai", total: 4 }]);
    // 2. Research reads it and finds something, with its source.
    service.setResearchMode(teamId, true);
    service.store.set(`teamInnovationScoutLastSuccess:${teamId}`, new Date().toISOString());
    const round = await service.researchTick(teamId);
    assert.match(round!, /1 finding/);
    assert.match(service.findingsText(teamId), /Most orders come from Pune \(confidence 90%; sources: dataset:orders\)/);
    // 3. In auto mode its proposal becomes a plan item by itself (within the guardrails).
    const upgrade = listUpgrades(service.store.db, teamId)[0]!;
    assert.equal(upgrade.why, "Most orders come from Pune");
    assert.equal(upgrade.stage, "plan_item");
    assert.match(await readFile(plan, "utf8"), /Pune deals page/);
    // 4. Pilot builds it.
    const [item] = await pilot.open(teamId, "plan.md");
    assert.ok(item);
    const started = await pilot.start(teamId, item, "plan.md", { checkCommand: "cobble:stage" });
    // 5. The local stage checks it, and 6. it merges.
    const outcome = await pilot.complete(teamId, started, item, "plan.md");
    assert.equal(outcome.status, "merged");
    assert.deepEqual(steps, ["measure before", "build", "local stage", "merge", "measure after"]);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim();
    assert.equal(lastStageResult(service.store.db, teamId, head)?.passed, true, "the stage passed for this commit");
    assert.equal(service.stageDeployDecision(teamId, head).allowed, true, "so a deploy is allowed");
    assert.ok(service.stageReport(teamId)!.pages.some((p) => p.path === "/pune"), "the stage found the new page by its link");
    // 7. The upgrade note in Your chat.
    const said = service.teamStore.projectChatMessages(teamId).map((m) => m.text);
    assert.ok(said.some((t) => /^Local stage passed for \w{7}/.test(t)));
    assert.match(said.at(-1)!, /^Landed: show a Pune deals page linked from the home page \(sources: dataset:orders\)\. Local checks passed; startup\.first_screen: 900 to 880 ms\.$/i);
    assert.equal(listUpgrades(service.store.db, teamId)[0]!.status, "landed");
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
