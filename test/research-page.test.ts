import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { addTopic, saveFinding } from "../src/core/research/topics";
import { installWorkLedger, syncPlanItems } from "../src/core/team/work-ledger";
import { dismissResearchFinding, installResearchPage, linkResearchFindingPlanItem, researchPage, setResearchFindingPinned } from "../src/core/research/page";
import { CobbleService } from "../src/core/service";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import type { DesktopApi } from "../src/shared/types";

function fixture() {
  const db = new DatabaseSync(":memory:");
  const topic = addTopic(db, "team", { question: "How can database reads be improved?", origin: "user" }).topic;
  const finding = saveFinding(db, "team", { topicId: topic.id, text: "Use an index", sources: ["https://example.org"], confidence: 0.8, proposals: ["Add an index"] });
  return { db, topic, finding };
}

test("page defaults, complete ordering, persisted pin/dismiss and repeated installation", () => {
  const { db, topic, finding } = fixture();
  try {
    assert.deepEqual(researchPage(db, "team"), { topics: [topic], findings: [{ ...finding, pinned: false, dismissed: false, outcomes: [] }] });
    for (let i = 0; i < 55; i++) saveFinding(db, "team", { topicId: topic.id, text: `Finding ${i}`, sources: ["local"], confidence: 0.5 });
    let page = setResearchFindingPinned(db, "team", finding.id, true);
    assert.equal(page.findings.length, 56);
    assert.equal(page.findings[0].id, finding.id);
    const remaining = page.findings.slice(1).map((f) => f.id);
    dismissResearchFinding(db, "team", finding.id);
    installResearchPage(db);
    installResearchPage(db);
    page = researchPage(db, "team");
    assert.equal(page.findings[0].dismissed, true);
    assert.equal(page.findings[0].pinned, true);
    assert.deepEqual(page.findings.slice(1).map((f) => f.id), remaining);
    page = setResearchFindingPinned(db, "team", finding.id, false);
    assert.equal(page.findings.find((f) => f.id === finding.id)?.dismissed, true);
  } finally { db.close(); }
});

test("mutations reject foreign and missing findings and nonboolean pins", () => {
  const { db, finding } = fixture();
  try {
    for (const id of [finding.id, "missing"]) {
      assert.throws(() => setResearchFindingPinned(db, "other", id, true), /this project/);
      assert.throws(() => dismissResearchFinding(db, "other", id), /this project/);
      assert.throws(() => linkResearchFindingPlanItem(db, "other", id, "item"), /this project/);
    }
    assert.throws(() => setResearchFindingPinned(db, "team", finding.id, "yes" as unknown as boolean), /whether to pin/);
    assert.equal(researchPage(db, "team").findings[0].pinned, false);
  } finally { db.close(); }
});

test("outcomes require explicit provenance and actual persisted merge evidence", () => {
  const { db, finding } = fixture();
  try {
    installWorkLedger(db);
    const item = syncPlanItems(db, "team", "- [ ] Add an index", [])[0];
    const foreign = syncPlanItems(db, "other", "- [ ] Add an index", [])[0];
    assert.deepEqual(researchPage(db, "team").findings[0].outcomes, []);
    assert.throws(() => linkResearchFindingPlanItem(db, "team", finding.id, foreign.id), /plan item from this project/);
    assert.throws(() => linkResearchFindingPlanItem(db, "team", finding.id, "missing"), /plan item from this project/);
    linkResearchFindingPlanItem(db, "team", finding.id, item.id);
    linkResearchFindingPlanItem(db, "team", finding.id, item.id);
    const plan = { kind: "plan-item", planItemId: item.id, label: item.text };
    assert.deepEqual(researchPage(db, "team").findings[0].outcomes, [plan]);
    db.prepare("UPDATE team_plan_items SET state='done' WHERE id=?").run(item.id);
    assert.deepEqual(researchPage(db, "team").findings[0].outcomes, [plan]);
    const commit = "a".repeat(40);
    db.prepare("UPDATE team_plan_items SET merged_commit=? WHERE id=?").run(commit, item.id);
    assert.deepEqual(researchPage(db, "team").findings[0].outcomes, [plan, { kind: "merged-change", commit, label: item.text }]);
  } finally { db.close(); }
});

test("service resolves the project through the store before page operations", () => {
  const { db, finding } = fixture();
  try {
    const calls: string[] = [];
    const service = Object.create(CobbleService.prototype) as CobbleService;
    Object.assign(service, { store: { db, team(projectId: string) {
      calls.push(projectId);
      if (projectId !== "project") throw new Error("Team not found");
      return { id: "team" };
    } } });
    assert.equal(service.researchPage("project").findings.length, 1);
    assert.equal(service.setResearchFindingPinned("project", finding.id, true).findings[0].pinned, true);
    assert.equal(service.dismissResearchFinding("project", finding.id).findings[0].dismissed, true);
    assert.deepEqual(calls, ["project", "project", "project"]);
    assert.throws(() => service.researchPage("unknown"), /Team not found/);
  } finally { db.close(); }
});

test("research preload and main boundary preserve arguments and snapshots", async () => {
  const calls: unknown[][] = [];
  let api!: DesktopApi;
  const snapshot = { topics: [], findings: [] };
  runInNewContext(ts.transpileModule(readFileSync("src/main/preload.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText, {
    exports: {},
    require: (id: string) => {
      assert.equal(id, "electron");
      return {
        contextBridge: { exposeInMainWorld: (_: string, value: DesktopApi) => { api = value; } },
        ipcRenderer: { invoke: async (...args: unknown[]) => { calls.push(args); return snapshot; } },
      };
    },
  });
  assert.equal(await api.researchPage("project"), snapshot);
  assert.equal(await api.setResearchFindingPinned("project", "finding", false), snapshot);
  assert.equal(await api.dismissResearchFinding("project", "finding"), snapshot);
  assert.deepEqual(calls, [
    ["cobble:research-page", "project"],
    ["cobble:research-finding-pin", "project", "finding", false],
    ["cobble:research-finding-dismiss", "project", "finding"],
  ]);
  const main = readFileSync("src/main/main.ts", "utf8");
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const serviceCalls: unknown[][] = [];
  const service = Object.fromEntries(["researchPage", "setResearchFindingPinned", "dismissResearchFinding"].map((method) => [method, (...args: unknown[]) => {
    serviceCalls.push([method, ...args]); return snapshot;
  }]));
  const source = main.split(/\r?\n/).filter((line) => /handle\("research-(page|finding-pin|finding-dismiss)"/.test(line)).join("\n");
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler), service,
  });
  for (const args of calls) assert.equal(handlers.get(String(args[0]).replace("cobble:", ""))!({}, ...args.slice(1)), snapshot);
  assert.deepEqual(serviceCalls, [
    ["researchPage", "project"], ["setResearchFindingPinned", "project", "finding", false], ["dismissResearchFinding", "project", "finding"],
  ]);
});


test("research proposal provenance survives persistence and only accepted adoption creates outcomes", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "research-adoption-"));
  const service = new CobbleService(join(root, "db.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("Research", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const topic = addTopic(service.store.db, team.id, { question: "Which database changes help?", origin: "user" }).topic;
    const proposal = "- [ ] Add a lookup index -- done when: lookup test passes";
    const otherProposal = "- [ ] Add a cache -- done when: cache test passes";
    const source = saveFinding(service.store.db, team.id, { topicId: topic.id, text: "Lookup scans", sources: ["src/db.ts:10"], confidence: 0.9, proposals: [proposal] });
    const unrelated = saveFinding(service.store.db, team.id, { topicId: topic.id, text: "Cache reads", sources: ["src/cache.ts:10"], confidence: 0.8, proposals: [otherProposal] });
    let backlog = "";
    const internals = service as any;
    internals.planBacklog = async () => ({ text: backlog, source: "fixture" });
    internals.trackedWork = async () => [];
    internals.mergedCommits = async () => new Map();
    internals.addRoadmap = async (_goal: string, items: string[]) => {
      backlog += items.join("\n") + "\n";
      return { added: items, commit: "roadmap-only" };
    };
    await service.researchUpgrades(team.id, [proposal, otherProposal], source);
    const card = service.teamStore.projectChatMessages(team.id).at(-1)!;
    const persisted = service.teamStore.projectChatMessages(team.id).find((row) => row.id === card.id)!;
    assert.equal(Object.values(persisted.proposal!.researchFindingIds!).length, 1);
    assert.deepEqual(Object.values(persisted.proposal!.researchFindingIds!), [source.id]);
    assert.ok(researchPage(service.store.db, team.id).findings.every((row) => row.outcomes.length === 0));
    await service.addTeamProposalToBacklog(card.id);
    const page = researchPage(service.store.db, team.id);
    const outcomes = page.findings.find((row) => row.id === source.id)!.outcomes;
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].kind, "plan-item");
    assert.deepEqual(page.findings.find((row) => row.id === unrelated.id)!.outcomes, []);
    const item = outcomes[0] as { planItemId: string; label: string };
    assert.ok(service.store.db.prepare("SELECT id FROM team_plan_items WHERE id=?").get(item.planItemId));
    const commit = "b".repeat(40);
    service.store.db.prepare("UPDATE team_plan_items SET merged_commit=? WHERE id=?").run(commit, item.planItemId);
    assert.deepEqual(researchPage(service.store.db, team.id).findings.find((row) => row.id === source.id)!.outcomes[1], { kind: "merged-change", commit, label: item.label });
    await service.researchUpgrades(team.id, [otherProposal], unrelated);
    const rejected = service.teamStore.projectChatMessages(team.id).at(-1)!;
    service.teamStore.updateProjectChatProposal(team.id, rejected.id, { ...rejected.proposal!, status: "dismissed" });
    await assert.rejects(service.addTeamProposalToBacklog(rejected.id), /already been handled/);
    // Multi-finding round format has no per-proposal association: its source ID is withheld.
    await service.researchUpgrades(team.id, [otherProposal], { ...unrelated, id: undefined });
    const ambiguous = service.teamStore.projectChatMessages(team.id).at(-1)!;
    assert.deepEqual(ambiguous.proposal!.researchFindingIds, {});
    await service.addTeamProposalToBacklog(ambiguous.id);
    // Historical cards with equal plan text have no causal source metadata.
    const historical = service.teamStore.projectChat(team.id, { author: "agent", kind: "proposal", text: otherProposal, proposal: { goal: otherProposal, items: [otherProposal], status: "open" } });
    await service.addTeamProposalToBacklog(historical.id);
    assert.deepEqual(researchPage(service.store.db, team.id).findings.find((row) => row.id === unrelated.id)!.outcomes, []);
    backlog = "";
    const autoProposal = "- [ ] Batch writes -- done when: write test passes";
    const autoSource = saveFinding(service.store.db, team.id, { topicId: topic.id, text: "Many small writes", sources: ["src/db.ts:50"], confidence: 0.9, proposals: [autoProposal] });
    service.store.set(`teamAutoMode:${team.id}`, true);
    await service.researchUpgrades(team.id, [autoProposal], autoSource);
    assert.equal(researchPage(service.store.db, team.id).findings.find((row) => row.id === autoSource.id)!.outcomes[0]?.kind, "plan-item");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
