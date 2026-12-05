import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";

const fake = (id: "claude" | "codex" | "gemini") => ({ id, detect: async () => ({ agent: id, installed: true }), run: async () => ({ exitCode: 0, durationMs: 1, finalText: "" }) });

test("a signed-out planner is replaced at run start, and gets its roles back when it signs in", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-roles-avail-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: { claude: fake("claude"), codex: fake("codex"), gemini: fake("gemini") } });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.setTeamRole("planner", "claude");
    service.setTeamRole("reviewer", "claude");
    service.setTeamRole("coder", "codex");
    service.store.set(`teamLimitFallback:${team.id}`, "codex");
    service.signedOut.add("claude");
    await assert.rejects(service.startTeamRun("Build it"), () => true);
    const roles = service.teamStore.roles(team.id);
    assert.equal(roles.planner, "codex", "moved at run start");
    assert.equal(roles.reviewer, "codex");
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /^Claude is signed out, so Codex is the planner, reviewer for now; Claude takes them back when it is available\.$/);
    assert.deepEqual(service.rolesByAvailability(team.id), { moved: [], returned: [] }, "nothing more to do while it is away");
    service.signedOut.delete("claude");
    assert.deepEqual(service.rolesByAvailability(team.id).returned.sort(), ["planner", "reviewer"]);
    assert.equal(service.teamStore.roles(team.id).planner, "claude");
    assert.equal(service.teamStore.roles(team.id).coder, "codex", "roles it never had are untouched");
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /^Claude is available again, so it is the planner, reviewer again\.$/);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a role the user changed meanwhile is not taken back, and nothing moves when no agent is free", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-roles-avail-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: { claude: fake("claude"), codex: fake("codex") } });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.setTeamRole("planner", "claude");
    service.signedOut.add("claude");
    service.signedOut.add("codex");
    (service as unknown as { lastDetection: unknown }).lastDetection = [{ agent: "claude", installed: true }, { agent: "codex", installed: true }];
    assert.deepEqual(service.rolesByAvailability(team.id), { moved: [], returned: [] });
    assert.equal(service.teamStore.roles(team.id).planner, "claude");
    service.signedOut.delete("codex");
    assert.deepEqual(service.rolesByAvailability(team.id).moved, ["planner"]);
    service.setTeamRole("planner", "gemini" as never);
    service.signedOut.delete("claude");
    assert.deepEqual(service.rolesByAvailability(team.id).returned, [], "the user's own choice stays");
    assert.equal(service.teamStore.roles(team.id).planner, "gemini");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
