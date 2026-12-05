import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { CobbleService } from "../src/core/service";
import { ghProblem, overviewText, pullRequestsText } from "../src/core/git-hub";
import { cleanText } from "../src/core/team/clean-data";
import type { DesktopApi } from "../src/shared/types";

test("structured Git and PR data preserve helper shapes and explicitly selected workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-git-panel-"));
  const service = new CobbleService(join(root, "db.sqlite"), undefined, { teamAdapters: {}, teamWorktreeRoot: join(root, "trees") });
  try {
    service.store.saveProfile("Owner", "");
    const active = service.store.createTeam("Active", "Plan", root);
    const selected = service.store.createTeam("Selected", "Plan", join(root, "selected"));
    service.store.set("activeTeamId", active.id);
    const paths: string[] = [];
    service.gitRunner = async (args, cwd) => {
      paths.push(cwd);
      if (args[0] === "rev-parse") return args.includes("@{u}") ? "origin/feature" : "feature";
      if (args[0] === "rev-list") return "2 3";
      if (args[0] === "status") return "M  staged\n M unstaged\n?? new\n";
      if (args[0] === "log") return "abc123\tChange\t1 hour ago\n";
      return "feature\nmain\n";
    };
    service.ghRunner = async (_args, cwd) => {
      paths.push(cwd);
      return JSON.stringify([{ number: 7, title: "Change", headRefName: "feature", baseRefName: "main", url: "https://github.com/o/r/pull/7", isDraft: true, reviewDecision: "CHANGES_REQUESTED", statusCheckRollup: [{ name: "lint", conclusion: "FAILURE" }, { name: "test", conclusion: "SUCCESS" }, { name: "build", status: "IN_PROGRESS" }] }]);
    };
    const git = await service.teamGit(selected.id);
    assert.deepEqual(git, { ok: true, overview: { branch: "feature", upstream: "origin/feature", ahead: 3, behind: 2, changed: { staged: 1, unstaged: 1, untracked: 1 }, changedFiles: ["staged", "unstaged", "new"], commits: [{ sha: "abc123", subject: "Change", when: "1 hour ago" }], branches: ["feature", "main"] } });
    const prs = await service.teamPullRequests(selected.id);
    assert.deepEqual(prs, { ok: true, pullRequests: [{ number: 7, title: "Change", head: "feature", base: "main", url: "https://github.com/o/r/pull/7", draft: true, review: "changes requested", checks: { passed: 1, failed: 1, pending: 1, failing: ["lint"] } }] });
    assert.equal(await service.gitInfo(selected.id), overviewText(git.ok ? git.overview : assert.fail()));
    assert.equal(await service.pullRequestsText(selected.id), pullRequestsText(prs.ok ? prs.pullRequests : assert.fail()));
    assert.ok(paths.every((path) => path === selected.workspace));
    service.gitRunner = async () => { throw new Error("not a git repository"); };
    assert.deepEqual(await service.teamGit(selected.id), { ok: false, error: "This project is not a Git repository yet." });
    for (const message of ["spawn gh ENOENT", "please run gh auth login", "failure token=private-value"]) {
      service.ghRunner = async () => { throw new Error(message); };
      assert.deepEqual(await service.teamPullRequests(selected.id), { ok: false, error: cleanText(ghProblem(new Error(message))) });
    }
    service.gitRunner = async () => { throw new Error("failure password=private-value"); };
    const problem = await service.teamGit(selected.id);
    assert.ok(!problem.ok && !problem.error.includes("private-value"));
    assert.equal((await service.teamGit("missing")).ok, false);
    assert.equal((await service.teamPullRequests("missing")).ok, false);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});

test("all five preload methods forward the explicit team and inputs", async () => {
  const calls: unknown[][] = [];
  let api!: DesktopApi;
  runInNewContext(ts.transpileModule(readFileSync("src/main/preload.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    exports: {}, require: () => ({ contextBridge: { exposeInMainWorld: (_: string, value: DesktopApi) => { api = value; } }, ipcRenderer: { invoke: async (...args: unknown[]) => { calls.push(args); } } }),
  });
  const input = { head: "feature", base: "main", confirmed: true as const };
  await api.teamGit!("selected"); await api.teamPullRequests!("selected");
  await api.teamFixCi!("selected", 7); await api.teamFixReviewComments!("selected", 7);
  await api.teamOpenPullRequest!("selected", input);
  assert.deepEqual(calls, [["cobble:team-git", "selected"], ["cobble:team-pull-requests", "selected"], ["cobble:team-fix-ci", "selected", 7], ["cobble:team-fix-review-comments", "selected", 7], ["cobble:team-open-pull-request", "selected", input]]);
});

test("main Git handlers validate before mutations and route only to the requested team", async () => {
  const main = readFileSync("src/main/main.ts", "utf8");
  const source = main.slice(main.indexOf("      // Git panel requests"), main.indexOf('      handle("team-chat",'));
  const handlers = new Map<string, (...args: unknown[]) => any>();
  const calls: unknown[][] = [];
  const service: Record<string, unknown> = { store: { team: (id: string) => id === "selected" || id === "active" } };
  for (const name of ["teamGit", "teamPullRequests", "fixCi", "fixReviewComments", "openPullRequestFor"])
    service[name] = async (...args: unknown[]) => { calls.push([name, ...args]); return "token=private-value"; };
  runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
    handle: (name: string, fn: (...args: unknown[]) => any) => handlers.set(name, fn), service, cleanGitText: cleanText,
    text: (value: unknown, max: number) => { if (typeof value !== "string" || value.length > max) throw new Error("Invalid team request"); return value; },
  });
  const invoke = (name: string, ...args: unknown[]) => handlers.get(name)!(null, ...args);
  for (const name of handlers.keys()) for (const id of [undefined, null, "", "missing", 42])
    assert.throws(() => invoke(name, id, 7));
  for (const name of ["team-fix-ci", "team-fix-review-comments"]) {
    for (const number of [undefined, "7", 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => invoke(name, "selected", number));
  }
  for (const input of [undefined, null, {}, { head: "feature" }, { head: "feature", confirmed: false }, { head: "feature", confirmed: "true" }, { head: "--help", confirmed: true }, { head: "feature", base: "main..bad", confirmed: true }, { head: "a.lock", confirmed: true }])
    assert.throws(() => invoke("team-open-pull-request", "selected", input));
  assert.equal(calls.length, 0);
  await invoke("team-git", "selected"); await invoke("team-pull-requests", "selected");
  assert.equal(await invoke("team-fix-ci", "selected", 7), "token=[redacted]");
  await invoke("team-fix-review-comments", "selected", 7);
  await invoke("team-open-pull-request", "selected", { head: "feature", base: "main", confirmed: true });
  assert.deepEqual(calls, [["teamGit", "selected"], ["teamPullRequests", "selected"], ["fixCi", "selected", 7], ["fixReviewComments", "selected", 7], ["openPullRequestFor", "selected", "feature", "main"]]);
  service.fixCi = async () => { throw new Error("password=private-value"); };
  await assert.rejects(() => invoke("team-fix-ci", "selected", 7), /password=\[redacted\]/);
});
