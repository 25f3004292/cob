import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPilot, type PilotDeps } from "../src/core/team/pilot";
import { parseControlCommand } from "../src/core/team/control-commands";
import { CobbleService } from "../src/core/service";
import type { AgentAdapter } from "../src/core/team/adapters";

const pilotBlock = (value: object) => "```cobble-pilot\n" + JSON.stringify(value) + "\n```";

function deps(autoMode: boolean) {
  let now = 0;
  const prompts: string[] = [];
  const added: string[][] = [];
  const told: string[] = [];
  let improvementsGiven = 0;
  const d: PilotDeps = {
    now: () => now,
    brief: () => ({ days: 1, agents: [], priority: "ship it", createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() }),
    planner: () => ({
      id: "codex",
      detect: async () => ({ agent: "codex", installed: true }),
      run: async (input) => {
        prompts.push(input.prompt);
        // The core plan is done; in auto mode the planner proposes one improvement.
        const improve = input.prompt.includes("AUTO MODE") && improvementsGiven++ === 0;
        return {
          exitCode: 0,
          durationMs: 0,
          finalText: improve
            ? pilotBlock({ done: false, items: [{ item: "- [ ] Faster search — done when: test passes in test/search.test.ts", role: "coder", minutes: 30, label: "Core: faster search" }] })
            : pilotBlock({ done: true, items: [] }),
        };
      },
    }),
    cwd: "fake",
    roles: ["coder"],
    context: async () => ({ planText: "plan", digest: "digest", questions: [] }),
    readBacklog: async () => "",
    addItems: async (_goal, items) => void added.push(items),
    notify: async () => {},
    onPlanDone: (text) => void told.push(text),
    sendDigest: async () => {},
    spentUsd: () => 0,
    shouldStop: () => false,
    sleep: async (ms) => void (now += ms),
    runItems: async () => {
      now += 60_000;
      return { stoppedReason: "empty" };
    },
    autoMode: () => autoMode,
  };
  return { d, prompts, added, told };
}

test("auto mode: when the plan is done, the team keeps improving the product", async () => {
  const h = deps(true);
  const result = await runPilot(h.d);
  assert.equal(h.added.length, 1, "an improvement was planned and built");
  assert.match(h.added[0]![0]!, /Faster search/);
  assert.match(h.told[0]!, /The core plan is done\. Auto mode is on, so the team keeps improving the product until/);
  assert.ok(h.prompts.some((p) => p.includes("AUTO MODE")));
  // Two rounds in a row with nothing new: Pilot stops asking (no endless planner calls).
  assert.equal(result.stoppedReason, "nothing_left");
  assert.ok(h.prompts.length <= 5, `planner asked ${h.prompts.length} times`);
});

test("without auto mode the planner is never asked to improve", async () => {
  const h = deps(false);
  await runPilot(h.d);
  assert.equal(h.added.length, 0);
  assert.ok(!h.prompts.some((p) => p.includes("AUTO MODE")));
});

test("auto mode on/off from the chat", () => {
  for (const [text, on] of [["auto mode on", true], ["Auto mode off", false], ["turn on auto mode", true], ["automode on", true]] as const)
    assert.deepEqual(parseControlCommand(text), { kind: "auto-mode", on }, text);
  assert.equal(parseControlCommand("what is auto mode?"), null);
});

test("a real limit: another agent takes over by itself, with no question to wait on", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-limit-ask-"));
  const fake = (id: "claude" | "codex"): AgentAdapter => ({
    id,
    detect: async () => ({ agent: id, installed: true }),
    run: async () => ({ exitCode: 0, durationMs: 1, finalText: "ok" }),
  });
  const service = new CobbleService(join(root, "c.sqlite"), undefined, {
    teamWorktreeRoot: join(root, "trees"),
    teamAdapters: { claude: fake("claude"), codex: fake("codex") },
  });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.setTeamRole("planner", "claude");
    service.setTeamRole("coder", "codex");
    service.setTeamRole("generator", "codex");
    (service as unknown as { askAboutLimit(t: string, a: string, r?: string): void }).askAboutLimit(team.id, "codex", "2026-11-21T06:15:00.000Z");
    const said = service.teamProjectChat().at(-1)!;
    assert.notEqual(said.kind, "control", "no question waits for an answer");
    assert.match(said.text, /^Codex reached its usage limit \(resets at .+\)\. Claude is now the coder and generator, so work carries on; Codex takes its roles back after the reset\.$/);
    assert.equal(service.teamRoles().coder, "claude");
    assert.equal(service.teamRoles().generator, "claude");
  } finally {
    await service.close();
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* Windows locks */
    }
  }
});
