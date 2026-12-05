import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DatabaseSync } from "node:sqlite";
import { CobbleService } from "../src/core/service";
import { installWorkLedger, planItems } from "../src/core/team/work-ledger";
import { BuildPlanPanel } from "../src/renderer/build-plan-panel";
import { researchPlanItemTarget } from "../src/renderer/research-panel";

async function fixture() {
  const db = new DatabaseSync(":memory:");
  installWorkLedger(db);
  const service = {
    store: { db },
    teamStore: { runs: () => [] },
    planBacklog: async () => ({
      text: "- [ ] Same heading: first distinct item\n- [ ] Same heading: second distinct item",
      source: "test",
    }),
  };
  const view = await CobbleService.prototype.teamBuildPlan.call(
    service as unknown as CobbleService,
    "project-team",
  );
  return { db, view };
}

test("build plan API exposes persisted IDs without changing shortened labels", async () => {
  const { db, view } = await fixture();
  try {
    const rows = planItems(db, "project-team");
    assert.equal(rows.length, 2);
    assert.deepEqual(
      view.next.map((item) => item.id),
      rows.map((item) => item.id),
    );
    assert.deepEqual(
      view.next.map((item) => item.label),
      ["Same heading", "Same heading"],
    );
    assert.notEqual(view.next[0].id, view.next[1].id);
  } finally {
    db.close();
  }
});

test("Research destination selects only the exact persisted build-plan ID", async () => {
  const { db, view } = await fixture();
  try {
    const id = view.next[1].id!;
    const html = renderToStaticMarkup(
      React.createElement(BuildPlanPanel, {
        initial: view,
        selectedPlanItemId: id,
      }),
    );
    assert.ok(
      html.includes(
        `id="${researchPlanItemTarget(id)}" tabindex="-1" aria-current="true"`,
      ),
    );
    assert.equal((html.match(/aria-current="true"/g) ?? []).length, 1);
    assert.doesNotMatch(html, /no longer in the current build plan/);
    const missing = renderToStaticMarkup(
      React.createElement(BuildPlanPanel, {
        initial: view,
        selectedPlanItemId: "missing-persisted-id",
      }),
    );
    assert.match(
      missing,
      /role="status">This item is no longer in the current build plan/,
    );
    assert.doesNotMatch(missing, /aria-current="true"/);
  } finally {
    db.close();
  }
});
