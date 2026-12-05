import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { finishedItems, itemName, notesText, releaseNotes, whatsNewPageText } from "../src/core/whats-new";
import { parseControlCommand } from "../src/core/team/control-commands";

const before = [
  "# Plan",
  "- [x] Git panel: a Git screen — done when: tested",
  "- [ ] Local test stage: Cobble hosts the project — done when: tested",
  "- [m] (Claude is building this) Flaky tests handled: retried once — done when: x",
].join("\n");
const after = [
  "# Plan",
  "- [x] Git panel: a Git screen — done when: tested",
  "- [x] (built by Claude) Local test stage: Cobble hosts the project — done when: tested",
  "- [x] (built by Claude) Flaky tests handled: retried once — done when: x",
  "- [x] Proposed by research: Cache the plan reader -- done when: faster",
].join("\n");

test("release notes are made from the plan items finished between two versions", () => {
  assert.equal(itemName("- [x] (merged by Claude) Upgrade loop: research → proposal — done when: y"), "Upgrade loop");
  assert.deepEqual(finishedItems(before), ["Git panel"]);
  assert.deepEqual(releaseNotes(before, after), ["Local test stage", "Flaky tests handled", "Cache the plan reader"]);
  assert.match(notesText({ commit: "abcdef123", previous: "x", at: "2026-11-25T00:00:00Z", items: ["Local test stage"] }), /^What's new in this version \(abcdef1\):\n- Local test stage$/);
  assert.match(notesText({ commit: "abcdef123", previous: "x", at: "", items: [] }), /fixes and small changes/);
});

test("notes are shown once after a restart on a new version, and listed on the page", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-whats-new-"));
  const repo = join(root, "app");
  mkdirSync(join(repo, "docs"), { recursive: true });
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(repo, "docs", "BACKLOG.md"), before);
  git("add", ".");
  git("commit", "-qm", "v1");
  const v1 = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "docs", "BACKLOG.md"), after);
  git("commit", "-qam", "v2");
  const v2 = git("rev-parse", "HEAD");
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    assert.equal(await service.whatsNewOnStart(repo, v1), null, "the first start only remembers the version");
    assert.equal(await service.whatsNewOnStart(repo, v1), null, "same version: nothing to show");
    const version = await service.whatsNewOnStart(repo, v2);
    assert.deepEqual(version?.items, ["Local test stage", "Flaky tests handled", "Cache the plan reader"]);
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /^What's new in this version \(\w{7}\):\n- Local test stage\n- Flaky tests handled\n- Cache the plan reader$/);
    const chatCount = service.teamStore.projectChatMessages(team.id).length;
    assert.equal(await service.whatsNewOnStart(repo, v2), null, "shown once");
    assert.equal(service.teamStore.projectChatMessages(team.id).length, chatCount);
    assert.equal(service.whatsNewVersions().length, 1);
    assert.match(whatsNewPageText(service.whatsNewVersions()), /- Local test stage\n- Flaky tests handled/);
    assert.deepEqual(parseControlCommand("what's new?"), { kind: "whats-new" });
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
