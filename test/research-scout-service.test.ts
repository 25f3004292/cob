import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { ResearchLibrary } from "../src/core/research/library";
import { findings, addTopic } from "../src/core/research/topics";
import { gatherScoutContext, validScoutEnvelope } from "../src/core/research/scout-context";
import type { AgentAdapter, AdapterResult } from "../src/core/team/adapters";

const empty = '```cobble-scout\n{"proposals":[]}\n```';
const week = 7 * 24 * 60 * 60 * 1000;
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cobble-scout-"));
  const prompts: string[] = [];
  let response = empty;
  let fail = false;
  let flags: Partial<AdapterResult> = {};
  let rejected = false;
  let pending: Promise<void> | undefined;
  const adapter: AgentAdapter = {
    id: "gemini",
    detect: async () => ({ agent: "gemini", installed: true }),
    run: async (input) => {
      prompts.push(input.prompt);
      assert.equal(input.readOnly, true);
      assert.ok(input.timeoutMs);
      await pending;
      if (rejected) throw new Error("Research cancelled");
      return { exitCode: fail ? 1 : 0, durationMs: 1, finalText: response, ...flags };
    },
  };
  const make = () => new CobbleService(join(root, "c.sqlite"), undefined, {
    teamWorktreeRoot: join(root, "trees"), teamAdapters: { gemini: adapter },
  });
  const service = make();
  service.store.saveProfile("Owner", "");
  const team = service.store.createTeam("Scout", "Plan", root);
  service.store.set("activeTeamId", team.id);
  service.teamStore.addMember(team.id, { name: "researcher1", role: "researcher", agent: "gemini" });
  service.store.set(`teamResearchMode:${team.id}`, true);
  const stub = (s: CobbleService) => {
    Object.assign(s, { planBacklog: async () => ({ text: "- [ ] Planned carousel -- done when: tested\n- [x] Built export -- done when: tested", source: "fixture" }), trackedWork: async () => [] });
  };
  stub(service);
  return { root, service, team, prompts, make: () => { const s = make(); stub(s); return s; },
    response: (s: string) => { response = s; }, fail: (value: boolean) => { fail = value; },
    flags: (value: Partial<AdapterResult>) => { flags = value; },
    reject: (value: boolean) => { rejected = value; },
    pending: (value: Promise<void>) => { pending = value; },
    cleanup: async (s = service) => { await s.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("scout envelope distinguishes empty output from malformed replies", () => {
  assert.equal(validScoutEnvelope(empty), true);
  for (const value of ["", "```cobble-scout\n{}\n```", "```cobble-scout\nnull\n```", '```cobble-scout\n{"proposals":[{}]}\n```'])
    assert.equal(validScoutEnvelope(value), false);
});

test("weekly scout persists across service recreation, exact boundary and separate teams", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-23T12:00:00Z") });
  const f = fixture();
  let service = f.service;
  try {
    await service.researchTick(f.team.id);
    const key = `teamInnovationScoutLastSuccess:${f.team.id}`;
    const first = service.store.setting<string>(key, "");
    assert.equal(first, "2026-11-23T12:00:00.000Z");
    await service.close();
    service = f.make();
    t.mock.timers.tick(week - 1);
    assert.equal(await service.researchTick(f.team.id), null);
    assert.equal(f.prompts.length, 1);
    t.mock.timers.tick(1);
    await service.researchTick(f.team.id);
    assert.equal(f.prompts.length, 2);
    const other = service.store.createTeam("Other", "Plan", f.root);
    service.teamStore.addMember(other.id, { name: "researcher1", role: "researcher", agent: "gemini" });
    service.store.set(`teamResearchMode:${other.id}`, true);
    await service.researchTick(other.id);
    assert.equal(f.prompts.length, 3);
    assert.ok(service.store.setting(`teamInnovationScoutLastSuccess:${other.id}`, null));
  } finally { await f.cleanup(service); }
});

test("scout obeys off, budget and concurrency gates; malformed and failed rounds retry", async () => {
  const f = fixture();
  try {
    const s = f.service;
    s.store.set(`teamResearchMode:${f.team.id}`, false);
    assert.equal(await s.researchTick(f.team.id), null);
    s.store.set(`teamResearchMode:${f.team.id}`, true);
    s.store.set(`teamResearchBudget:${f.team.id}`, 0);
    assert.equal(await s.researchTick(f.team.id), null);
    assert.equal(f.prompts.length, 0);
    s.store.set(`teamResearchBudget:${f.team.id}`, 6);
    f.response("malformed");
    await s.researchTick(f.team.id);
    f.fail(true);
    await s.researchTick(f.team.id);
    assert.equal(s.store.setting(`teamInnovationScoutLastSuccess:${f.team.id}`, null), null);
    f.fail(false); f.response(empty);
    let release!: () => void;
    f.pending(new Promise<void>((resolve) => { release = resolve; }));
    const running = s.researchTick(f.team.id);
    assert.equal(await s.researchTick(f.team.id), null);
    release(); await running;
    assert.equal(f.prompts.length, 3);
    assert.equal(s.store.setting<{ rounds: number }>(`teamResearchRounds:${f.team.id}`, { rounds: 0 }).rounds, 3);
    assert.ok(s.store.setting(`teamInnovationScoutLastSuccess:${f.team.id}`, null));
  } finally { await f.cleanup(); }
});

test("scout reads project files/library, excludes plan and built work and preserves each citation", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, "README.md"), "# Local garden manager\nManage garden beds and harvest dates.");
    new ResearchLibrary(f.service.store).upsert(f.team.id, {
      title: "Garden peer", url: "https://example.org/garden", abstract: "Peer supports frost alerts", authors: [],
      year: null, venue: null, pdfUrl: null, doi: null, origin: "openalex",
    });
    const proposals = [
      { text: "- [ ] Add frost alerts -- done when: a test verifies frost warnings", sources: ["https://example.org/frost"], confidence: 0.8 },
      { text: "- [ ] Add seed inventory -- done when: a test verifies seed counts", sources: ["https://example.org/seeds"], confidence: 0.7 },
    ];
    f.response("```cobble-scout\n" + JSON.stringify({ proposals: [
      { text: "Add planned carousel -- done when: a test verifies carousel rotation", sources: ["https://example.org/carousel"], confidence: 0.9 },
      { text: "Add built export -- done when: a test verifies export output", sources: ["https://example.org/export"], confidence: 0.9 },
      ...proposals,
    ] }) + "\n```");
    addTopic(f.service.store.db, f.team.id, { question: "Which soil is best for tomatoes?", origin: "user" });
    await f.service.researchTick(f.team.id);
    assert.equal(f.prompts.length, 1, "scout takes the tick instead of also running a topic");
    for (const text of ["Local garden manager", "Garden peer", "https://example.org/garden", "Planned carousel", "Built export"])
      assert.ok(f.prompts[0]!.includes(text), text);
    const saved = findings(f.service.store.db, f.team.id);
    assert.equal(saved.length, 2);
    for (const p of proposals) {
      const finding = saved.find((finding) => finding.text === p.text)!;
      assert.deepEqual(finding.sources, p.sources);
      assert.equal(finding.confidence, p.confidence);
    }
    const cards = f.service.teamStore.projectChatMessages(f.team.id).filter((m) => m.kind === "proposal");
    assert.equal(cards.length, 2);
    assert.ok(cards[0]!.text.includes(proposals[0]!.sources[0]!));
    assert.ok(!cards[0]!.text.includes(proposals[1]!.sources[0]!));
    assert.ok(cards[1]!.text.includes(proposals[1]!.sources[0]!));
  } finally { await f.cleanup(); }
});

test("authentication, rate limits, timeouts and rejected turns never mark weekly success and release concurrency", async () => {
  const f = fixture();
  try {
    const key = `teamInnovationScoutLastSuccess:${f.team.id}`;
    for (const flags of [
      { authRequired: { service: "fixture", hint: "Sign in" } },
      { rateLimited: true },
      { timedOut: true },
    ]) {
      f.flags(flags);
      assert.equal(await f.service.researchTick(f.team.id), null);
      assert.equal(f.service.store.setting(key, null), null);
    }
    f.flags({}); f.reject(true);
    assert.equal(await f.service.researchTick(f.team.id), null);
    assert.equal(f.service.store.setting(key, null), null);
    f.reject(false);
    assert.match((await f.service.researchTick(f.team.id))!, /comparison finished/);
    assert.equal(f.prompts.length, 5);
    assert.equal(f.service.store.setting<{ rounds: number }>(`teamResearchRounds:${f.team.id}`, { rounds: 0 }).rounds, 5);
    assert.ok(f.service.store.setting(key, null));
  } finally { await f.cleanup(); }
});

test("agent usage limit prevents scout calls and daily accounting until cleared", async () => {
  const f = fixture();
  try {
    f.service.limits.recordTurn("gemini", { rateLimited: true });
    assert.equal(await f.service.researchTick(f.team.id), null);
    assert.equal(f.prompts.length, 0);
    assert.equal(f.service.store.setting(`teamResearchRounds:${f.team.id}`, null), null);
    assert.equal(f.service.store.setting(`teamInnovationScoutLastSuccess:${f.team.id}`, null), null);
    f.service.limits.clearLimitHit("gemini");
    await f.service.researchTick(f.team.id);
    assert.equal(f.prompts.length, 1);
  } finally { await f.cleanup(); }
});

test("scout context safely handles missing files and retains all relevant tracked work", async () => {
  const f = fixture();
  try {
    const context = await gatherScoutContext(f.service.store, f.team.id, join(f.root, "missing"), "", [
      { key: "planned", text: "Encrypted remote backups", state: "open", status: "queued", detail: "Planned" },
      { key: "built", text: "CSV invoice exports", state: "done", status: "merged", detail: "Built" },
      { key: "dismissed", text: "Unused concept", state: "open", status: "dismissed", detail: "Dismissed" },
    ]);
    assert.equal(context.readme, "");
    assert.equal(context.library, "");
    assert.deepEqual(context.planned.map((w) => w.key), ["planned"]);
    assert.deepEqual(context.built.map((w) => w.key), ["built"]);
  } finally { await f.cleanup(); }
});
