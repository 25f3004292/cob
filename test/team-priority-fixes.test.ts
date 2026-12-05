import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { prependBacklogItems } from "../src/core/team/roadmap";
import { ProjectChat, parseProjectChatReply } from "../src/core/team/project-chat";
import { TeamStore } from "../src/core/team/team-store";
import { Store } from "../src/core/store";
import type { TeamRun, TeamTask } from "../src/core/team/types";

test("a fix goes before the first open item, so the team does it next", () => {
  const before = "# Plan\n- [x] Old\n- [ ] Tidy logs — done when: x\n- [ ] Health check — done when: y\n";
  assert.equal(
    prependBacklogItems(before, ["- [ ] Reported by the user: Fix chat — done when: z"]),
    "# Plan\n- [x] Old\n- [ ] Reported by the user: Fix chat — done when: z\n- [ ] Tidy logs — done when: x\n- [ ] Health check — done when: y\n",
  );
  assert.equal(prependBacklogItems("- [x] Old\n", ["- [ ] A — done when: b"]), "- [x] Old\n- [ ] A — done when: b\n");
});

test("Cobble marks a fix the user asked for as priority", () => {
  const reply = parseProjectChatReply(
    "On it.\n```cobble-roadmap\npriority: now\n- [ ] Fix the chat scroll — done when: test passes in test/scroll.test.ts\n```",
  );
  assert.equal(reply.proposal?.priority, true);
  assert.equal(reply.proposal?.items?.length, 1);
  assert.equal(
    parseProjectChatReply("```cobble-roadmap\n- [ ] Dark mode — done when: test passes in test/dark.test.ts\n```").proposal?.priority,
    undefined,
    "new features wait their turn",
  );
});

test("Cobble sees the team's work and adds a requested fix by itself", async () => {
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", "");
  const ts = new TeamStore(store);
  const prompts: string[] = [];
  const priority: string[] = [];
  try {
    const chat = new ProjectChat({
      teamStore: ts,
      team: (id) => store.team(id),
      backlog: async () => "- [ ] Tidy logs — done when: test passes in test/tidy.test.ts\n",
      teamWork: () => 'Run "Clean data export" — done\n  T10 done — Codex: Preserve Your chat scroll position',
      addPriority: async (_id, messageId) => {
        priority.push(messageId);
        return "Added the fix to the front of the build plan.";
      },
      plannerAdapter: () => ({
        agent: "claude",
        adapter: {
          id: "claude",
          detect: async () => ({ agent: "claude", installed: true }),
          run: async (input) => {
            prompts.push(input.prompt);
            return {
              exitCode: 0,
              durationMs: 1,
              finalText: "I'll fix that next.\n```cobble-roadmap\npriority: now\n- [ ] Pebble close button — done when: test passes in test/pebble-close.test.ts\n```",
            };
          },
        },
      }),
    });
    const { proposal } = await chat.ask(team.id, "pebble has no close button, fix it");
    assert.match(prompts[0]!, /The team's work \(each task: state, who, what\)\n\nRun "Clean data export" — done\n  T10 done — Codex: Preserve Your chat scroll position/);
    assert.match(prompts[0]!, /If what the user asks for is already there, say where it stands/);
    assert.match(prompts[0]!, /Tidy logs/, "the open backlog is in the prompt");
    assert.deepEqual(priority, [proposal!.id]);
    assert.equal(ts.projectChatMessages(team.id).at(-1)!.text, "Added the fix to the front of the build plan.");
  } finally {
    store.db.close();
  }
});

test("the team's work lists each task with its state and who does it", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-work-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const now = new Date().toISOString();
    service.teamStore.saveRun({ id: "r1", teamId: team.id, state: "running", goal: "Backlog item: Database health check: `cobble data check` runs", pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun);
    service.teamStore.saveTask({ id: "T1", runId: "r1", agent: "codex", role: "coder", title: "Implement the check", state: "running", createdAt: now, updatedAt: now } as unknown as TeamTask);
    const text = service.teamWorkText(team.id);
    assert.match(text, /^Run "Database health check" — running/);
    assert.match(text, /  T1 running — Codex: Implement the check/);

    // Adding a priority proposal puts it at the front, marked as the user's.
    const calls: unknown[][] = [];
    (service as unknown as { addRoadmap: (...a: unknown[]) => Promise<object> }).addRoadmap = async (...args) => {
      calls.push(args);
      return { commit: "c", added: args[1] as string[] };
    };
    const card = service.teamStore.projectChat(team.id, {
      author: "agent",
      kind: "proposal",
      text: "fix",
      proposal: { goal: "fix", items: ["- [ ] Pebble close — done when: test passes in test/p.test.ts"], status: "open", priority: true },
    });
    await (service as unknown as { addTeamProposal: (id: string) => Promise<unknown> }).addTeamProposal(card.id);
    assert.deepEqual(calls[0]![1], ["- [ ] Reported by the user: Pebble close — done when: test passes in test/p.test.ts"]);
    assert.deepEqual(calls[0]![3], { front: true });
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
