import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { agentHealth, agentHealthText } from "../src/core/agent-health";
import { AgentHealthView } from "../src/renderer/agent-health-panel";
import { CobbleService } from "../src/core/service";
import { parseControlCommand } from "../src/core/team/control-commands";

const input = {
  installed: { claude: true, codex: true, gemini: true, "claude-api": false, free: false },
  signedOut: new Set(["claude"]),
  usage: { codex: { percent: 112, stopped: true, resetsAt: "2026-11-25T18:30:00Z" }, gemini: { percent: 12, stopped: false } },
  roles: { planner: "claude", reviewer: "claude", coder: "codex", researcher: "gemini" },
  lastErrors: { gemini: "Exited with code 1: quota" },
  fallback: "codex",
};

test("each agent's state, roles and fixes", () => {
  const rows = agentHealth(input);
  const by = Object.fromEntries(rows.map((r) => [r.agent, r]));
  assert.equal(by.claude!.state, "signed-out");
  assert.equal(by.claude!.signedIn, false);
  assert.deepEqual(by.claude!.roles, ["planner", "reviewer"]);
  assert.deepEqual(by.claude!.fixes.map((f) => f.kind), ["sign-in", "use-fallback"]);
  const fallback = by.claude!.fixes.find((f) => f.kind === "use-fallback");
  assert.equal(fallback && "to" in fallback ? fallback.to : "", "gemini", "the fallback (Codex) is at its limit, so the next available agent");
  assert.equal(by.codex!.state, "at-limit");
  assert.equal(by.codex!.usagePercent, 112);
  assert.equal(by.gemini!.state, "error");
  assert.match(by.gemini!.summary, /last task failed: Exited with code 1/);
  assert.equal(by["claude-api"]!.state, "not-installed");
  assert.equal(by["claude-api"]!.signedIn, undefined);
  assert.match(agentHealthText(rows), /- Claude \(planner, reviewer\): Signed out/);
});

test("the panel renders each state with its fix buttons", () => {
  const html = renderToStaticMarkup(React.createElement(AgentHealthView, { rows: agentHealth(input), onFix: () => undefined }));
  assert.match(html, /data-agent="claude"><td>Claude<\/td><td title="Signed out[^"]*">Signed out/);
  assert.match(html, /<button type="button">Sign in to Claude<\/button><button type="button">Give its roles to Gemini<\/button>/);
  assert.match(html, /At limit/);
  assert.match(html, /112% · resets/);
  assert.match(html, /Last task failed<div class="agent-health-error">Exited with code 1: quota<\/div>/);
  assert.match(html, /Not installed/);
});

test("a signed-out agent is skipped when roles are filled, and the fix moves its roles", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-agent-health-"));
  const fake = (id: "claude" | "codex") => ({ id, detect: async () => ({ agent: id, installed: true }), run: async () => ({ exitCode: 0, durationMs: 1, finalText: "" }) });
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: { claude: fake("claude"), codex: fake("codex") } });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.setTeamRole("planner", "claude");
    service.signedOut.add("claude");
    (service as unknown as { signInCheckedAt: number }).signInCheckedAt = Date.now();
    service.rolesByAvailability(team.id);
    assert.equal(service.teamStore.roles(team.id).planner, "codex", "never left on a signed-out agent");
    service.signedOut.delete("claude");
    service.rolesByAvailability(team.id);
    assert.equal(service.teamStore.roles(team.id).planner, "claude");
    const rows = await service.agentHealthNow(team.id);
    assert.equal(rows.find((r) => r.agent === "claude")!.state, "ready");
    assert.deepEqual(service.giveRolesTo("claude", "codex", team.id), ["planner"]);
    assert.equal(service.teamStore.roles(team.id).planner, "codex");
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /Codex is now the planner \(instead of Claude\)/);
    assert.deepEqual(parseControlCommand("how are the agents?"), { kind: "agent-health" });
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
