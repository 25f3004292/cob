import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { deployDecision, overrideStage, recordStageResult, stageOverrides } from "../src/core/stage/gate";

test("a deploy is refused without a passing stage for that exact commit, and allowed after one", () => {
  const db = new DatabaseSync(":memory:");
  const commit = "abc1234def";
  let d = deployDecision(db, "t", commit);
  assert.equal(d.allowed, false);
  assert.match(d.reason, /has not run for abc1234/);
  recordStageResult(db, { teamId: "t", commit, passed: false, failures: ["/checkout answered 500", "Broken link: /help"] });
  d = deployDecision(db, "t", commit);
  assert.equal(d.allowed, false);
  assert.match(d.reason, /failed for abc1234:\n- \/checkout answered 500\n- Broken link: \/help/);
  recordStageResult(db, { teamId: "t", commit: "other", passed: true, failures: [] });
  assert.equal(deployDecision(db, "t", commit).allowed, false, "another commit's pass does not count");
  assert.equal(deployDecision(db, "u", "other").allowed, false, "another project's pass does not count");
  recordStageResult(db, { teamId: "t", commit, passed: true, failures: [] });
  assert.equal(deployDecision(db, "t", commit).allowed, true);
});

test("the user can override once, with a reason that is kept", () => {
  const db = new DatabaseSync(":memory:");
  recordStageResult(db, { teamId: "t", commit: "c1", passed: false, failures: ["Slow page: / took 4.2 s"] });
  assert.throws(() => overrideStage(db, "t", "c1", " "), /Say why/);
  overrideStage(db, "t", "c1", "hotfix for the login outage");
  const first = deployDecision(db, "t", "c1");
  assert.equal(first.allowed, true);
  assert.equal(first.overridden, true);
  assert.match(first.reason, /because: hotfix for the login outage/);
  assert.deepEqual(first.failures, ["Slow page: / took 4.2 s"]);
  assert.equal(deployDecision(db, "t", "c1").allowed, false, "the override is used up");
  const kept = stageOverrides(db, "t");
  assert.equal(kept.length, 1);
  assert.equal(kept[0]!.reason, "hotfix for the login outage");
  assert.ok(kept[0]!.usedAt);
});

test("the service runs the stage for the current commit, records it, and gates the deploy", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { CobbleService } = await import("../src/core/service");
  const root = mkdtempSync(join(tmpdir(), "cobble-stage-svc-"));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, stdio: "ignore" });
  writeFileSync(join(root, "server.js"), 'require("node:http").createServer((q, s) => { s.statusCode = q.url === "/broken" ? 500 : 200; s.end("ok"); }).listen(Number(process.env.PORT), "127.0.0.1");');
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { start: "node server.js" } }));
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "init");
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const bad = await service.runStage(team.id, { command: "node server.js", paths: ["/", "/broken"] });
    assert.equal(bad.passed, false);
    assert.deepEqual(bad.failures, ["/broken answered 500"]);
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /Local stage failed for \w{7}:\n- \/broken answered 500/);
    assert.equal(service.stageDeployDecision(team.id, bad.commit).allowed, false);
    const good = await service.runStage(team.id, { command: "node server.js" });
    assert.equal(good.passed, true);
    assert.equal(service.stage.running, null, "the stage is stopped after its checks");
    assert.equal(service.stageDeployDecision(team.id, good.commit).allowed, true);
  } finally {
    await service.close();
    // Windows can hold the temp folder a little after the stage stops; a leftover temp folder is not a failure.
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    } catch {}
  }
});
