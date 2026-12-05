import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { addNotification, groupNotifications, listNotifications, markRead, notificationKind, unreadCount } from "../src/core/notifications";
import { NotificationList } from "../src/renderer/notification-bell";
import { CobbleService } from "../src/core/service";

test("what Cobble says is sorted into kinds", () => {
  assert.equal(notificationKind("The planner (claude) needs you to sign in: run claude auth login"), "sign-in");
  assert.equal(notificationKind("Local stage failed for abc1234:\n- /checkout answered 500"), "stage");
  assert.equal(notificationKind("What's new in this version (2e0c54b):\n- Agent health"), "upgrade");
  assert.equal(notificationKind("“Chat scroll” is now in the app."), "fix-in");
  assert.equal(notificationKind("The fixes are in: chat scroll"), "fix-in");
  assert.equal(notificationKind("Codex reached its usage limit. Shall I make Gemini the planner too, so work continues now? Or tell me what to do instead."), "question");
  assert.equal(notificationKind("“The upgrade loop” clashed with newer work and could not be resolved automatically"), "failed");
  assert.equal(notificationKind("A new version of Cobble is ready with the team's finished work. Press **Restart to update**"), "finished");
  assert.equal(notificationKind("Next up: • UI: research page"), null);
  assert.equal(notificationKind("Research round failed: Gemini is at its usage limit. The topic stays queued."), null, "routine research retries are not a problem to report");
});

test("notifications are grouped by kind, deduplicated and marked read", () => {
  const db = new DatabaseSync(":memory:");
  const at = (m: number) => new Date(Date.parse("2026-11-25T10:00:00Z") + m * 60_000).toISOString();
  addNotification(db, { teamId: "t", kind: "finished", text: "Run done", createdAt: at(0) });
  addNotification(db, { teamId: "t", kind: "sign-in", text: "Claude is signed out", createdAt: at(1) });
  assert.equal(addNotification(db, { teamId: "t", kind: "sign-in", text: "Claude is signed out", createdAt: at(5) }), null, "the same line within 10 minutes is one notification");
  addNotification(db, { teamId: "t", kind: "sign-in", text: "Claude is signed out", createdAt: at(20) });
  addNotification(db, { teamId: "t", kind: "stage", text: "Local stage failed", createdAt: at(21) });
  addNotification(db, { teamId: "other", kind: "stage", text: "elsewhere", createdAt: at(21) });
  const groups = groupNotifications(listNotifications(db, "t"));
  assert.deepEqual(groups.map((g) => [g.kind, g.items.length, g.unread]), [["sign-in", 2, 2], ["stage", 1, 1], ["finished", 1, 1]], "needs-you kinds first");
  assert.equal(unreadCount(db, "t"), 4);
  assert.equal(markRead(db, "t", { kind: "sign-in" }), 2);
  const stage = listNotifications(db, "t").find((n) => n.kind === "stage")!;
  assert.equal(markRead(db, "t", { ids: [stage.id] }), 1);
  assert.equal(unreadCount(db, "t"), 1);
  assert.equal(markRead(db, "t"), 1);
  assert.equal(unreadCount(db, "t"), 0);
  assert.equal(unreadCount(db, "other"), 1, "each project has its own");
});

test("the bell lists groups with their unread counts and read buttons", () => {
  const now = "2026-11-25T10:00:00Z";
  const html = renderToStaticMarkup(
    React.createElement(NotificationList, {
      data: {
        unread: 1,
        groups: [
          { kind: "sign-in", label: "Sign-ins", unread: 1, items: [{ id: "a", teamId: "t", kind: "sign-in", text: "Claude is signed out", createdAt: now }] },
          { kind: "finished", label: "Finished", unread: 0, items: [{ id: "b", teamId: "t", kind: "finished", text: "Run done", createdAt: now, readAt: now }] },
        ],
      },
      onRead: () => undefined,
    }),
  );
  assert.match(html, /<strong>1 new<\/strong><button type="button">Mark all read<\/button>/);
  assert.match(html, /Sign-ins<span class="notifications-count">1<\/span><button type="button">Mark read<\/button>/);
  assert.match(html, /class="is-unread"[^>]*>.*Claude is signed out/);
  assert.match(html, /class="is-read"[^>]*>.*Run done/);
  assert.match(renderToStaticMarkup(React.createElement(NotificationList, { data: { unread: 0, groups: [] }, onRead: () => undefined })), /Nothing yet/);
});

test("Cobble's chat lines become notifications, and reach the phone when phone alerts are on", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-notifications-"));
  const posts: { url: string; body: string }[] = [];
  const fakeFetch = (async (url: string, init?: { body?: string }) => {
    posts.push({ url: String(url), body: String(init?.body ?? "") });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {}, fetch: fakeFetch } as never);
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.teamStore.projectChat(team.id, { author: "cobble", kind: "message", text: "Local stage failed for abc1234:\n- / answered 500" });
    service.teamStore.projectChat(team.id, { author: "user", kind: "message", text: "Claude is signed out?" });
    service.teamStore.projectChat(team.id, { author: "cobble", kind: "message", text: "Next up: • nothing" });
    let n = service.notifications(team.id);
    assert.equal(n.unread, 1, "only Cobble's lines that need you or finished");
    assert.deepEqual(n.groups.map((g) => g.kind), ["stage"]);
    assert.equal(posts.length, 0, "phone alerts off: nothing sent");
    service.store.set("teamPhoneNotify", { enabled: true, server: "https://ntfy.example", topic: "cobble-test-topic" });
    service.teamStore.projectChat(team.id, { author: "cobble", kind: "message", text: "Claude needs you to sign in again." });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(posts.length, 1);
    assert.match(posts[0]!.url, /ntfy\.example/);
    assert.match(posts[0]!.body, /sign in again/);
    n = service.markNotificationsRead({}, team.id);
    assert.equal(n.unread, 0);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
