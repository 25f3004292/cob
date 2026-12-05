import test from "node:test";
import assert from "node:assert/strict";
import {
  ControlCenter,
  type ControlCenterDeps,
} from "../src/core/team/control-center";
import type { ChatProposal, TeamChatMessage } from "../src/core/team/types";

const NOW = Date.UTC(2026, 10, 21, 12);
const WINDOW = 30 * 60 * 1000;

function fixture() {
  const rooms = new Map<string, TeamChatMessage[]>();
  const messages = (teamId: string) => {
    if (!rooms.has(teamId)) rooms.set(teamId, []);
    return rooms.get(teamId)!;
  };
  let serial = 0;
  const post = (teamId: string, input: Partial<TeamChatMessage>) => {
    const message = {
      id: `message-${++serial}`,
      runId: teamId,
      createdAt: new Date(NOW).toISOString(),
      author: "cobble",
      kind: "message",
      text: "",
      ...input,
    } as TeamChatMessage;
    messages(teamId).push(message);
    return message;
  };
  const planner: { teamId: string; text: string }[] = [];
  const actions: { teamId: string; messageId: string; action: string }[] = [];
  let changes = 0;
  const deps: ControlCenterDeps = {
    teamStore: {
      projectChatMessages: messages,
      projectChat: post,
    } as ControlCenterDeps["teamStore"],
    projectChat: {
      ask: async (teamId, text) => {
        planner.push({ teamId, text });
        post(teamId, { author: "user", text });
        return { reply: post(teamId, { text: "Planner answer" }) };
      },
    },
    actOnProposal: async (teamId, messageId, action) => {
      actions.push({ teamId, messageId, action });
      return `${action}: completed`;
    },
    runs: () => [],
    status: async () => "Ready",
    queue: async () => [],
    autopilotStatus: () => ({
      active: false,
      branch: "",
      worktree: "",
      backlogPath: "",
      completed: [],
    }),
    autopilotOptions: () => undefined,
    stopped: () => null,
    saveStopped: () => {},
    stopAutopilot: () => {},
    runCommand: async () => {},
    waitForRun: async () => {},
    completeAutopilotRun: async () => {},
    startAutopilot: async () => {},
    saveSessionBrief: () => {},
    detachAvailable: false,
    now: () => NOW,
    onChange: () => {
      changes++;
    },
  };
  const proposal = (
    age = 0,
    overrides: Partial<TeamChatMessage> = {},
    teamId = "team",
  ) =>
    post(teamId, {
      kind: "proposal",
      proposal: { goal: "Build a feature", status: "open" },
      createdAt: new Date(NOW - age).toISOString(),
      ...overrides,
    });
  return {
    deps,
    center: new ControlCenter(deps),
    messages,
    proposal,
    planner,
    actions,
    changes: () => changes,
  };
}

for (const [text, action] of [
  ["  YES!  ", "start"],
  ["add it", "add"],
  ["not now", "dismiss"],
]) {
  test(`typed ${action} persists original user and plain result once`, async () => {
    const f = fixture();
    const proposal = f.proposal();
    const outcome = await f.center.handle("team", text!);
    assert.equal(outcome.type, "result");
    assert.deepEqual(f.actions, [
      { teamId: "team", messageId: proposal.id, action },
    ]);
    assert.deepEqual(
      f
        .messages("team")
        .slice(1)
        .map((m) => [m.author, m.kind, m.text]),
      [
        ["user", "message", text],
        ["cobble", "message", `${action}: completed`],
      ],
    );
    assert.equal(f.planner.length, 0);
    assert.equal(f.changes(), 2);
  });
}

test("selection sorts timestamps, breaks ties by later order, and isolates teams", async () => {
  const f = fixture();
  f.proposal(1000);
  f.proposal(500);
  const newest = f.proposal(500);
  f.proposal(2000);
  f.proposal(0, {}, "other-team");
  await f.center.handle("team", "start it");
  assert.equal(f.actions[0]!.messageId, newest.id);
});

test("selection ignores closed, non-Cobble, non-proposal, invalid, future, stale and fully-started roadmaps", async () => {
  const f = fixture();
  const eligible = f.proposal(WINDOW);
  const closed: ChatProposal = { goal: "Closed", status: "started" };
  for (const status of ["started", "added"] as const)
    f.proposal(0, { proposal: { ...closed, status } });
  f.proposal(0, { author: "agent" });
  f.proposal(0, { kind: "message" });
  f.proposal(0, { createdAt: "invalid" });
  f.proposal(-1);
  f.proposal(WINDOW + 1);
  f.proposal(0, {
    proposal: {
      goal: "Roadmap",
      status: "open",
      items: ["A", "B"],
      itemRunIds: { A: "run-a", B: "run-b" },
    },
  });
  await f.center.handle("team", "go ahead");
  assert.equal(f.actions[0]!.messageId, eligible.id);
});

test("partially-started roadmap remains eligible at zero age", async () => {
  const f = fixture();
  const proposal = f.proposal(0, {
    proposal: {
      goal: "Roadmap",
      status: "open",
      items: ["A", "B"],
      itemRunIds: { A: "run-a" },
    },
  });
  await f.center.handle("team", "build it");
  assert.equal(f.actions[0]!.messageId, proposal.id);
});

for (const text of [
  "yes",
  "add it",
  "add it to the backlog",
  "save it for later",
  "skip it",
]) {
  test(`no-context ${text} reaches planner unchanged`, async () => {
    const f = fixture();
    f.proposal(WINDOW + 1);
    const original = `  ${text}  `;
    assert.equal((await f.center.handle("team", original)).type, "planner");
    assert.deepEqual(f.planner, [{ teamId: "team", text: original }]);
    assert.equal(f.actions.length, 0);
  });
}

test("missing callback sends contextual add reply to planner unchanged", async () => {
  const f = fixture();
  f.proposal();
  delete f.deps.actOnProposal;
  assert.equal((await f.center.handle("team", "add it")).type, "planner");
  assert.equal(f.planner[0]!.text, "add it");
});

test("long reply reaches planner despite proposal context", async () => {
  const f = fixture();
  f.proposal();
  const text = "yes but first explain how this works";
  assert.equal((await f.center.handle("team", text)).type, "planner");
  assert.equal(f.planner[0]!.text, text);
  assert.equal(f.actions.length, 0);
});

for (const error of [new Error("Cannot start"), "Cannot start"]) {
  test(`action rejection (${typeof error}) stays in chat and releases lock`, async () => {
    const f = fixture();
    f.proposal();
    f.deps.actOnProposal = async () => {
      throw error;
    };
    const outcome = await f.center.handle("team", "do it");
    assert.equal(outcome.type, "result");
    if (outcome.type === "result") {
      assert.equal(outcome.message.kind, "message");
      assert.match(outcome.message.text, /Cannot start/);
    }
    assert.equal(
      f.messages("team").filter((m) => m.author === "user").length,
      1,
    );
    assert.equal(f.planner.length, 0);
    f.deps.actOnProposal = async () => "Started: Build a feature";
    const retry = await f.center.handle("team", "yes");
    assert.equal(retry.type, "result");
    if (retry.type === "result")
      assert.equal(retry.message.text, "Started: Build a feature");
  });
}

test("concurrent replies cannot start the same proposal twice", async () => {
  const f = fixture();
  f.proposal();
  let finish!: (text: string) => void;
  let calls = 0;
  f.deps.actOnProposal = async () => {
    calls++;
    return new Promise<string>((resolve) => {
      finish = resolve;
    });
  };
  const first = f.center.handle("team", "yes");
  const duplicate = await f.center.handle("team", "start it");
  assert.equal(calls, 1);
  assert.equal(duplicate.type, "result");
  if (duplicate.type === "result")
    assert.match(duplicate.message.text, /already in progress/i);
  finish("Started: Build a feature");
  await first;
  assert.equal(f.messages("team").filter((m) => m.author === "user").length, 2);
  assert.equal(
    f.messages("team").filter((m) => m.kind === "control").length,
    0,
  );
  assert.equal(f.planner.length, 0);
});
