import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pickResearchItems, researchItem } from "../src/core/research/proposals";
import { CobbleService } from "../src/core/service";

test("a research suggestion becomes a plan item with its sources; the cap and planned work are respected", () => {
  assert.equal(
    researchItem("- [ ] Batch the orders requests — done when: test passes in test/orders.test.ts", { text: "40 requests", sources: ["src/orders.tsx:12", "dataset:orders"], confidence: 0.8, createdAt: new Date().toISOString() }),
    "- [ ] Proposed by research: Batch the orders requests (sources: src/orders.tsx:12, dataset:orders) — done when: test passes in test/orders.test.ts",
  );
  assert.equal(researchItem("make it faster"), null, "a suggestion needs a done-when");
  const open = ["Proposed by research: A — done when: a", "Proposed by research: B — done when: b", "Other — done when: c"];
  assert.deepEqual(
    pickResearchItems(["- [ ] New idea one — done when: x", "- [ ] New idea two — done when: y"], { openItems: open, planned: [] }).length,
    1,
    "only one more fits under the cap of three",
  );
  assert.deepEqual(
    pickResearchItems(["- [ ] Batch the orders page requests — done when: x"], { openItems: [], planned: [{ key: "k", text: "Batch the orders page requests into one", state: "open" }] }),
    [],
    "already planned work is not proposed",
  );
});

test("after a research round, a suggestion is offered in Your chat, or added by itself in auto mode", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-research-up-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const s = service as unknown as Record<string, unknown>;
    s.planBacklog = async () => ({ text: "- [ ] Other — done when: c\n", source: "x" });
    s.trackedWork = async () => [];
    const added: unknown[][] = [];
    (s.autopilot as { addRoadmap: (...args: unknown[]) => Promise<unknown> }).addRoadmap =
      async (...args: unknown[]) => (added.push(args.slice(2)), { commit: "c", added: args[3] });
    const finding = { text: "Most orders come from Pune", sources: ["dataset:orders"], confidence: 0.8, createdAt: new Date().toISOString() };
    assert.equal(await service.researchUpgrades(team.id, ["- [ ] Old idea -- done when: tested"], { ...finding, createdAt: "2020-01-01T00:00:00Z" }), "", "stale findings cannot authorize a proposal");
    const note = await service.researchUpgrades(team.id, ["- [ ] Show a Pune banner — done when: test passes in test/banner.test.ts"], finding);
    assert.match(note, /Its suggestion is below/);
    const card = service.teamStore.projectChatMessages(team.id).at(-1)!;
    assert.equal(card.kind, "proposal");
    assert.match(card.proposal!.items![0]!, /^- \[ \] Proposed by research: Show a Pune banner \(sources: dataset:orders\)/);
    assert.equal(added.length, 0);
    service.store.set(`teamAutoMode:${team.id}`, true);
    assert.match(await service.researchUpgrades(team.id, ["- [ ] Show a Delhi banner — done when: test passes in test/delhi.test.ts"], finding), /Auto mode put its suggestion into the build plan/);
    assert.match((added[0]![1] as string[])[0]!, /^- \[ \] Proposed by research: Show a Delhi banner/);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
