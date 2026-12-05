import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { createRequest, requestEvents } from "../src/core/team/work-ledger";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "cobble-fixin-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  service.store.saveProfile("Owner", "");
  const team = service.store.createTeam("T", "Plan", root);
  service.store.set("activeTeamId", team.id);
  const request = createRequest(service.store.db, { teamId: team.id, messageId: "m1", kind: "bug", text: "pebble has no close button" });
  let status = "building";
  (service as unknown as { teamRequests: () => Promise<object[]> }).teamRequests = async () => [
    { id: request, messageId: "m1", kind: "bug", status, label: "", detail: "", itemText: "Reported by the user: Close floating Pebble — done when: x" },
  ];
  const added: unknown[][] = [];
  (service as unknown as { addRoadmap: (...a: unknown[]) => Promise<object> }).addRoadmap = async (...args) => {
    added.push(args);
    return { commit: "c", added: args[1] };
  };
  return { root, service, team, request, added, setStatus: (s: string) => (status = s) };
}

test("a fix is announced once when it reaches your app; 'still broken' puts it back first", async () => {
  const f = setup();
  try {
    assert.equal(await f.service.announceFixesIn(f.team.id), 0, "not before it is in the app");
    f.setStatus("in_app");
    assert.equal(await f.service.announceFixesIn(f.team.id), 1);
    assert.equal(await f.service.announceFixesIn(f.team.id), 0, "said once");
    assert.match(f.service.teamStore.projectChatMessages(f.team.id).at(-1)!.text, /^“Close floating Pebble” is in your app now\. Is it working\?/);
    const reply = await f.service.fixFeedback(f.team.id, "no, it is still not closing on the mini chat");
    assert.match(reply!, /put it back at the front of the build plan/);
    assert.deepEqual(f.added[0]![3], { front: true });
    assert.match((f.added[0]![1] as string[])[0]!, /^- \[ \] Reported by the user: Close floating Pebble is still not right after the fix\. The user says: no, it is still not closing on the mini chat — done when:/);
    assert.ok(requestEvents(f.service.store.db, f.request).includes("still broken"));
    assert.equal(await f.service.fixFeedback(f.team.id, "no"), null, "answered once");
  } finally {
    await f.service.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("'yes' confirms it, and other messages are left to the normal chat", async () => {
  const f = setup();
  try {
    f.setStatus("in_app");
    await f.service.announceFixesIn(f.team.id);
    assert.equal(await f.service.fixFeedback(f.team.id, "what is the build plan?"), null);
    assert.equal(await f.service.fixFeedback(f.team.id, "yes it works now"), "Great, marked as confirmed.");
    assert.ok(requestEvents(f.service.store.db, f.request).includes("confirmed"));
    assert.equal(f.added.length, 0);
  } finally {
    await f.service.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});
