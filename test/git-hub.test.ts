import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import {
  checksSummary,
  commandRunner,
  ghProblem,
  gitOverview,
  overviewText,
  pullRequestsText,
  reviewFixItem,
  type CommandRunner,
} from "../src/core/git-hub";
import { needsConfirmation, parseControlCommand } from "../src/core/team/control-commands";

test("chat words for Git and GitHub", () => {
  assert.deepEqual(parseControlCommand("git status"), { kind: "git" });
  assert.deepEqual(parseControlCommand("what changed?"), { kind: "git" });
  assert.deepEqual(parseControlCommand("pull requests"), { kind: "prs" });
  assert.deepEqual(parseControlCommand("open a pull request from cobble/autopilot into main"), { kind: "open-pr", head: "cobble/autopilot", base: "main" });
  assert.deepEqual(parseControlCommand("open a pr"), { kind: "open-pr" });
  assert.equal(needsConfirmation(parseControlCommand("open a pr")!), true, "others see a pull request: always confirmed");
  assert.deepEqual(parseControlCommand("fix the review comments on PR #12"), { kind: "pr-comments", number: 12 });
  assert.deepEqual(parseControlCommand("fix ci on pull request 7"), { kind: "fix-ci", number: 7 });
  assert.deepEqual(parseControlCommand("fix the ci"), { kind: "fix-ci" });
});

test("the repository at a glance from real git", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-git-"));
  try {
    const git = (...a: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...a]).toString();
    git("init", "-q", "-b", "main");
    writeFileSync(join(root, "a.txt"), "1");
    git("add", ".");
    git("commit", "-q", "-m", "First commit");
    git("checkout", "-q", "-b", "feature/x");
    writeFileSync(join(root, "a.txt"), "2");
    writeFileSync(join(root, "new.txt"), "n");
    const o = await gitOverview(commandRunner("git"), root);
    assert.equal(o.branch, "feature/x");
    assert.deepEqual(o.changed, { staged: 0, unstaged: 1, untracked: 1 });
    assert.equal(o.commits[0]!.subject, "First commit");
    assert.deepEqual(o.branches.sort(), ["feature/x", "main"]);
    const text = overviewText(o);
    assert.match(text, /^On \*\*feature\/x\*\*, not linked to a remote branch\. 2 changed files \(0 staged, 1 not staged, 1 new\)\./);
    assert.match(text, /Recent commits:\n- [0-9a-f]+ First commit/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pull requests with their CI and reviews; problems explained plainly", () => {
  assert.deepEqual(
    checksSummary([{ name: "test", conclusion: "SUCCESS" }, { name: "lint", conclusion: "FAILURE" }, { context: "deploy", state: "PENDING" }]),
    { passed: 1, failed: 1, pending: 1, failing: ["lint"] },
  );
  assert.equal(
    pullRequestsText([{ number: 12, title: "Footer", head: "f", base: "main", url: "https://github.com/o/r/pull/12", draft: false, review: "changes requested", checks: { passed: 2, failed: 1, pending: 0, failing: ["lint"] } }]),
    "- #12 Footer: f → main, CI failing (lint), changes requested. https://github.com/o/r/pull/12",
  );
  assert.equal(pullRequestsText([]), "No open pull requests.");
  assert.match(ghProblem(Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" })), /install it from https:\/\/cli\.github\.com, then run `gh auth login`/);
  assert.match(ghProblem(new Error("To get started with GitHub CLI, please run:  gh auth login")), /not signed in/);
  assert.match(
    reviewFixItem(12, { head: "f", title: "Footer", comments: [{ path: "src/a.ts", line: 4, author: "rev", body: "Use a const here" }, { author: "rev", body: "Add a test" }] }),
    /^- \[ \] Reported by the user: address the review comments on pull request #12 “Footer” \(branch f\): src\/a\.ts:4 \(rev\): Use a const here; general \(rev\): Add a test\./,
  );
});

function fakeService() {
  const root = mkdtempSync(join(tmpdir(), "cobble-gh-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  service.store.saveProfile("Owner", "");
  const team = service.store.createTeam("T", "Plan", root);
  service.store.set("activeTeamId", team.id);
  const calls: string[][] = [];
  const added: unknown[][] = [];
  (service as unknown as { addRoadmap: (...a: unknown[]) => Promise<object> }).addRoadmap = async (...args) => {
    added.push(args);
    return { commit: "c", added: args[1] };
  };
  return { root, service, team, calls, added };
}

test("open a pull request, fix its review comments and its CI, with the user's own gh", async () => {
  const f = fakeService();
  try {
    const gh: CommandRunner = async (args) => {
      f.calls.push(args);
      const [a, b] = args;
      if (a === "pr" && b === "create") return "Creating pull request\nhttps://github.com/o/r/pull/31\n";
      if (a === "pr" && b === "view" && args.includes("headRefName,title,reviews"))
        return JSON.stringify({ headRefName: "team/x", title: "Export", reviews: [{ author: { login: "ana" }, body: "Looks risky", state: "CHANGES_REQUESTED" }] });
      if (a === "pr" && b === "view") return JSON.stringify({ headRefName: "team/x" });
      if (a === "api") return JSON.stringify([{ path: "src/x.ts", line: 9, user: { login: "ana" }, body: "Handle the empty case" }]);
      if (a === "run" && b === "list") return JSON.stringify([{ databaseId: 77, conclusion: "failure", name: "CI", status: "completed" }]);
      if (a === "run" && b === "view")
        return "build\tTypecheck\t2026-11-21T10:00:00.000Z src/x.ts(9,3): error TS2532: Object is possibly 'undefined'.\n";
      throw new Error("unexpected " + args.join(" "));
    };
    const gitCalls: string[][] = [];
    const git: CommandRunner = async (args) => {
      gitCalls.push(args);
      if (args[0] === "rev-parse") return "cobble/autopilot\n";
      if (args[0] === "log") return "autopilot: done: Clean data export: writes files (run 609b631f)\nautopilot: done: Tidy logs: keeps 30 days (run 251d5b01)\n";
      return "";
    };
    f.service.ghRunner = gh;
    f.service.gitRunner = git;
    assert.equal(await f.service.openPullRequestFor(f.team.id, undefined, "main"), "Opened the pull request: https://github.com/o/r/pull/31");
    const create = f.calls.find((c) => c[1] === "create")!;
    assert.deepEqual(create.slice(0, 8), ["pr", "create", "--head", "cobble/autopilot", "--base", "main", "--title", "2 finished items from Cobble's team"]);
    assert.match(create[9]!, /Finished:\n- Clean data export\n- Tidy logs/);

    // Review comments are fixed in a run of their own, on the pull request's branch.
    const started: { goal: string; extras: Record<string, unknown> }[] = [];
    (f.service.agentTeam as unknown as { startRun: (...a: unknown[]) => Promise<object> }).startRun = async (_team, goal, _b, _p, extras) => {
      started.push({ goal: goal as string, extras: extras as Record<string, unknown> });
      return { id: "prfix-1", runBranch: "team/prfix-1" };
    };
    assert.match(await f.service.fixReviewComments(f.team.id, 31), /^The team is fixing 2 review comments on #31, on its own branch team\/x/);
    assert.deepEqual(gitCalls.find((c) => c[0] === "fetch"), ["fetch", "origin", "+refs/heads/team/x:refs/remotes/origin/team/x"]);
    assert.match(started[0]!.goal, /^Pull request fix: #31 \(team\/x\)\n\nReported by the user: address the review comments on pull request #31 .*src\/x\.ts:9 \(ana\): Handle the empty case; general \(ana\): Looks risky/s);
    assert.equal(started[0]!.extras.baseRef, "origin/team/x");
    assert.equal(f.added.length, 0, "not added to the build plan");
    assert.match(await f.service.pushPrFix(f.team.id, 31), /not finished yet/);
    const now = new Date().toISOString();
    f.service.teamStore.saveRun({ id: "prfix-1", teamId: f.team.id, state: "done", runBranch: "team/prfix-1", goal: started[0]!.goal, pendingNotes: [], createdAt: now, updatedAt: now } as never);
    assert.equal(f.service.announcePrFixes(f.team.id), 1);
    assert.equal(f.service.announcePrFixes(f.team.id), 0, "said once");
    assert.match(f.service.teamStore.projectChatMessages(f.team.id).at(-1)!.text, /fixes for pull request #31 are ready on team\/prfix-1\. Say “push the fixes to PR 31”/);
    assert.equal(await f.service.pushPrFix(f.team.id, 31), "Pushed the fixes to team/x; pull request #31 is updated.");
    assert.deepEqual(gitCalls.find((c) => c[0] === "push"), ["push", "origin", "team/prfix-1:refs/heads/team/x"], "never forced");

    const ci = await f.service.fixCi(f.team.id, 31);
    assert.match(ci, /^CI “CI” fails on team\/x here:\n- src\/x\.ts:9:3 — TS2532: Object is possibly 'undefined'\.\nI put the fix at the front of the build plan\.$/);

    f.service.ghRunner = async () => {
      throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
    };
    assert.match(await f.service.pullRequestsText(f.team.id), /GitHub needs the GitHub CLI/);
  } finally {
    await f.service.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("pushing a pull request's fixes is a chat command that is always confirmed", () => {
  const command = parseControlCommand("push the fixes to PR 31")!;
  assert.deepEqual(command, { kind: "push-pr-fix", number: 31 });
  assert.equal(needsConfirmation(command), true);
});
