import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitBatch, TipCache } from "../src/core/git-batch";
import { CobbleService } from "../src/core/service";

function repo() {
  const root = mkdtempSync(join(tmpdir(), "cobble-git-batch-"));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs", "BACKLOG.md"), "- [ ] One\n");
  git("add", ".");
  git("commit", "-qm", "one");
  git("branch", "cobble/autopilot");
  return { root, git };
}

test("one long-lived reader serves file reads and branch tips", async () => {
  const { root, git } = repo();
  const batch = new GitBatch(root);
  try {
    assert.equal(await batch.show("cobble/autopilot", "docs/BACKLOG.md"), "- [ ] One\n");
    assert.equal(await batch.tip("cobble/autopilot"), git("rev-parse", "cobble/autopilot"));
    assert.equal(await batch.show("cobble/autopilot", "missing.md"), null, "a missing file is null, not an error");
    assert.equal(await batch.tip("no-such-branch"), null);
    // Many reads at once, all answered in order by the same process.
    const reads = await Promise.all(Array.from({ length: 20 }, () => batch.show("main", "docs/BACKLOG.md")));
    assert.ok(reads.every((r) => r === "- [ ] One\n"));
    assert.equal(batch.starts, 1, "a single git process for all of them");
    await assert.rejects(batch.read("a\nb"), /one line/);
  } finally {
    await batch.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an idle reader stops its git process and starts again when needed", async () => {
  const { root } = repo();
  const batch = new GitBatch(root, "git", 150);
  try {
    assert.equal(await batch.show("main", "docs/BACKLOG.md"), "- [ ] One\n");
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(await batch.show("main", "docs/BACKLOG.md"), "- [ ] One\n");
    assert.equal(batch.starts, 2, "stopped while idle, started again for the next read");
  } finally {
    await batch.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("caches are refreshed when a branch moves, and only then", async () => {
  const { root, git } = repo();
  const batch = new GitBatch(root);
  const cache = new TipCache<string>();
  try {
    const compute = async (tip: string | null) => `computed at ${tip?.slice(0, 7)}`;
    const first = await cache.get(batch, "cobble/autopilot", compute);
    assert.equal(await cache.get(batch, "cobble/autopilot", compute), first);
    assert.equal(cache.computed, 1, "served from the cache while the branch stays put");
    git("checkout", "-q", "cobble/autopilot");
    writeFileSync(join(root, "docs", "BACKLOG.md"), "- [x] One\n");
    git("commit", "-qam", "two");
    const second = await cache.get(batch, "cobble/autopilot", compute);
    assert.notEqual(second, first);
    assert.equal(cache.computed, 2, "worked out again after the branch moved");
    assert.equal(await batch.show("cobble/autopilot", "docs/BACKLOG.md"), "- [x] One\n", "the reader sees new commits");
    assert.equal(batch.starts, 1);
  } finally {
    await batch.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the plan is read through the batch reader when the team worktree is not there", async () => {
  const { root } = repo();
  const service = new CobbleService(join(root, ".c.sqlite"), undefined, { teamWorktreeRoot: join(root, ".trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const plan = await (service as unknown as { planBacklog: (id: string) => Promise<{ text: string; source: string }> }).planBacklog(team.id);
    assert.deepEqual(plan, { text: "- [ ] One\n", source: "cobble/autopilot" });
    assert.equal(service.gitBatch(root).starts, 1);
    await (service as unknown as { planBacklog: (id: string) => Promise<unknown> }).planBacklog(team.id);
    assert.equal(service.gitBatch(root).starts, 1, "no new git process for the second read");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
