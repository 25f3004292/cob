import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryView } from "../src/renderer/memory-panel";
import { CobbleService } from "../src/core/service";

test("the Memory page shows lessons with their counts, the notes file, and adds and forgets lessons", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-memory-"));
  writeFileSync(join(root, "AGENTS.md"), "Run tests with npx tsx --test.\n");
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    service.teamStore.learn(team.id, ["The relay test times out in the sandbox, so it is unrelated."], "r1 T1");
    service.teamStore.learn(team.id, ["The relay test times out in the sandbox again."], "r2 T3");
    service.addLesson("Always ask before deploying anything to production.");
    let page = service.memoryPage(team.id);
    assert.deepEqual(page.notesFiles, ["AGENTS.md"]);
    assert.equal(page.lessons.length, 2);
    const relay = page.lessons.find((l) => /relay/.test(l.text))!;
    assert.equal(relay.hits, 2);

    const html = renderToStaticMarkup(React.createElement(MemoryView, { page, onForget: () => undefined, onAdd: () => undefined }));
    assert.match(html, /The team reads AGENTS\.md from the project\./);
    assert.match(html, /The relay test times out in the sandbox, so it is unrelated\.<\/span><span class="memory-meta">seen 2 times · last/);
    assert.match(html, /seen once · last .* · from you/);
    assert.match(html, /aria-label="Forget: Always ask before deploying anything to production\.">Forget<\/button>/);
    assert.match(html, /<input [^>]*aria-label="New lesson"/);

    assert.equal(service.forgetLesson(relay.id, team.id), true);
    page = service.memoryPage(team.id);
    assert.deepEqual(page.lessons.map((l) => l.source), ["you"]);
    assert.throws(() => service.addLesson("too short"), /Write the lesson in a sentence/);
    const empty = renderToStaticMarkup(React.createElement(MemoryView, { page: { lessons: [], notesFiles: [], similar: "" }, onForget: () => undefined, onAdd: () => undefined }));
    assert.match(empty, /no notes file for agents/);
    assert.match(empty, /No lessons yet/);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
