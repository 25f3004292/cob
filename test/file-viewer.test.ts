import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fileReference, fileTree, fileView, highlightLine } from "../src/core/file-viewer";
import { CodeView, FileTreeView, matchFiles } from "../src/renderer/file-viewer-panel";
import { CobbleService } from "../src/core/service";

test("the tree lists folders first, then files", () => {
  const tree = fileTree(["src/b.ts", "README.md", "src/core/a.ts", "docs/x.md"]);
  assert.deepEqual(tree.map((n) => n.name), ["docs", "src", "README.md"]);
  assert.deepEqual(tree[1]!.children!.map((n) => n.name), ["core", "b.ts"]);
  const html = renderToStaticMarkup(React.createElement(FileTreeView, { nodes: tree, open: new Set(["src"]), onToggle: () => undefined, onOpen: () => undefined, selected: "src/b.ts" }));
  assert.match(html, /aria-expanded="false">▸ docs<\/button>/);
  assert.match(html, /aria-expanded="true">▾ src<\/button><ul class="file-tree">/);
  assert.match(html, /<li class="is-file is-selected"><button type="button">b\.ts<\/button>/);
  assert.doesNotMatch(html, /x\.md/, "closed folders stay closed");
  assert.deepEqual(matchFiles(tree, "core a"), ["src/core/a.ts"]);
});

test("a file opens at a line, with simple highlighting", () => {
  const view = fileView("src/a.ts", Buffer.from('// greet\nexport const name = "Ada";\nreturn 42;\n'));
  assert.equal(view.language, "ts");
  const html = renderToStaticMarkup(React.createElement(CodeView, { file: view, line: 2 }));
  assert.match(html, /<div id="code-line-2" class="code-line is-target"><span class="code-number">2<\/span>/);
  assert.match(html, /<span class="tok-comment">\/\/ greet<\/span>/);
  assert.match(html, /<span class="tok-keyword">export<\/span> <span class="tok-keyword">const<\/span> name = <span class="tok-string">&quot;Ada&quot;<\/span>;/);
  assert.match(html, /<span class="tok-number">42<\/span>/);
  assert.deepEqual(highlightLine("x = 'a' # note", "py").map((t) => t.kind), ["plain", "string", "plain", "comment"]);
  assert.equal(fileView("img.png", Buffer.from([0x89, 0x50, 0, 1])).binary, true);
  assert.match(renderToStaticMarkup(React.createElement(CodeView, { file: fileView("img.png", Buffer.from([0, 1])) })), /not text/);
  assert.equal(fileView("big.txt", Buffer.alloc(20, 65), 10).truncated, true);
});

test("chat text like `src/x.ts:12` is a link to the file", () => {
  assert.deepEqual(fileReference("src/core/service.ts:120"), { path: "src/core/service.ts", line: 120 });
  assert.deepEqual(fileReference("docs/BACKLOG.md"), { path: "docs/BACKLOG.md" });
  assert.equal(fileReference("npm run build"), null);
  assert.equal(fileReference("package.json"), null, "a bare name is too vague to link");
  assert.equal(fileReference("../secret/x.ts"), null);
});

test("a symbol is found through the code index, and project files are read safely", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-files-"));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, stdio: "ignore" });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "runner.ts"), "/** Hosts the project. */\nexport class StageRunner {}\n\nexport function freePort() {}\n");
  writeFileSync(join(root, ".env"), "TOKEN=secret\n");
  git("init", "-q");
  git("add", "src/runner.ts");
  git("commit", "-qm", "init");
  const service = new CobbleService(join(root, ".c.sqlite"), undefined, { teamWorktreeRoot: join(root, ".trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    await service.refreshDocs(team.id, true);
    const hits = service.findProjectSymbols("StageRun", team.id);
    assert.deepEqual(hits[0], { name: "StageRunner", kind: "class", path: "src/runner.ts", line: 2 });
    assert.equal(service.findProjectSymbols("free", team.id)[0]!.line, 4);
    assert.deepEqual(service.findProjectSymbols("a b; DROP", team.id), [], "only names are searched");
    const tree = await service.projectFileTree(team.id);
    assert.deepEqual(tree.map((n) => n.name), ["src"]);
    const file = await service.readProjectFile("src/runner.ts", team.id);
    assert.equal(file.lines[1], "export class StageRunner {}");
    await assert.rejects(service.readProjectFile(".env", team.id), /not in this project/, "secret files are never shown");
    await assert.rejects(service.readProjectFile("../outside.ts", team.id), /not in this project/);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
