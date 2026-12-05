import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { chunkDocument, indexablePath, indexWorkspaceDocs } from "../src/core/team/doc-index";
import { ProjectChat, parseProjectChatReply } from "../src/core/team/project-chat";
import { AnswerSources, confidenceWord, sourceLabel } from "../src/renderer/team-chat";
import type { TeamChatMessage } from "../src/core/team/types";

const KEY = `sk-ant-${"b".repeat(30)}`;

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "cobble-docs-"));
  mkdirSync(join(root, "docs"));
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, "README.md"), "# Shop\n\nThe shop sells handmade lamps.\n\n## Shipping\n\nWe ship to India and Nepal within 5 days.\n");
  writeFileSync(join(root, "docs", "suppliers.csv"), `name,city,lead_days\nBrightCo,Pune,12\nLumen,Delhi,30\napi_key=${KEY}\n`);
  writeFileSync(join(root, ".env"), `SECRET=${KEY}\n`);
  writeFileSync(join(root, "node_modules", "pkg", "README.md"), "dependency readme about lamps\n");
  writeFileSync(join(root, "package-lock.json"), "{}");
  return root;
}

test("which files are read: documents yes; secrets, dependencies and lock files no", () => {
  for (const ok of ["README.md", "docs/plan.mdx", "data/orders.csv", "notes.txt", "config/schedule.yaml"])
    assert.ok(indexablePath(ok), ok);
  for (const no of [".env", ".env.local", "secrets/key.pem", "package-lock.json", "src/app.ts", "photo.png"])
    assert.ok(!indexablePath(no), no);
});

test("documents are split at headings, each chunk with its first line", () => {
  const chunks = chunkDocument("# A\nintro\n\n## B\nline b1\nline b2\n");
  assert.deepEqual(chunks.map((c) => [c.line, c.text.split("\n")[0]]), [[1, "# A"], [4, "## B"]]);
  const long = chunkDocument("x".repeat(3000), 1200);
  assert.ok(long.length >= 3 && long.every((c) => c.text.length <= 1200));
});

test("the project's documents are searchable with file and line, kept current, private data out", async () => {
  const root = workspace();
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", root);
  const ts = new TeamStore(store);
  try {
    const first = await indexWorkspaceDocs(store.db, team.id, root);
    assert.equal(first.files, 2, "README.md and docs/suppliers.csv only");
    const ship = ts.search(team.id, "where do we ship");
    assert.equal(ship[0]!.kind, "doc");
    assert.equal(ship[0]!.ref, "README.md:5");
    assert.match(ship[0]!.text, /India and Nepal/);
    assert.equal(ts.search(team.id, "dependency")[0], undefined, "node_modules is not read");
    const all = JSON.stringify(store.db.prepare("SELECT text FROM team_search").all());
    assert.ok(!all.includes("sk-ant-"), "keys never stored");
    assert.ok(all.includes("BrightCo"));
    // Unchanged files are not read again.
    assert.equal((await indexWorkspaceDocs(store.db, team.id, root)).updated, 0);
    // A changed file is read again; a deleted one leaves the index.
    writeFileSync(join(root, "README.md"), "# Shop\n\nWe now ship to Bhutan too.\n");
    const later = new Date(Date.now() + 5000);
    utimesSync(join(root, "README.md"), later, later);
    unlinkSync(join(root, "docs", "suppliers.csv"));
    const again = await indexWorkspaceDocs(store.db, team.id, root);
    assert.deepEqual([again.updated, again.removed], [1, 1]);
    assert.match(ts.search(team.id, "bhutan")[0]!.text, /Bhutan/);
    assert.equal(ts.search(team.id, "nepal").length, 0);
    assert.equal(ts.search(team.id, "brightco").length, 0);
  } finally {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("answers cite numbered sources and say how sure they are", async () => {
  const parsed = parseProjectChatReply(
    'We ship to India and Nepal [S1].\n```cobble-meta\n{"confidence":1.7,"sources":["S1","S9","bad"]}\n```',
  );
  assert.equal(parsed.prose, "We ship to India and Nepal [S1].");
  assert.equal(parsed.confidence, 1, "clamped to 0..1");
  assert.deepEqual(parsed.cited, ["S1", "S9"]);
  assert.equal(parseProjectChatReply("no meta here").confidence, undefined);

  const root = workspace();
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", root);
  const ts = new TeamStore(store);
  const prompts: string[] = [];
  try {
    const chat = new ProjectChat({
      teamStore: ts,
      team: (id) => store.team(id),
      backlog: async () => "",
      refreshDocs: (id) => indexWorkspaceDocs(store.db, id, root),
      plannerAdapter: () => ({
        agent: "claude",
        adapter: {
          id: "claude",
          detect: async () => ({ agent: "claude", installed: true }),
          run: async (input) => {
            prompts.push(input.prompt);
            return { exitCode: 0, durationMs: 1, finalText: 'We ship to India and Nepal within 5 days [S1].\n```cobble-meta\n{"confidence":0.9,"sources":["S1"]}\n```' };
          },
        },
      }),
    });
    const { reply } = await chat.ask(team.id, "where do we ship to?");
    assert.match(prompts[0]!, /\[S1\] From README\.md:5: ## Shipping/);
    assert.match(prompts[0]!, /cite it right after the fact like \[S2\]/);
    assert.equal(reply.text, "We ship to India and Nepal within 5 days [S1].");
    assert.equal(reply.confidence, 0.9);
    assert.equal(reply.sources![0]!.id, "S1");
    assert.match(reply.sources![0]!.text, /^From README\.md:5:/);
  } finally {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the chat shows the sources used and the confidence", () => {
  assert.equal(sourceLabel("From docs/suppliers.csv:1: name,city"), "docs/suppliers.csv:1");
  assert.equal(sourceLabel("Decided (2026-11-20): Which provider? -> Stripe"), "Decided (2026-11-20)");
  assert.deepEqual([0.9, 0.5, 0.2].map(confidenceWord), ["high", "medium", "low"]);
  const html = renderToStaticMarkup(
    React.createElement(AnswerSources, {
      message: { sources: [{ id: "S1", text: "From README.md:5: ## Shipping" }], confidence: 0.9 } as TeamChatMessage,
    }),
  );
  assert.match(html, /Sources: S1 README\.md:5 — confidence high/);
  assert.match(html, /<strong>S1<\/strong> From README\.md:5: ## Shipping/);
  assert.equal(renderToStaticMarkup(React.createElement(AnswerSources, { message: {} as TeamChatMessage })), "");
});

test("code is indexed by its symbols, so 'where is X handled' finds the file and line", async () => {
  const { codeSymbols, indexableCode } = await import("../src/core/team/doc-index");
  assert.ok(indexableCode("src/renderer/team-chat.tsx"));
  assert.ok(indexableCode("app/models.py"));
  assert.ok(!indexableCode("src/types.d.ts"));
  assert.ok(!indexableCode("dist/app.min.js"));
  const symbols = codeSymbols(
    "import x from 'y';\n/** Sends what you typed and empties the box at once. */\nexport async function sendComposer(a: string) {}\nexport class ChatBox {}\n",
    "src/renderer/chat-composer.ts",
  );
  assert.deepEqual(symbols.map((s) => s.line), [3, 4]);
  assert.equal(symbols[0]!.text, "sendComposer (function) in src/renderer/chat-composer.ts:3: export async function sendComposer(a: string) {} — Sends what you typed and empties the box at once.");
  const root = workspace();
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "chat-input.ts"), "/** Handles the chat input: clears it after sending. */\nexport function handleChatInput() {}\n");
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", root);
  const ts = new TeamStore(store);
  try {
    await indexWorkspaceDocs(store.db, team.id, root);
    const hit = ts.search(team.id, "where is the chat input handled")[0]!;
    assert.equal(hit.kind, "code");
    assert.equal(hit.ref, "src/chat-input.ts:2");
  } finally {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("meaning search finds a match without shared words; keyword search alone without a model", async () => {
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", "");
  const ts = new TeamStore(store);
  try {
    ts.projectChat(team.id, { author: "user", kind: "message", text: "The payment page charges customers twice" });
    ts.projectChat(team.id, { author: "user", kind: "message", text: "Dark mode colours look washed out" });
    // A fake model: money words point one way, colour words another.
    const embed = async (texts: string[]) =>
      texts.map((t) => (/payment|charges|billing|invoice|money/i.test(t) ? [1, 0] : /colour|dark|theme/i.test(t) ? [0, 1] : [0.5, 0.5]));
    assert.equal(await ts.embedSearchRows(team.id, embed), 2);
    assert.equal(await ts.embedSearchRows(team.id, embed), 0, "already embedded");
    const meaning = await ts.searchHybrid(team.id, "billing invoice bug", 3, embed);
    assert.match(meaning[0]!.text, /charges customers twice/, "found by meaning, no shared words");
    assert.deepEqual(await ts.searchHybrid(team.id, "billing invoice bug", 3), [], "no model: keyword search only");
  } finally {
    store.db.close();
  }
});
