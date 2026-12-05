import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { rescueDecision, unusableReason } from "../src/core/team/agent-availability";
import { DEFAULT_BUDGET, type TeamRun } from "../src/core/team/types";

const ok = (id: "claude" | "codex" | "gemini") => ({ id, detect: async () => ({ agent: id, installed: true }), run: async () => ({ exitCode: 0, durationMs: 1, finalText: "done" }) });
const notAllowed = (id: "codex") => ({
  id,
  detect: async () => ({ agent: id, installed: true }),
  run: async () => ({ exitCode: 1, durationMs: 1, finalText: '{"type":"turn.failed","error":{"message":"The \'gpt-6.1-sol\' model is not supported when using Codex with a ChatGPT account."}}' }),
});

function setup(adapters: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "cobble-never-stops-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: adapters as never });
  service.store.saveProfile("Owner", "");
  const team = service.store.createTeam("T", "Plan", root);
  service.store.set("activeTeamId", team.id);
  (service as unknown as { signInCheckedAt: number }).signInCheckedAt = Date.now();
  return { root, service, team };
}

test("an agent whose account cannot do the work is recognised", () => {
  assert.match(unusableReason("The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.")!, /not supported when using Codex with a ChatGPT account/);
  assert.ok(unusableReason("Please upgrade your plan to continue"));
  assert.equal(unusableReason("Exited with code 1: tests failed"), undefined, "a normal failure is not a plan problem");
});

test("an agent that cannot do the work is set aside and its roles move to one that can", async () => {
  const { root, service, team } = setup({ codex: notAllowed("codex"), gemini: ok("gemini") });
  try {
    (service as unknown as { lastDetection: unknown }).lastDetection = [{ agent: "codex", installed: true }, { agent: "gemini", installed: true }];
    service.setTeamRole("planner", "codex");
    service.setTeamRole("coder", "codex");
    const adapters = (service as unknown as { teamAdapters: Record<string, { run: (i: unknown) => Promise<unknown> }> }).teamAdapters;
    await adapters.codex!.run({ prompt: "plan", cwd: root });
    assert.equal(service.agentAway("codex"), true);
    assert.equal(service.teamStore.roles(team.id).planner, "gemini", "the planner moved to an agent that can work");
    assert.equal(service.teamStore.roles(team.id).coder, "gemini");
    const said = service.teamStore.projectChatMessages(team.id).map((m) => m.text).join("\n");
    assert.match(said, /Codex cannot do this work right now .*tries Codex again in 6 hours/);
    assert.equal(service.agentAway("codex", Date.now() + 7 * 3_600_000), false, "tried again later");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("out of usage with no rule set: the team switches by itself instead of asking", async () => {
  const { root, service, team } = setup({ codex: ok("codex"), gemini: ok("gemini") });
  try {
    (service as unknown as { lastDetection: unknown }).lastDetection = [{ agent: "codex", installed: true }, { agent: "gemini", installed: true }];
    service.setTeamRole("planner", "codex");
    service.setTeamRole("researcher", "gemini");
    (service as unknown as { askAboutLimit: (t: string, a: string) => void }).askAboutLimit(team.id, "gemini");
    assert.equal(service.teamStore.roles(team.id).researcher, "codex");
    const last = service.teamStore.projectChatMessages(team.id).at(-1)!.text;
    assert.match(last, /Codex is now the .*researcher.*so work carries on/);
    assert.doesNotMatch(last, /Shall I|tell me what to do/);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a run stuck on the same problem is retried, then parked so other work goes ahead", async () => {
  assert.deepEqual(rescueDecision(undefined, "x"), { action: "retry", next: { tries: 1, reason: "x" } });
  assert.equal(rescueDecision({ tries: 3, reason: "x" }, "x").action, "park");
  assert.equal(rescueDecision({ tries: 3, reason: "x" }, "y").action, "retry", "a new problem starts the count again");

  const { root, service, team } = setup({ codex: ok("codex") });
  try {
    const now = new Date().toISOString();
    service.teamStore.saveRun({ id: "r1aaaaaa-1", teamId: team.id, state: "paused", pausedReason: "The planner did not return valid actions twice", goal: "Backlog item: Try two ways — done when: x", budget: DEFAULT_BUDGET, pendingNotes: [], runBranch: "team/r1aaaaaa", createdAt: now, updatedAt: now } as unknown as TeamRun);
    for (let i = 0; i < 3; i++) assert.equal(await service.rescueStuckRuns(team.id), 0, `try ${i + 1}`);
    assert.equal(await service.rescueStuckRuns(team.id), 1, "parked on the fourth time");
    const run = service.teamStore.run("r1aaaaaa-1")!;
    assert.equal(run.state, "failed");
    assert.match(run.pausedReason!, /^Parked after 3 tries: The planner did not return valid actions twice/);
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /“Try two ways” got stuck three times .*parked so other work goes ahead/);

    // A run the user paused is theirs to resume.
    service.teamStore.saveRun({ id: "r2bbbbbb-2", teamId: team.id, state: "paused", pausedReason: "Paused by you", goal: "Backlog item: Other — done when: y", budget: DEFAULT_BUDGET, pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun);
    for (let i = 0; i < 5; i++) await service.rescueStuckRuns(team.id);
    assert.equal(service.teamStore.run("r2bbbbbb-2")!.state, "paused");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("when no agent can work at all, the team waits for the earliest reset and says when", async () => {
  const { root, service, team } = setup({ codex: ok("codex"), claude: ok("claude"), gemini: ok("gemini") });
  try {
    service.signedOut.add("claude");
    service.setAgentAside("codex", "not supported when using Codex with a ChatGPT account");
    const reset = new Date(Date.now() + 40 * 60_000).toISOString();
    const limits = service.limits as unknown as { status: (a: string) => { stopped: boolean; resetsAt?: string; percent: number } };
    const real = limits.status.bind(service.limits);
    limits.status = (a) => (a === "gemini" ? { stopped: true, resetsAt: reset, percent: 100 } : real(a));
    const now = new Date().toISOString();
    service.teamStore.saveRun({ id: "r3cccccc-3", teamId: team.id, state: "paused", pausedReason: "The planner did not return valid actions twice", goal: "Backlog item: X — done when: z", budget: DEFAULT_BUDGET, pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun);
    assert.equal(await service.rescueStuckRuns(team.id), 0, "nothing is parked while no agent can work");
    assert.equal(service.teamStore.run("r3cccccc-3")!.retryAt, reset, "it carries on at the earliest reset");
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /^No agent can work right now \(Codex: its account cannot do this work; Claude: signed out; Gemini: at its usage limit\)\. The team carries on by itself at /);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("only a coding agent takes over by itself; a small local stand-in hands its roles up or back", async () => {
  const free = { id: "free", detect: async () => ({ agent: "free", installed: true }), run: async () => ({ exitCode: 0, durationMs: 1, finalText: "" }) };
  const { root, service, team } = setup({ codex: ok("codex"), gemini: ok("gemini"), free });
  try {
    const detection = (list: string[]) => ((service as unknown as { lastDetection: unknown }).lastDetection = list.map((agent) => ({ agent, installed: true })));
    detection(["codex", "gemini", "free"]);
    service.setTeamRole("planner", "codex");
    service.signedOut.add("gemini");
    service.setAgentAside("codex", "not supported when using Codex with a ChatGPT account");
    service.rolesByAvailability(team.id);
    assert.equal(service.teamStore.roles(team.id).planner, "codex", "no coding agent free: the small local model is not given the planner");

    // An older switch had put the planner on the local model: it goes back, then up to Gemini when Gemini can work.
    service.setTeamRole("planner", "free" as never);
    service.store.set(`teamAvailabilitySwitch:${team.id}`, [{ role: "planner", from: "codex", to: "free" }]);
    service.rolesByAvailability(team.id);
    assert.equal(service.teamStore.roles(team.id).planner, "codex", "handed back; the work waits for an agent that can do it");
    service.signedOut.delete("gemini");
    service.rolesByAvailability(team.id);
    assert.equal(service.teamStore.roles(team.id).planner, "gemini");

    // The user's own rule may name the local model.
    service.setTeamRole("planner", "codex");
    service.store.set(`teamAvailabilitySwitch:${team.id}`, []);
    service.signedOut.add("gemini");
    service.store.set(`teamLimitFallback:${team.id}`, "free");
    service.rolesByAvailability(team.id);
    assert.equal(service.teamStore.roles(team.id).planner, "free");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an agent set aside stays set aside after Cobble restarts", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-never-stops-"));
  const db = join(root, "c.sqlite");
  const first = new CobbleService(db, undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: { codex: ok("codex") } as never });
  let second: CobbleService | undefined;
  try {
    first.store.saveProfile("Owner", "");
    first.setAgentAside("codex", "not supported when using Codex with a ChatGPT account");
    await first.close();
    second = new CobbleService(db, undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: { codex: ok("codex") } as never });
    assert.equal(second.agentAway("codex"), true, "remembered across a restart");
    assert.equal(second.agentAway("codex", Date.now() + 7 * 3_600_000), false, "and tried again after 6 hours");
  } finally {
    await second?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an agent that asks for a sign-in has its sign-in checked at once, and its roles move when it is signed out", async () => {
  const needsSignIn = { id: "claude", detect: async () => ({ agent: "claude", installed: true }), run: async () => ({ exitCode: 1, durationMs: 1, finalText: "", authRequired: { service: "claude", hint: "claude auth login" } }) };
  const { root, service, team } = setup({ claude: needsSignIn, gemini: ok("gemini") });
  try {
    (service as unknown as { lastDetection: unknown }).lastDetection = [{ agent: "claude", installed: true }, { agent: "gemini", installed: true }];
    service.setTeamRole("planner", "claude");
    // The CLI's own status check says it is signed out.
    let checks = 0;
    (service as unknown as { refreshSignIns: () => Promise<void> }).refreshSignIns = async () => void (checks++, service.signedOut.add("claude"));
    const adapters = (service as unknown as { teamAdapters: Record<string, { run: (i: unknown) => Promise<unknown> }> }).teamAdapters;
    await adapters.claude!.run({ prompt: "plan", cwd: root });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(checks, 1, "checked at once");
    assert.equal(service.signedOut.has("claude"), true);
    assert.equal(service.teamStore.roles(team.id).planner, "gemini");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
