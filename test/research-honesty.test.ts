import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { addTopic, saveFinding, findings, setTopicStatus, topics } from "../src/core/research/topics";
import { parseRound, researchRound } from "../src/core/research/loop";
import { isCurrentFinding, FINDING_MAX_AGE_MS } from "../src/core/research/freshness";
import { pickResearchItems } from "../src/core/research/proposals";
import type { AgentAdapter } from "../src/core/team/adapters";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { Store } from "../src/core/store";
import { ResearchLibrary } from "../src/core/research/library";
import { ProjectResearchLibrary } from "../src/core/research/library-bridge";
import { runResearch } from "../src/core/research/researcher";

const block = (value: unknown) => `\u0060\u0060\u0060cobble-research\n${JSON.stringify(value)}\n\u0060\u0060\u0060`;
const valid = { topicId: "q", text: "Evidence", sources: ["src/a.ts:1"], confidence: 0 };

test("storage rejects missing sources and invalid confidence without inserting", () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const patch of [{ sources: undefined }, { sources: ["  "] }, { confidence: undefined }, { confidence: NaN }, { confidence: Infinity }, { confidence: -0.1 }, { confidence: 1.1 }, { text: " " }]) {
      assert.throws(() => saveFinding(db, "t", { ...valid, ...patch } as typeof valid), /sources and a confidence/);
      assert.equal(findings(db, "t").length, 0);
    }
    const saved = saveFinding(db, "t", { ...valid, text: " Evidence ", sources: [" ", " src/a.ts:1 "] });
    assert.equal(saved.confidence, 0);
    assert.equal(saved.text, "Evidence");
    assert.deepEqual(saved.sources, ["src/a.ts:1"]);
  } finally { db.close(); }
});

test("malformed model rounds cannot invent confidence or authorize proposals", () => {
  for (const value of [null, [], 3, { findings: [null, 4, {}, { text: "x", sources: ["a"] }, { ...valid, confidence: -1 }, { ...valid, sources: [" "] }] }]) {
    assert.deepEqual(parseRound(block(value)).findings, []);
  }
  assert.equal(parseRound(block({ findings: [valid] })).findings[0]!.confidence, 0);
  assert.deepEqual(parseRound(block({ proposals: ["- [ ] Change -- done when: tested"] })).proposals, []);
  assert.equal(parseRound("```cobble-research\n{\n```").nothingNew, true);
});

test("freshness includes exactly 90 days and excludes unknown or future dates", () => {
  const now = new Date("2026-11-22T00:00:00Z");
  for (const [date, expected] of [[new Date(+now - FINDING_MAX_AGE_MS).toISOString(), true], [new Date(+now - FINDING_MAX_AGE_MS - 1).toISOString(), false], [new Date(+now + 1).toISOString(), false], ["", false], ["invalid", false], ["2026-09-31T00:00:00.000Z", false]] as const) {
    assert.equal(isCurrentFinding({ ...valid, createdAt: date }, now), expected);
  }
});

test("a stale completed question is actually re-researched; failed rechecks cannot supply evidence or proposals", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const { topic } = addTopic(db, "t", { question: "Why does the page load slowly?", origin: "user" });
    const old = saveFinding(db, "t", { ...valid, topicId: topic.id, text: "STALE SECRET CLAIM" });
    const createdAt = new Date(Date.now() - FINDING_MAX_AGE_MS - 10000).toISOString();
    db.prepare("UPDATE team_research_findings SET created_at=? WHERE id=?").run(createdAt, old.id);
    setTopicStatus(db, topic.id, "done");
    let calls = 0;
    let fail = true;
    let malformed = true;
    const adapter: AgentAdapter = {
      id: "gemini", detect: async () => ({ agent: "gemini", installed: true }),
      run: async ({ prompt }) => {
        calls++;
        assert.ok(!prompt.includes(old.text), "stale evidence never enters the research context");
        return { exitCode: fail ? 1 : 0, durationMs: 1, finalText: malformed ? block({ proposals: ["- [ ] Unverified -- done when: tested"] }) : block({ findings: [{ ...valid, text: "Newly checked evidence" }], proposals: ["- [ ] Improve -- done when: tested"] }) };
      },
    };
    const deps = { researcher: { agent: "gemini" as const, adapter }, context: async () => "", cwd: "." };
    await assert.rejects(researchRound(db, "t", deps));
    assert.equal(topics(db, "t")[0]!.status, "open");
    assert.deepEqual(pickResearchItems(["- [ ] Improve -- done when: tested"], { openItems: [], planned: [], finding: { ...old, createdAt } }), []);
    fail = false;
    const rejected = await researchRound(db, "t", deps);
    assert.deepEqual(rejected!.proposals, []);
    assert.deepEqual(rejected!.findings, []);
    assert.equal(topics(db, "t")[0]!.status, "open");
    malformed = false;
    const result = await researchRound(db, "t", deps);
    assert.equal(calls, 3);
    assert.equal(result!.findings[0]!.text, "Newly checked evidence");
    assert.equal(findings(db, "t").length, 2, "history is preserved");
    assert.equal(pickResearchItems(result!.proposals, { openItems: [], planned: [], finding: result!.findings[0] }).length, 1);
  } finally { db.close(); }
});

test("answer path cites supported claims, labels own reasoning with confidence, and rejects missing confidence", async () => {
  const store = new Store(":memory:");
  try {
    const result = await runResearch({
      question: "Cache", projectContext: "",
      library: new ProjectResearchLibrary(new ResearchLibrary(store), "t"),
      search: async () => [{ id: "cache", title: "Cache source", authors: [], abstract: "Cache", url: "https://example.org/cache", origin: "test" }],
      reader: {
        model: "fake",
        summarize: async (source) => ({ sourceId: source.id, readerModel: "fake", findings: ["Evidence"], limitations: [], relevance: "Cache" }),
        writeReport: async ({ sources }) => ({
          findings: [
            { text: "Supported claim", sourceIds: [sources[0]!.id], confidence: 0.8 },
            { text: "Useful inference", sourceIds: [], confidence: 0.4 },
            { text: "Missing confidence", sourceIds: [sources[0]!.id] },
          ], applications: [], openQuestions: [],
        }),
      },
    });
    assert.equal(result.findings.length, 2);
    assert.match(result.text, /Supported claim \[1\] \(Confidence: 80%\)/);
    assert.match(result.text, /Agent's own reasoning: Useful inference.*Confidence: 40%/);
    assert.match(result.text, /1\. Cache source - https:\/\/example.org\/cache/);
    assert.doesNotMatch(result.text, /Missing confidence/);
  } finally { store.close(); }
});

test("the generated round prompt carries earlier current sources and confidence", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const { topic } = addTopic(db, "t", { question: "How should cache invalidation work?", origin: "user" });
    saveFinding(db, "t", { ...valid, topicId: topic.id, text: "Current cache evidence", sources: ["src/cache.ts:42", "dataset:cache"], confidence: 0.75 });
    let prompt = "";
    await researchRound(db, "t", {
      cwd: ".", context: async () => "Project",
      researcher: { agent: "gemini", adapter: { id: "gemini", detect: async () => ({ agent: "gemini", installed: true }), run: async (input) => {
        prompt = input.prompt;
        return { exitCode: 0, durationMs: 1, finalText: block({ nothingNew: true }) };
      } } },
    });
    assert.match(prompt, /Earlier findings on this question:\n- Current cache evidence \(confidence 0\.75; sources: src\/cache\.ts:42, dataset:cache\)/);
  } finally { db.close(); }
});

test("service keeps stale and invalid findings visible as history awaiting recheck, and withholds stale search reports", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-honesty-"));
  const prompts: string[] = [];
  const service = new CobbleService(join(root, "c.sqlite"), undefined, {
    teamWorktreeRoot: join(root, "trees"),
    teamAdapters: { gemini: {
      id: "gemini", detect: async () => ({ agent: "gemini", installed: true }),
      run: async ({ prompt }) => { prompts.push(prompt); return { exitCode: 1, durationMs: 1, finalText: "Recheck unavailable" }; },
    } },
  });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.setTeamRole("planner", "gemini");
    service.ensureResearcher(team.id);
    const oldTopic = addTopic(service.store.db, team.id, { question: "How should cache invalidation work?", origin: "user" }).topic;
    const badTopic = addTopic(service.store.db, team.id, { question: "How should orders be validated?", origin: "user" }).topic;
    const freshTopic = addTopic(service.store.db, team.id, { question: "How should exports be streamed?", origin: "user" }).topic;
    const old = saveFinding(service.store.db, team.id, { ...valid, topicId: oldTopic.id, text: "OLD FINDING" });
    const bad = saveFinding(service.store.db, team.id, { ...valid, topicId: badTopic.id, text: "INVALID FINDING" });
    saveFinding(service.store.db, team.id, { ...valid, topicId: freshTopic.id, text: "CURRENT FINDING" });
    service.store.db.prepare("UPDATE team_research_findings SET created_at=? WHERE id=?").run("2020-01-01T00:00:00.000Z", old.id);
    service.store.db.prepare("UPDATE team_research_findings SET confidence=2 WHERE id=?").run(bad.id);
    for (const t of [oldTopic, badTopic, freshTopic]) setTopicStatus(service.store.db, t.id, "done");
    const history = service.findingsText(team.id);
    assert.match(history, /Historical finding \(awaiting recheck; not current evidence\): OLD FINDING/);
    assert.match(history, /Historical finding \(awaiting recheck; not current evidence\): INVALID FINDING/);
    assert.match(history, /Current evidence: CURRENT FINDING/);
    assert.equal(topics(service.store.db, team.id, true).find((t) => t.id === oldTopic.id)!.status, "open");
    assert.equal(topics(service.store.db, team.id, true).find((t) => t.id === badTopic.id)!.status, "open");
    assert.equal(topics(service.store.db, team.id, true).find((t) => t.id === freshTopic.id)!.status, "done");
    const now = new Date().toISOString();
    const stale = service.teamStore.projectChat(team.id, { author: "agent", role: "researcher", kind: "report", text: "Evidence summarized at: 2020-01-01T00:00:00.000Z\ncache STALE REPORT", createdAt: now });
    service.teamStore.projectChat(team.id, { author: "agent", role: "researcher", kind: "report", text: `Evidence summarized at: ${now}\ncache CURRENT REPORT` });
    service.teamStore.projectChat(team.id, { author: "user", kind: "message", text: "cache USER CONTEXT" });
    assert.ok(service.teamStore.search(team.id, oldTopic.question, 8).some((h) => h.ref === stale.id), "raw related-record search contains the stale report, demonstrating the bypass");
    service.setResearchMode(team.id, true);
    assert.equal(service.researchMode(team.id), true);
    assert.equal(service.limits.status("gemini").stopped, false);
    assert.equal(service.teamStore.members(team.id).find((m) => m.role === "researcher")?.agent, "gemini");
    assert.ok(topics(service.store.db, team.id).some((t) => t.status === "open"));
    const outcome = await service.researchTick(team.id);
    assert.equal(outcome, null);
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /Research round failed.*Recheck unavailable.*topic stays queued/);
    assert.equal(prompts.length, 1);
    assert.doesNotMatch(prompts[0]!, /OLD FINDING|INVALID FINDING|STALE REPORT/);
    assert.match(prompts[0]!, /CURRENT REPORT/);
    assert.match(prompts[0]!, /USER CONTEXT/);
    assert.match(service.findingsText(team.id), /awaiting recheck; not current evidence/);
    assert.equal(findings(service.store.db, team.id).length, 3, "failed recheck preserves history without pretending verification succeeded");
    assert.ok(service.teamStore.projectChatMessages(team.id).some((m) => m.id === stale.id), "report history remains accessible");
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});
