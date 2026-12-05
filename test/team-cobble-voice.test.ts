import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { ProjectChat, parseProjectChatReply } from "../src/core/team/project-chat";
import type { AgentAdapter } from "../src/core/team/adapters";
import type { TeamAgentId } from "../src/core/team/types";
import { withOutsideAutomation } from "../src/core/service";

function fixture(opts: { plannerStopped?: boolean; plannerFails?: boolean }) {
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", process.cwd());
  const teamStore = new TeamStore(store);
  const asked: string[] = [];
  const prompts: string[] = [];
  const forwarded: string[] = [];
  const adapter = (id: TeamAgentId, reply: string, fail = false): AgentAdapter => ({
    id,
    detect: async () => ({ agent: id, installed: true }),
    async run(input) {
      asked.push(id);
      prompts.push(input.prompt);
      return fail
        ? { exitCode: 1, durationMs: 1, finalText: "429 usage limit", rateLimited: true }
        : { exitCode: 0, durationMs: 1, finalText: reply };
    },
  });
  const chat = new ProjectChat({
    teamStore,
    team: (id) => store.team(id),
    plannerAdapter: () => ({ agent: "codex", adapter: adapter("codex", "Hello from Codex", opts.plannerFails) }),
    chatFallbacks: () => [{ agent: "claude", adapter: adapter("claude", "Hello! Want the status?\n```cobble-forward\nAdd a footer to the page\n```") }],
    liveStatus: async () => "Working: Codex is building the footer.",
    forward: (_id, instruction) => forwarded.push(instruction),
    backlog: async () => "",
    limits: {
      status: (agent: TeamAgentId) => ({ agent, stopped: agent === "codex" && !!opts.plannerStopped }),
      stopsSince: () => [],
    } as never,
  });
  return { store, team, chat, asked, prompts, forwarded };
}

test("a planner at its usage limit is skipped: another model replies", async () => {
  const f = fixture({ plannerStopped: true });
  try {
    const { reply, forwarded } = await f.chat.ask(f.team.id, "hi");
    assert.deepEqual(f.asked, ["claude"]);
    assert.equal(reply.text, "Hello! Want the status?");
    assert.equal(reply.agent, "claude");
    assert.equal(forwarded, "Add a footer to the page");
    assert.deepEqual(f.forwarded, ["Add a footer to the page"]);
    assert.match(f.prompts[0]!, /You are Cobble/);
    assert.match(f.prompts[0]!, /Working: Codex is building the footer\./);
  } finally {
    f.store.db.close();
  }
});

test("a planner turn that fails falls through to the next model", async () => {
  const f = fixture({ plannerFails: true });
  try {
    const { reply } = await f.chat.ask(f.team.id, "hi");
    assert.deepEqual(f.asked, ["codex", "claude"]);
    assert.equal(reply.agent, "claude");
  } finally {
    f.store.db.close();
  }
});

test("the planner answers when it can; a forward block is not shown", async () => {
  const f = fixture({});
  try {
    const { reply } = await f.chat.ask(f.team.id, "hi");
    assert.deepEqual(f.asked, ["codex"]);
    assert.equal(reply.text, "Hello from Codex");
    assert.equal(parseProjectChatReply("Sure.\n```cobble-forward\nDo X\n```").prose, "Sure.");
  } finally {
    f.store.db.close();
  }
});

test("Pilot in another process counts as on while its process is alive", () => {
  const off = { active: false, branch: "", worktree: "", backlogPath: "", completed: [] } as never;
  const record = { options: { pilot: true, parallel: 2 }, heartbeatAt: 1_000_000, ownerPid: 42 };
  const now = 1_000_000 + 8 * 60_000;
  assert.equal(withOutsideAutomation(off, record, now, () => true).pilot, true);
  assert.equal(withOutsideAutomation(off, record, now, () => false).active, false);
  assert.equal(withOutsideAutomation(off, record, now + 40 * 60_000, () => true).active, false);
});

test("with no planner set, another installed model answers", async () => {
  const f = fixture({});
  const chat = new ProjectChat({
    ...(f.chat as unknown as { deps: ConstructorParameters<typeof ProjectChat>[0] }).deps,
    plannerAdapter: () => undefined,
  });
  try {
    const { reply } = await chat.ask(f.team.id, "what is a closure in JavaScript?");
    assert.deepEqual(f.asked, ["claude"]);
    assert.equal(reply.agent, "claude");
    assert.match(f.prompts[0]!, /General questions .* are welcome too/);
  } finally {
    f.store.db.close();
  }
});

test("when every model is down Cobble still replies from what it knows", async () => {
  const { Store } = await import("../src/core/store");
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", "");
  const teamStore = new TeamStore(store);
  const down = (id: TeamAgentId): AgentAdapter => ({
    id,
    detect: async () => ({ agent: id, installed: true }),
    run: async () => ({ exitCode: 1, durationMs: 1, finalText: "429", rateLimited: true }),
  });
  const chat = new ProjectChat({
    teamStore,
    team: (id) => store.team(id),
    plannerAdapter: () => ({ agent: "codex", adapter: down("codex") }),
    chatFallbacks: () => [{ agent: "claude", adapter: down("claude") }],
    liveStatus: async () => "Working: nothing right now.",
    backlog: async () => "- [x] Mic in Your chat — done when: tests\n- [x] Review policy — done when: tests\n- [ ] Dark mode — done when: tests",
  });
  try {
    const { reply } = await chat.ask(team.id, "did we finish the mic?");
    assert.equal(reply.author, "cobble");
    assert.match(reply.text, /No AI model can answer right now \(codex hit its usage limit; claude hit its usage limit\)/);
    assert.match(reply.text, /Working: nothing right now\./);
    assert.match(reply.text, /About your question:\n- Done: Mic in Your chat/);
    assert.match(reply.text, /make claude the planner/);
  } finally {
    store.db.close();
  }
});

test("project memory: finished work, entries relevant to the question, secrets removed", async () => {
  const { projectMemory, redactSecrets, shortItemName } = await import("../src/core/team/project-memory");
  const backlog = [
    "- [x] Token efficiency 3, redone on current code — review only when it matters",
    "- [x] Mic in Your chat — uses key sk-ant-abcdefghijklmnopqrstuvwxyz123456",
    "- [!] Deploy preview — needs attention: token=abc123secret",
    "- [ ] Dark mode for settings — done when: tests",
  ].join("\n");
  const m = projectMemory(backlog, [{ state: "done", goal: "Backlog item: Dark mode first pass", updatedAt: "2026-11-20T10:00:00Z" }], "where are we with dark mode?");
  assert.deepEqual(m.done, ["Token efficiency 3, redone on current code", "Mic in Your chat"]);
  assert.equal(m.relevant.length, 2);
  assert.ok(m.relevant.every((r) => /dark mode/i.test(r)));
  assert.equal(projectMemory(backlog, [], "hi").relevant.length, 0);
  assert.doesNotMatch(projectMemory(backlog, [], "mic key").relevant.join(" "), /sk-ant-/);
  assert.doesNotMatch(projectMemory(backlog, [], "deploy preview").relevant.join(" "), /abc123secret/);
  assert.equal(redactSecrets("password: hunter2 and ghp_abcdefghijklmnopqrstuvwxyz0123"), "password: [redacted] and [redacted]");
  assert.equal(shortItemName("(built on branch x) Research mode, part 1 — sources"), "Research mode, part 1");
});

test("smarter memory: word endings match, meaning ranks first, falls back safely", async () => {
  const { projectMemory, projectMemorySmart, ollamaEmbedder } = await import("../src/core/team/project-memory");
  const backlog = [
    "- [x] Deploy previews to Netlify — done when: tests",
    "- [x] Voice input in Your chat — done when: tests",
    "- [ ] Add a settings page — done when: tests",
  ].join("\n");
  // Word endings: "deploying" finds "Deploy"; "add" stays a word.
  assert.match(projectMemory(backlog, [], "how is deploying going?").relevant.join(" "), /Deploy previews/);
  assert.match(projectMemory(backlog, [], "did we add settings").relevant.join(" "), /settings page/);
  // Meaning: "microphone" shares no word with "Voice input", but a model links them.
  const fake = async (texts: string[]) =>
    texts.map((t) => (/voice|microphone|mic\b/i.test(t) ? [1, 0] : [0, 1]));
  const smart = await projectMemorySmart(backlog, [], "does the microphone work?", fake);
  assert.match(smart.relevant[0]!, /Voice input in Your chat/);
  assert.equal(projectMemory(backlog, [], "does the microphone work?").relevant.length, 0);
  // No model, a failing model or a wrong answer: word matching as before.
  for (const embed of [async () => null, async () => { throw new Error("down"); }, async () => [[1]]])
    assert.deepEqual(await projectMemorySmart(backlog, [], "deploying", embed as never), projectMemory(backlog, [], "deploying"));

  // The Ollama connection: only an installed embedding model is used, results are cached.
  const calls: string[] = [];
  const server = (models: string[]) =>
    (async (url: string, init?: { body?: string }) => {
      calls.push(String(url));
      if (String(url).endsWith("/api/tags"))
        return new Response(JSON.stringify({ models: models.map((name) => ({ name })) }));
      const input = JSON.parse(init!.body!).input as string[];
      return new Response(JSON.stringify({ embeddings: input.map((t) => [t.length, 1]) }));
    }) as unknown as typeof fetch;
  assert.equal(await ollamaEmbedder({ fetch: server(["qwen2.5-coder:1.5b"]) })(["a"]), null, "a chat model is not used for embeddings");
  calls.length = 0;
  const embed = ollamaEmbedder({ fetch: server(["nomic-embed-text:latest"]) });
  assert.deepEqual(await embed(["ab", "abc"]), [[2, 1], [3, 1]]);
  assert.deepEqual(await embed(["ab"]), [[2, 1]]);
  assert.equal(calls.filter((c) => c.endsWith("/api/embed")).length, 1, "the second call came from the cache");
});
