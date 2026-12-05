import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pushToRepo, validRepoUrl, validBranchName } from "../src/core/team/repo-push";
import { parseControlCommand } from "../src/core/team/control-commands";

function repos() {
  const root = mkdtempSync(join(tmpdir(), "cobble-push-"));
  const work = join(root, "work");
  const remote = join(root, "remote.git");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", "-b", "feature", work]);
  git(work, "config", "user.name", "t");
  git(work, "config", "user.email", "t@t.invalid");
  writeFileSync(join(work, "app.ts"), "export const x = 1;\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "first");
  return {
    root,
    work,
    remote,
    git,
    done: () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        /* Windows locks */
      }
    },
  };
}
const local = () => true;

test("push the code: sends the current branch, never forces, keeps other work safe", async () => {
  const r = repos();
  try {
    const ok = await pushToRepo({ repo: r.work, url: r.remote, urlCheck: local });
    assert.equal(ok.ok, true, ok.message);
    assert.match(ok.message, /Pushed feature to .* \(branch feature\)\./);
    assert.equal(r.git(r.remote, "rev-parse", "feature"), r.git(r.work, "rev-parse", "HEAD"));
    const named = await pushToRepo({ repo: r.work, url: r.remote, target: "dev", urlCheck: local });
    assert.equal(named.ok, true);
    assert.equal(r.git(r.remote, "rev-parse", "dev"), r.git(r.work, "rev-parse", "HEAD"));
    // The other repository moved on: no force push, a plain explanation.
    r.git(r.work, "commit", "-q", "--amend", "-m", "rewritten");
    const before = r.git(r.remote, "rev-parse", "feature");
    const refused = await pushToRepo({ repo: r.work, url: r.remote, urlCheck: local });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /already has different work on feature\. Push to a new branch instead/);
    assert.equal(r.git(r.remote, "rev-parse", "feature"), before, "nothing was overwritten");
  } finally {
    r.done();
  }
});

test("push the code: refuses when a tracked file holds a key", async () => {
  const r = repos();
  try {
    writeFileSync(join(r.work, "config.ts"), `export const key = "sk-ant-${"a".repeat(30)}";\n`);
    r.git(r.work, "add", ".");
    r.git(r.work, "commit", "-qm", "oops");
    const result = await pushToRepo({ repo: r.work, url: r.remote, urlCheck: local });
    assert.equal(result.ok, false);
    assert.match(result.message, /Not pushed: a file looks like it holds a key or password \(config\.ts\)/);
    assert.throws(() => r.git(r.remote, "rev-parse", "feature"), "nothing reached the other repository");
  } finally {
    r.done();
  }
});

test("push links, branch names and chat wording", async () => {
  assert.ok(validRepoUrl("https://github.com/controlledai9-stack/cob"));
  assert.ok(validRepoUrl("https://github.com/owner/repo.git"));
  assert.ok(validRepoUrl("git@github.com:owner/repo.git"));
  assert.ok(!validRepoUrl("https://user:token@github.com/owner/repo"), "no passwords in links");
  assert.ok(!validRepoUrl("file:///C:/secret"));
  assert.ok(!validRepoUrl("--upload-pack=evil"));
  assert.ok(validBranchName("cobble-sync"));
  assert.ok(!validBranchName("-f"));
  assert.ok(!validBranchName("a..b"));
  assert.deepEqual(parseControlCommand("push the code to https://github.com/me/app"), { kind: "push", url: "https://github.com/me/app" });
  assert.deepEqual(parseControlCommand("hey cobble, put all the work in the repo https://github.com/me/app on branch dev."), { kind: "push", url: "https://github.com/me/app", branch: "dev" });
  assert.deepEqual(parseControlCommand("Upload everything into git@github.com:me/app.git"), { kind: "push", url: "git@github.com:me/app.git" });
  assert.equal(parseControlCommand("what's in https://github.com/me/app?"), null, "questions about a link still go to Cobble");
});
