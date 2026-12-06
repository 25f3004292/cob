import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CobbleService } from "../src/core/service";
import { UpdateButton } from "../src/renderer/team-chat";
import { SELF_UPDATE } from "../src/shared/edition";

// The public edition has no self-update, so these do not apply there.
const selfUpdateTest = SELF_UPDATE ? test : test.skip;

function repo() {
  const root = mkdtempSync(join(tmpdir(), "cobble-app-update-"));
  const git = (...args: string[]) =>
    execFileSync("git", [
      "-C",
      root,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.invalid",
      ...args,
    ])
      .toString()
      .trim();
  git("init", "-q", "-b", "claude/agent-team");
  writeFileSync(join(root, "a.txt"), "one\n");
  git("add", ".");
  git("commit", "-q", "-m", "start");
  const from = git("rev-parse", "HEAD");
  git("checkout", "-q", "-b", "cobble/autopilot");
  writeFileSync(join(root, "a.txt"), "two\n");
  git(
    "commit",
    "-q",
    "-am",
    "autopilot: done: Fix chat input clearing: the box empties at once (run 1234abcd)",
  );
  const to = git("rev-parse", "HEAD");
  git("checkout", "-q", "claude/agent-team");
  return { root, from, to, git };
}

selfUpdateTest("finished team work is brought into the app, rebuilt, and offered as a restart", async () => {
  const { root, from, to } = repo();
  const service = new CobbleService(":memory:", undefined, {
    screenCheck: async () => ({ screenshot: join(root, "screen.png") }),
  });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "goal", root);
    const builds: string[] = [];
    const opts = {
      teamId: team.id,
      appRoot: root,
      promote: async () => ({
        status: "promoted" as const,
        from,
        to,
        message: "",
      }),
      build: async (cwd: string) => {
        builds.push(cwd);
        return { passed: true, output: "" };
      },
    };
    assert.equal(service.appUpdate(team.id), null);
    assert.equal(await service.updateAppTick(opts), "ready");
    assert.deepEqual(builds, [root]);
    const ready = service.appUpdate(team.id)!;
    assert.equal(ready.commit, to);
    assert.deepEqual(ready.items, ["Fix chat input clearing"]);
    const said = service.teamStore.projectChatMessages(team.id).at(-1)!.text;
    assert.match(said, /new version of Cobble is ready/);
    assert.match(said, /- Fix chat input clearing/);
    assert.match(said, /Restart to update/);
    // The same work is not tried twice; the new version hides the button.
    assert.equal(await service.updateAppTick(opts), "already tried");
    assert.equal(service.appUpdate(team.id, to), null);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

selfUpdateTest("app updates: nothing new, another project, failed checks and failed builds", async () => {
  const { root, from, to, git } = repo();
  const service = new CobbleService(":memory:", undefined, {
    screenCheck: async () => ({ screenshot: join(root, "screen.png") }),
  });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "goal", root);
    let promoted = 0;
    const promote = async () => {
      promoted++;
      return { status: "promoted" as const, from, to, message: "" };
    };
    // A project that is not this app: its branch moves, nothing is rebuilt.
    assert.equal(
      await service.updateAppTick({
        teamId: team.id,
        appRoot: join(root, "elsewhere"),
        promote,
      }),
      "promoted",
    );
    assert.equal(service.appUpdate(team.id), null);
    // Checks that fail leave the app as it is.
    git("commit", "-q", "--allow-empty", "-m", "local");
    git("checkout", "-q", "cobble/autopilot");
    git("merge", "-q", "claude/agent-team", "-m", "m");
    git("checkout", "-q", "claude/agent-team");
    assert.equal(
      await service.updateAppTick({
        teamId: team.id,
        appRoot: root,
        promote: async () => ({ status: "failed" as const, message: "tests" }),
      }),
      "failed",
    );
    assert.equal(service.appUpdate(team.id), null);
    // A build that fails says so and offers nothing.
    git("checkout", "-q", "cobble/autopilot");
    git("commit", "-q", "--allow-empty", "-m", "more");
    git("checkout", "-q", "claude/agent-team");
    assert.equal(
      await service.updateAppTick({
        teamId: team.id,
        appRoot: root,
        promote,
        build: async () => ({ passed: false, output: "vite error" }),
      }),
      "build failed",
    );
    assert.equal(service.appUpdate(team.id), null);
    assert.match(
      service.teamStore.projectChatMessages(team.id).at(-1)!.text,
      /rebuilding the app failed[\s\S]*vite error/,
    );
    // Up to date: nothing happens.
    git("merge", "-q", "--ff-only", "cobble/autopilot");
    const before = promoted;
    assert.equal(
      await service.updateAppTick({ teamId: team.id, appRoot: root, promote }),
      "up to date",
    );
    assert.equal(promoted, before);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

selfUpdateTest("the restart button lists what is new", () => {
  const html = renderToStaticMarkup(
    React.createElement(UpdateButton, {
      items: ["Fix chat input clearing", "Close Pebble"],
      onRestart: () => {},
    }),
  );
  assert.match(html, /Restart to update/);
  assert.match(html, /New: Fix chat input clearing; Close Pebble/);
});
