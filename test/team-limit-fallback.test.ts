import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { describeControlCommand, parseControlCommand } from "../src/core/team/control-commands";
import type { AgentAdapter } from "../src/core/team/adapters";

const fake = (id: "claude" | "codex"): AgentAdapter => ({
  id,
  detect: async () => ({ agent: id, installed: true }),
  run: async () => ({ exitCode: 0, durationMs: 1, finalText: "" }),
});

test("a standing rule for usage limits, in plain words", () => {
  assert.deepEqual(parseControlCommand("when codex runs out, use claude"), { kind: "limit-fallback", to: "claude" });
  assert.deepEqual(parseControlCommand("If an agent hits its limit switch to gemini"), { kind: "limit-fallback", to: "gemini" });
  assert.deepEqual(parseControlCommand("from now on when codex is out of usage use the local model"), { kind: "limit-fallback", to: "free" });
  assert.deepEqual(parseControlCommand("when an agent runs out, ask me"), { kind: "limit-fallback", to: null });
  assert.equal(describeControlCommand({ kind: "limit-fallback", to: "claude" }), "When an agent runs out of usage, use Claude");
});

test("with the rule, a real limit switches roles at once and they switch back after the reset", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-limit-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: { claude: fake("claude"), codex: fake("codex") } });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.setTeamRole("planner", "claude");
    service.setTeamRole("coder", "codex");
    service.setTeamRole("generator", "codex");
    const ask = (service as unknown as { askAboutLimit: (t: string, a: string, r?: string) => void }).askAboutLimit.bind(service);
    // Without a rule nobody may be around to answer: the best available agent takes over by itself.
    ask(team.id, "codex", "2026-11-21T02:50:00.000Z");
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /Claude is now the coder and generator, so work carries on/);
    assert.doesNotMatch(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /Shall I|As you asked/);
    assert.equal(service.teamStore.roles(team.id).coder, "claude");
    assert.equal(service.switchBackAfterLimit(team.id, Date.parse("2026-11-21T03:00:00.000Z")), true);
    assert.equal(service.teamStore.roles(team.id).coder, "codex");
    // With the rule it switches by itself.
    const reply = await service.teamControl("when codex runs out, use claude");
    assert.match(JSON.stringify(reply), /Claude takes over its roles by itself/);
    ask(team.id, "codex", "2026-11-21T02:50:00.000Z");
    const roles = service.teamStore.roles(team.id);
    assert.equal(roles.coder, "claude");
    assert.equal(roles.generator, "claude");
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /As you asked, Claude is now the coder and generator, so work carries on; Codex takes its roles back after the reset\./);
    // Not before the reset; after it, Codex is back.
    assert.equal(service.switchBackAfterLimit(team.id, Date.parse("2026-11-21T02:00:00.000Z")), false);
    assert.equal(service.switchBackAfterLimit(team.id, Date.parse("2026-11-21T03:00:00.000Z")), true);
    assert.equal(service.teamStore.roles(team.id).coder, "codex");
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /Codex's usage limit has reset, so it is the coder, generator again\./);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
