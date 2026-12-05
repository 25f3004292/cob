import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { addTopic, findings, topics, topicsText } from "../src/core/research/topics";
import { budgetLeft, parseRound, researchRound } from "../src/core/research/loop";
import { parseControlCommand } from "../src/core/team/control-commands";
import { researchRoute } from "../src/core/team/research-chat";
import { bestAvailableMembers } from "../src/core/team/member-setup";
import { CobbleService } from "../src/core/service";
import type { AgentAdapter } from "../src/core/team/adapters";

const reply = (body: object) => "Here is what I found.\n```cobble-research\n" + JSON.stringify(body) + "\n```";
function fakeResearcher(replies: string[], prompts: string[] = []): AgentAdapter {
  return {
    id: "gemini",
    detect: async () => ({ agent: "gemini", installed: true }),
    run: async (input) => {
      prompts.push(input.prompt);
      assert.equal(input.readOnly, true, "research is read-only");
      return { exitCode: 0, durationMs: 1, finalText: replies.shift() ?? reply({ nothingNew: true }) };
    },
  };
}

test("research topics: added, merged by meaning, ordered by who asked, and listed", () => {
  const store = new Store(":memory:");
  new TeamStore(store);
  try {
    addTopic(store.db, "t", { question: "Which pages load slowest for real users?", origin: "data" });
    addTopic(store.db, "t", { question: "How should the export handle very large projects?", origin: "research" });
    const again = addTopic(store.db, "t", { question: "which pages are the slowest to load for users", origin: "user" });
    assert.equal(again.added, false, "the same question is merged");
    assert.equal(again.topic.priority, 1, "asked by you, it comes first");
    assert.deepEqual(topics(store.db, "t").map((t) => t.origin), ["data", "research"]);
    assert.match(topicsText(topics(store.db, "t")), /^1\. Which pages load slowest for real users\? — from new data\n2\. How should the export/);
    assert.throws(() => addTopic(store.db, "t", { question: "why", origin: "user" }), /in a sentence/);
  } finally {
    store.db.close();
  }
});

test("a research reply: only findings with sources count; budget per day", () => {
  const parsed = parseRound(
    reply({
      findings: [
        { text: "The orders page makes 40 requests", sources: ["src/pages/orders.tsx:12"], confidence: 0.8 },
        { text: "Users dislike it", sources: [], confidence: 0.9 },
      ],
      proposals: ["- [ ] Batch the orders requests — done when: test passes in test/orders.test.ts", "make it faster"],
      newTopics: ["Do other pages repeat this?"],
    }),
  );
  assert.deepEqual(parsed.findings, [{ text: "The orders page makes 40 requests", sources: ["src/pages/orders.tsx:12"], confidence: 0.8 }]);
  assert.deepEqual(parsed.proposals, ["- [ ] Batch the orders requests — done when: test passes in test/orders.test.ts"], "a proposal needs a done-when");
  assert.equal(parsed.nothingNew, false);
  assert.equal(parseRound("no block").nothingNew, true);
  const now = new Date("2026-11-22T10:00:00Z");
  assert.equal(budgetLeft({ day: "2026-11-22", rounds: 6 }, 6, now).left, 0);
  assert.equal(budgetLeft({ day: "2026-11-21", rounds: 6 }, 6, now).left, 6, "a new day resets it");
});

test("a research round answers the top topic with cited findings and follow-up topics", async () => {
  const store = new Store(":memory:");
  new TeamStore(store);
  try {
    addTopic(store.db, "t", { question: "Why is the orders page slow?", origin: "user" });
    const prompts: string[] = [];
    const result = await researchRound(store.db, "t", {
      researcher: {
        agent: "gemini",
        adapter: fakeResearcher(
          [reply({ findings: [{ text: "40 requests on load", sources: ["src/pages/orders.tsx:12"], confidence: 0.8 }], proposals: [], newTopics: ["Do other pages repeat this?"] })],
          prompts,
        ),
      },
      context: async () => "Build plan: ...",
      cwd: ".",
    });
    assert.equal(result!.findings.length, 1);
    assert.equal(result!.newTopics, 1);
    assert.match(prompts[0]!, /^You are the RESEARCHER/);
    assert.match(prompts[0]!, /Question: Why is the orders page slow\?/);
    assert.equal(findings(store.db, "t")[0]!.sources[0], "src/pages/orders.tsx:12");
    assert.deepEqual(topics(store.db, "t").map((t) => t.question), ["Do other pages repeat this?"], "the answered topic is done; the follow-up is queued");
    assert.equal(await researchRound(store.db, "t", { researcher: { agent: "gemini", adapter: fakeResearcher([]) }, context: async () => "", cwd: "." }).then((r) => r!.nothingNew), true);
    assert.equal(await researchRound(store.db, "t", { researcher: { agent: "gemini", adapter: fakeResearcher([]) }, context: async () => "", cwd: "." }), null, "no topics left");
  } finally {
    store.db.close();
  }
});

test("chat words for research; 'research mode on' is a switch, not a question", () => {
  assert.deepEqual(parseControlCommand("keep researching on"), { kind: "research-mode", on: true });
  assert.deepEqual(parseControlCommand("research mode off"), { kind: "research-mode", on: false });
  assert.deepEqual(parseControlCommand("start researching"), { kind: "research-mode", on: true });
  assert.deepEqual(parseControlCommand("research: why do users leave the checkout page?"), { kind: "add-topic", question: "why do users leave the checkout page?" });
  assert.deepEqual(parseControlCommand("research topics"), { kind: "topics" });
  assert.deepEqual(parseControlCommand("drop topic 2"), { kind: "drop-topic", number: 2 });
  assert.deepEqual(parseControlCommand("what did the research find?"), { kind: "findings" });
  assert.equal(researchRoute("research mode on", []), undefined);
  assert.ok(researchRoute("research mode: which charting library is lightest?", []));
  assert.deepEqual(bestAvailableMembers([{ agent: "gemini", installed: true }, { agent: "claude", installed: true }]).find((m) => m.role === "researcher")!.agent, "gemini");
});

test("keep researching: a researcher joins, the brief and new data raise topics, rounds run within the daily budget", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-research-"));
  const prompts: string[] = [];
  const service = new CobbleService(join(root, "c.sqlite"), undefined, {
    teamWorktreeRoot: join(root, "trees"),
    teamAdapters: {
      gemini: fakeResearcher(
        [
          reply({ findings: [{ text: "Most orders come from Pune", sources: ["dataset:orders"], confidence: 0.9 }], proposals: ["- [ ] Show a Pune banner — done when: test passes in test/banner.test.ts"], newTopics: [] }),
          reply({ findings: [{ text: "Plain finding", sources: ["docs/plan.md:3"], confidence: 0.6 }] }),
        ],
        prompts,
      ),
    },
  });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.setTeamRole("planner", "gemini");
    service.teamStore.setSessionBrief(team.id, { priority: "Make checkout faster for mobile users", agents: ["gemini"], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as never);
    service.receiveData(team.id, "orders", [{ city: "Pune", total: 10 }]);
    assert.match(topics(service.store.db, team.id)[0]!.question, /What does the orders data show/);
    assert.match(service.setResearchMode(team.id, true), /^Keep researching is on/);
    assert.ok(service.teamStore.members(team.id).some((m) => m.role === "researcher" && m.agent === "gemini"));
    assert.ok(topics(service.store.db, team.id).some((t) => t.origin === "brief" && /Make checkout faster for mobile users/.test(t.question)), "the brief raised a topic");
    service.store.set(`teamInnovationScoutLastSuccess:${team.id}`, new Date().toISOString());
    service.store.set(`teamResearchBudget:${team.id}`, 1);
    const first = await service.researchTick(team.id);
    assert.match(first!, /1 finding .*1 suggested improvement/);
    assert.match(prompts[0]!, /The project's data|Data:\n- orders: 1 rows/);
    assert.equal(await service.researchTick(team.id), null, "the daily budget is used up");
    assert.match(service.findingsText(team.id), /Most orders come from Pune \(confidence 90%; sources: dataset:orders\)/);
    service.setResearchMode(team.id, false);
    service.store.set(`teamResearchBudget:${team.id}`, 5);
    assert.equal(await service.researchTick(team.id), null, "off means off");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
