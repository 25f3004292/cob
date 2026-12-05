import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { editorGotoArgs, fileReference, fileReferencesIn, fileView } from "../src/core/file-viewer";
import { ChatText } from "../src/renderer/team-chat";
import { CodeView } from "../src/renderer/file-viewer-panel";
import { CobbleService } from "../src/core/service";

test("file:line is found in chat text, and not in web addresses or times", () => {
  assert.deepEqual(fileReference("src/a.ts:12:5"), { path: "src/a.ts", line: 12, column: 5 });
  const refs = fileReferencesIn("The error is in src/core/stage/runner.ts:84:3 (see also test/stage-runner.test.ts). Meeting at 10:30, docs at https://example.com/src/a.ts:12 and example.com/x/y.ts.");
  assert.deepEqual(refs.map((r) => r.ref), [
    { path: "src/core/stage/runner.ts", line: 84, column: 3 },
    { path: "test/stage-runner.test.ts" },
  ]);
  assert.deepEqual(fileReferencesIn("version 1.2.3 at 10:30:15 and a.ts alone"), [], "times and bare names are not links");
});

test("chat renders file references as links, in plain text and code", () => {
  const html = renderToStaticMarkup(React.createElement(ChatText, { text: "Fixed in src/a.ts:12 and `src/b.ts:3:1`." }));
  assert.match(html, /<button type="button" class="file-link">src\/a\.ts:12<\/button>/);
  assert.match(html, /<button type="button" class="file-link"><code>src\/b\.ts:3:1<\/code><\/button>/);
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(ChatText, { text: "See https://x.dev/src/a.ts:12" })), /file-link/);
});

test("the editor opens the file at the line; otherwise the viewer marks the line", () => {
  assert.deepEqual(editorGotoArgs("C:\\p\\src\\a.ts", 12, 5), ["-g", "C:\\p\\src\\a.ts:12:5"]);
  assert.deepEqual(editorGotoArgs("C:\\p\\src\\a.ts"), ["-g", "C:\\p\\src\\a.ts"]);
  const text = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n");
  const html = renderToStaticMarkup(React.createElement(CodeView, { file: fileView("src/a.ts", Buffer.from(text)), line: 30 }));
  assert.match(html, /<div id="code-line-30" class="code-line is-target">/);
});

test("only files inside the project open", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-file-links-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "x\n");
  const service = new CobbleService(join(root, ".c.sqlite"), undefined, { teamWorktreeRoot: join(root, ".trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    assert.equal(service.projectFilePath("src/a.ts", team.id), join(root, "src", "a.ts"));
    assert.equal(service.projectFilePath("../../Windows/win.ini", team.id), null);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
