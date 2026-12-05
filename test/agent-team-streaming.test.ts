import test from "node:test";
import assert from "node:assert/strict";
import { claudeSpec, codexSpec } from "../src/core/team/adapters";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { ProjectChat } from "../src/core/team/project-chat";
import type { AgentAdapter } from "../src/core/team/adapters";

const line = (value: object) => JSON.stringify(value);

test("Claude streams text deltas; the final reply still comes from the result", () => {
  const delta = (text: string) =>
    line({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  const partial = [line({ type: "system", subtype: "init" }), delta("Hel"), delta("lo, how")].join("\n");
  assert.equal(claudeSpec.streamText!(partial), "Hello, how");
  const full = [partial, delta(" can I help?"), line({ type: "result", result: "Hello, how can I help?", session_id: "abc-123", usage: { input_tokens: 3, output_tokens: 5 } })].join("\n");
  assert.equal(claudeSpec.streamText!(full), "Hello, how can I help?");
  assert.deepEqual(claudeSpec.parse(full), { finalText: "Hello, how can I help?", sessionId: "abc-123" });
  // Streaming is asked for only when someone is watching.
  const args = (onText?: () => void) => claudeSpec.args({ cwd: ".", prompt: "", readOnly: true, network: false, timeoutMs: 1, ...(onText ? { onText } : {}) });
  assert.ok(args(() => {}).includes("--include-partial-messages"));
  assert.ok(args().includes("json") && !args().includes("stream-json"));
});

test("Codex streams agent messages and deltas", () => {
  const out = [
    line({ type: "thread.started", thread_id: "t1" }),
    line({ msg: { type: "agent_message_delta", delta: "Work" } }),
    line({ msg: { type: "agent_message_delta", delta: "ing on it" } }),
  ].join("\n");
  assert.equal(codexSpec.streamText!(out), "Working on it");
  const done = out + "\n" + line({ type: "item.completed", item: { type: "agent_message", text: "Working on it now." } });
  assert.equal(codexSpec.streamText!(done), "Working on it now.");
  assert.equal(codexSpec.streamText!(line({ type: "thread.started" })), undefined);
});

test("Cobble sends its reply as it is written, without the machine blocks", async () => {
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", process.cwd());
  const teamStore = new TeamStore(store);
  const sent: string[] = [];
  const streaming: AgentAdapter = {
    id: "claude",
    detect: async () => ({ agent: "claude", installed: true }),
    async run(input) {
      for (const soFar of ["Sure", "Sure, adding", "Sure, adding it.\n```cobble-roadmap\n- [ ] X"]) {
        input.onText?.(soFar);
        await new Promise((r) => setTimeout(r, 200));
      }
      return { exitCode: 0, durationMs: 1, finalText: "Sure, adding it." };
    },
  };
  const chat = new ProjectChat({
    teamStore,
    team: (id) => store.team(id),
    plannerAdapter: () => ({ agent: "claude", adapter: streaming }),
    backlog: async () => "",
    onPartial: (_id, text) => void sent.push(text),
  });
  try {
    const { reply } = await chat.ask(team.id, "add a footer");
    assert.equal(reply.text, "Sure, adding it.");
    assert.deepEqual(sent, ["Sure", "Sure, adding", "Sure, adding it.", ""]);
  } finally {
    store.db.close();
  }
});
