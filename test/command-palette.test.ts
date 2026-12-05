import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { paletteItems, searchPalette } from "../src/core/palette";
import { PaletteList, paletteKey, runPaletteItem } from "../src/renderer/command-palette";
import { CobbleService } from "../src/core/service";

const items = paletteItems({
  runs: [{ id: "abcdef12-3456", goal: "Backlog item: Stage report: a screen — done when: x", state: "done" }],
  planItems: ["- [ ] Command palette: Ctrl+K opens a search box — done when: y"],
  files: ["src/core/stage/runner.ts", "src/renderer/git-panel.tsx", "docs/BACKLOG.md"],
});

test("commands, screens, runs, plan items and files are found by typing", () => {
  assert.equal(searchPalette(items, "agent health")[0]!.label, "Agent health");
  assert.deepEqual(searchPalette(items, "agent health").map((i) => i.kind).slice(0, 2), ["command", "screen"], "the command first, then the screen");
  assert.equal(searchPalette(items, "stage")[0]!.label, "Stage report", "a label that starts with what you typed comes first");
  assert.ok(searchPalette(items, "stage").slice(0, 3).some((i) => i.value === "run the stage"));
  assert.ok(searchPalette(items, "stage").some((i) => i.kind === "run" && i.label === "Stage report"));
  assert.ok(searchPalette(items, "runner").some((i) => i.kind === "file" && i.value === "src/core/stage/runner.ts"));
  assert.ok(searchPalette(items, "git panel").some((i) => i.kind === "file"), "words may match the path");
  assert.ok(searchPalette(items, "palette").some((i) => i.kind === "plan" && i.label === "Command palette"));
  assert.ok(searchPalette(items, "abcdef12").some((i) => i.kind === "run"), "a run by its id");
  assert.deepEqual(searchPalette(items, "zzzz"), []);
  assert.ok(searchPalette(items, "").every((i) => i.kind === "command" || i.kind === "screen"), "nothing typed: commands and screens");
});

test("keyboard selection moves, wraps, chooses and closes", () => {
  assert.deepEqual(paletteKey("ArrowDown", 0, 3), { active: 1 });
  assert.deepEqual(paletteKey("ArrowDown", 2, 3), { active: 0 }, "wraps to the top");
  assert.deepEqual(paletteKey("ArrowUp", 0, 3), { active: 2 }, "wraps to the bottom");
  assert.deepEqual(paletteKey("Enter", 1, 3), { active: 1, choose: true });
  assert.deepEqual(paletteKey("Enter", 0, 0), { active: 0, choose: false }, "nothing to choose");
  assert.deepEqual(paletteKey("Escape", 1, 3), { active: 1, close: true });
  const html = renderToStaticMarkup(React.createElement(PaletteList, { results: searchPalette(items, "local stage"), active: 0, onChoose: () => undefined }));
  assert.match(html, /<li role="option" aria-selected="false" class=""><span class="palette-kind">Command<\/span><span class="palette-label">Run the local stage<\/span>/);
  assert.match(html, /<li role="option" aria-selected="true" class="is-active">/);
});

test("the chosen command runs: commands go to the chat, runs show their logs, files open in the viewer", async () => {
  const sent: string[] = [];
  const opened: string[] = [];
  const api = { sendTeamChat: async (_: string | null, text: string) => void sent.push(text), openProjectFile: async (p: string) => void opened.push(p) };
  await runPaletteItem(searchPalette(items, "agent health")[0]!, api);
  await runPaletteItem(searchPalette(items, "abcdef12")[0]!, api);
  await runPaletteItem(searchPalette(items, "runner")[0]!, api);
  assert.deepEqual(sent, ["how are the agents?", "logs abcdef12"]);
  assert.deepEqual(opened, [], "files open in the app's own viewer, not another app");
});

test("the palette's data comes from the project, and only project files can be opened", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-palette-"));
  const service = new CobbleService(join(root, ".c.sqlite"), undefined, { teamWorktreeRoot: join(root, ".trees"), teamAdapters: {} });
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const source = await service.paletteSource(team.id);
    assert.deepEqual(source.runs, []);
    assert.ok(Array.isArray(source.files));
    assert.equal(service.projectFilePath("src/a.ts", team.id), join(root, "src", "a.ts"));
    assert.equal(service.projectFilePath("../outside.txt", team.id), null, "never outside the project");
    assert.equal(service.projectFilePath("C:\\Windows\\win.ini", team.id), null);
    assert.equal(service.projectFilePath("src/missing.ts", team.id), null);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
