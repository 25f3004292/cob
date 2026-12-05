import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CobbleService } from "../src/core/service";
import {
  MessageScreenshot,
  ScreenshotPreview,
} from "../src/renderer/message-screenshot";
import { ModalShell } from "../src/renderer/modal-shell";
import { TeamChat, UpdateButton } from "../src/renderer/team-chat";
import type { TeamChatMessage } from "../src/shared/types";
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

for (const passes of [true, false])
  test(`screen check ${passes ? "passes" : "fails"} after rebuild and gates readiness`, async () => {
    const { root, from, to } = repo();
    let built = false;
    let checked = false;
    const screenshot = join(root, "screens", to + ".png");
    const service: CobbleService = new CobbleService(
      join(root, "data", "cobble.sqlite"),
      undefined,
      {
        screenCheck: async (input) => {
          assert.equal(built, true);
          assert.equal(service.appUpdate(team.id), null);
          assert.equal(input.commit, to);
          assert.equal(input.dataFolder, join(root, "data"));
          checked = true;
          if (!passes) throw new Error("did not load");
          return { screenshot };
        },
      },
    );
    let team: ReturnType<typeof service.store.createTeam>;
    try {
      service.store.saveProfile("Owner", "");
      team = service.store.createTeam("T", "goal", root);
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
          built = true;
          builds.push(cwd);
          return { passed: true, output: "" };
        },
      };
      assert.equal(service.appUpdate(team.id), null);
      service.store.set(`teamAppUpdate:${team.id}`, {
        commit: from,
        at: "old",
        items: [],
      });
      // Stale readiness from an earlier version is visible before the tick.
      assert.notEqual(service.appUpdate(team.id), null);
      assert.equal(
        await service.updateAppTick(opts),
        passes ? "ready" : "screen check failed",
      );
      assert.equal(checked, true);
      const message = service.teamStore.projectChatMessages(team.id).at(-1)!;
      if (!passes) {
        assert.equal(service.appUpdate(team.id), null);
        assert.equal(message.screenshot, undefined);
        assert.match(message.text, /new version did not open/);
        assert.doesNotMatch(message.text, /Restart|ready/);
        return;
      }
      assert.equal(message.screenshot, screenshot);
      const serialized = JSON.parse(
        JSON.stringify(service.teamProjectChat()),
      ).at(-1);
      assert.equal(serialized.screenshot, screenshot);
      assert.match(
        renderToStaticMarkup(
          React.createElement(MessageScreenshot, { message: serialized }),
        ),
        /alt="App screenshot"/,
      );
      const persisted = service.store.db
        .prepare(
          "SELECT data FROM team_project_chat WHERE team_id=? ORDER BY seq DESC LIMIT 1",
        )
        .get(team.id) as { data: string };
      assert.equal(JSON.parse(persisted.data).screenshot, screenshot);
      assert.deepEqual(builds, [root]);
      const ready = service.appUpdate(team.id)!;
      assert.equal(ready.commit, to);
      let restarted = false;
      const button = UpdateButton({
        items: ready.items,
        onRestart: () => {
          restarted = true;
        },
      });
      button.props.onClick();
      assert.equal(restarted, true);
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

test("screen check does not run when the rebuild fails", async () => {
  const { root, from, to } = repo();
  let checked = false;
  const service = new CobbleService(
    join(root, "data", "cobble.sqlite"),
    undefined,
    {
      screenCheck: async () => {
        checked = true;
        return { screenshot: join(root, "screens", to + ".png") };
      },
    },
  );
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "goal", root);
    assert.equal(
      await service.updateAppTick({
        teamId: team.id,
        appRoot: root,
        promote: async () => ({
          status: "promoted" as const,
          from,
          to,
          message: "",
        }),
        build: async () => ({ passed: false, output: "vite error" }),
      }),
      "build failed",
    );
    assert.equal(checked, false);
    assert.equal(service.appUpdate(team.id), null);
    const message = service.teamStore.projectChatMessages(team.id).at(-1)!;
    assert.equal(message.screenshot, undefined);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("native screenshot button opens an accessible enlarged modal and close callback closes it", () => {
  let open = false;
  const props = {
    screenshot: "/tmp/screen.png",
    onOpen: () => {
      open = true;
    },
    onClose: () => {
      open = false;
    },
  };
  const closed = ScreenshotPreview({ ...props, open });
  const button = closed.props.children[0];
  assert.equal(button.type, "button");
  assert.equal(button.props["aria-haspopup"], "dialog");
  assert.match(renderToStaticMarkup(closed), /<img[^>]*alt="App screenshot"/);
  assert.doesNotMatch(renderToStaticMarkup(closed), /role="dialog"/);
  button.props.onClick();
  assert.equal(open, true);
  const enlarged = ScreenshotPreview({ ...props, open });
  const modal = enlarged.props.children[1];
  assert.equal(modal.type, ModalShell);
  const html = renderToStaticMarkup(enlarged);
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /alt="Enlarged app screenshot"/);
  assert.match(html, /aria-label="Close App screenshot"/);
  modal.props.onClose();
  assert.equal(open, false);
  assert.doesNotMatch(
    renderToStaticMarkup(ScreenshotPreview({ ...props, open })),
    /role="dialog"/,
  );
});

test("actual chat renders optional top-level screenshot and preserves plain messages", () => {
  const message: TeamChatMessage & { screenshot?: string } = {
    id: "update",
    runId: "",
    author: "cobble",
    kind: "message",
    text: "New version is ready",
    createdAt: "2026-11-21T00:00:00Z",
    screenshot: "/tmp/screen.png",
  };
  const render = () =>
    renderToStaticMarkup(
      React.createElement(TeamChat, {
        api: {
          teamChat: async () => [],
          sendTeamChat: async () => ({ runId: null, started: false }),
        },
        snapshot: null,
        pending: false,
        canStart: true,
        canChat: true,
        chatHint: "",
        startHint: "",
        startProposal: async () => {},
        start: async () => {},
        command: () => {},
        onChanged: () => {},
        initialMessages: [message],
      }),
    );
  assert.match(render(), /alt="App screenshot"/);
  assert.match(render(), /New version is ready/);
  delete message.screenshot;
  assert.doesNotMatch(render(), /message-screenshot-button/);
  assert.match(render(), /New version is ready/);
  assert.equal(
    renderToStaticMarkup(React.createElement(MessageScreenshot, { message })),
    "",
  );
});
