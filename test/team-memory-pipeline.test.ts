import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { autoCheckCommand, detectProjectChecks, relatedTests } from "../src/core/team/smart-check";
import { isScratchPath } from "../src/core/team/worktrees";
import {
  knowledgeSections,
  lessonCandidates,
  projectNotesText,
  similarWorkText,
} from "../src/core/team/project-knowledge";
import type { TeamRun, TeamTask } from "../src/core/team/types";

function project(pkg: object) {
  const root = mkdtempSync(join(tmpdir(), "cobble-check-"));
  mkdirSync(join(root, "src", "core"), { recursive: true });
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
  writeFileSync(join(root, "tsconfig.json"), "{}");
  writeFileSync(join(root, "src", "core", "work-ledger.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "src", "core", "other.ts"), "export const b = 1;\n");
  writeFileSync(join(root, "test", "ledger.test.ts"), 'import { a } from "../src/core/work-ledger";\n');
  writeFileSync(join(root, "test", "unrelated.test.ts"), 'import { b } from "../src/core/other";\n');
  return root;
}

test("the automatic check runs the typecheck and only the tests related to the change", async () => {
  const root = project({ scripts: { typecheck: "tsc --noEmit", test: "tsx --test test/*.test.ts" }, devDependencies: { typescript: "5" } });
  try {
    const checks = detectProjectChecks(root)!;
    assert.equal(checks.typecheck, "npm run typecheck");
    assert.deepEqual(await relatedTests(root, ["src/core/work-ledger.ts"], checks), ["test/ledger.test.ts"]);
    assert.equal(
      await autoCheckCommand(root, ["src/core/work-ledger.ts"]),
      'npm run typecheck && npx tsx --test "test/ledger.test.ts"',
    );
    assert.equal(
      await autoCheckCommand(root, ["test/unrelated.test.ts"]),
      'npm run typecheck && npx tsx --test "test/unrelated.test.ts"',
      "a changed test runs itself",
    );
    assert.equal(await autoCheckCommand(root, ["README.md"]), undefined, "documents need no check");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const vitest = project({ scripts: { test: "vitest" }, devDependencies: { vitest: "1" } });
  try {
    assert.equal(await autoCheckCommand(vitest, ["src/core/work-ledger.ts"]), 'npx vitest run "test/ledger.test.ts"', "no TypeScript here, so no typecheck");
  } finally {
    rmSync(vitest, { recursive: true, force: true });
  }
  const bare = mkdtempSync(join(tmpdir(), "cobble-check-"));
  try {
    assert.equal(await autoCheckCommand(bare, ["main.go"]), undefined, "no known tools: no check");
  } finally {
    rmSync(bare, { recursive: true, force: true });
  }
});

test("an agent's scratch copies are never committed; config folders are", () => {
  const base = new Set(["src", "test", ".github", "package.json"]);
  for (const scratch of [".validation-base/src/a.ts", ".validation-base.zip", ".common-failures/x.json", "dump.tar.gz"])
    assert.ok(isScratchPath(scratch, base), scratch);
  for (const kept of [".github/workflows/ci.yml", "src/a.ts", ".gitignore", ".common-failures.json", ".vscode/settings.json", "src/fixtures/sample.zip"])
    assert.ok(!isScratchPath(kept, base), kept);
  assert.ok(!isScratchPath(".tools/run.sh", new Set([".tools"])), "a dot folder the project already has is fine");
});

test("lessons are learned from workers' notes, merged when repeated, and given to later runs", () => {
  const notes =
    "Implemented the export. The internet relay test times out in the sandbox, so it is unrelated. src/core/service.ts must keep its CRLF line endings and non-UTF-8 bytes. All good.";
  const lessons = lessonCandidates(notes);
  assert.deepEqual(lessons, [
    "The internet relay test times out in the sandbox, so it is unrelated.",
    "src/core/service.ts must keep its CRLF line endings and non-UTF-8 bytes.",
  ]);
  const store = new Store(":memory:");
  const ts = new TeamStore(store);
  try {
    assert.equal(ts.learn("t", lessons, "r1 T1"), 2);
    assert.equal(ts.learn("t", ["The internet relay test times out in the sandbox again."], "r2 T3"), 0, "a repeat is merged");
    assert.equal(ts.learn("t", ["api_key=sk-ant-" + "x".repeat(30) + " must never be printed in logs"], "r3"), 1);
    const text = ts.lessons("t");
    assert.match(text, /^- The internet relay test times out in the sandbox, so it is unrelated\. \(seen 2 times\)/);
    assert.match(text, /CRLF line endings/);
    assert.doesNotMatch(text, /sk-ant-x/, "no keys in lessons");
    assert.equal(ts.lessons("other"), "", "each project has its own lessons");
  } finally {
    store.db.close();
  }
});

test("the planner sees the project's notes, lessons and similar earlier work", () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-notes-"));
  try {
    writeFileSync(join(root, "AGENTS.md"), "Run tests with npx tsx --test. Never edit dist/.\n");
    assert.ok(projectNotesText(root).startsWith("From AGENTS.md:\nRun tests with npx tsx --test. Never edit dist/."));
    assert.match(projectNotesText(root), /Project map:/);
    assert.equal(projectNotesText(join(root, "missing")), "");
    const now = "2026-11-21T00:00:00.000Z";
    const runs = [
      { id: "r1", state: "done", goal: "Backlog item: Clean data export: writes readable files — done when: x", createdAt: now, updatedAt: now },
      { id: "r2", state: "failed", goal: "Backlog item: Data export as CSV for teams — done when: y", createdAt: now, updatedAt: now },
      { id: "r3", state: "done", goal: "Backlog item: Dark mode toggle — done when: z", createdAt: now, updatedAt: now },
    ] as unknown as TeamRun[];
    const tasks: Record<string, TeamTask[]> = {
      r1: [{ id: "T1", state: "done", report: { files: ["src/core/data-export.ts"] } } as unknown as TeamTask],
      r2: [{ id: "T1", state: "failed", check: { passed: false } } as unknown as TeamTask],
    };
    const similar = similarWorkText("Backlog item: Export project data to a folder", runs, (id) => tasks[id] ?? []);
    assert.match(similar, /“Clean data export” — done; changed src\/core\/data-export\.ts/);
    assert.match(similar, /“Data export as CSV for teams” — failed, 1 task\(s\) failed a check on the way/);
    assert.doesNotMatch(similar, /Dark mode/);
    const sections = knowledgeSections({ notes: projectNotesText(root), lessons: "- a lesson", similar });
    assert.match(sections, /^## Project notes \(the repository's own guide; follow it\)\nFrom AGENTS\.md/);
    assert.match(sections, /## Lessons learned in this project/);
    assert.match(sections, /## Similar earlier work/);
    assert.equal(knowledgeSections({ notes: "", lessons: "" }), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("lessons can be seen, added and forgotten from the chat; one-off lessons fade after 30 days", async () => {
  const { lessonsText, learnLessons } = await import("../src/core/team/project-knowledge");
  const { parseControlCommand } = await import("../src/core/team/control-commands");
  assert.deepEqual(parseControlCommand("what have you learned?"), { kind: "lessons" });
  assert.deepEqual(parseControlCommand("forget lesson 2"), { kind: "forget-lesson", number: 2 });
  assert.deepEqual(parseControlCommand("remember: the relay test is slow on this PC"), { kind: "add-lesson", text: "the relay test is slow on this PC" });
  const store = new Store(":memory:");
  const ts = new TeamStore(store);
  try {
    const old = "2026-09-01T00:00:00.000Z";
    learnLessons(store.db, "t", ["Old one-off: the export test needs a temp folder."], "r1", old);
    learnLessons(store.db, "t", ["Old but repeated: service.ts must keep its CRLF line endings."], "r1", old);
    learnLessons(store.db, "t", ["Old but repeated: service.ts must keep its CRLF line endings again."], "r2", old);
    ts.learn("t", ["Always ask before deploying anything to production servers."], "you");
    const now = Date.parse("2026-11-21T00:00:00.000Z");
    const text = lessonsText(store.db, "t", 12, now);
    assert.doesNotMatch(text, /one-off/, "a one-off lesson not seen for 30 days fades");
    assert.match(text, /CRLF line endings\. \(seen 2 times\)/);
    assert.match(text, /Always ask before deploying/);
    const list = ts.lessonList("t");
    assert.equal(list.length, 3, "the full list keeps everything");
    assert.ok(ts.forgetLesson("t", list[0]!.id));
    assert.equal(ts.lessonList("t").length, 2);
  } finally {
    store.db.close();
  }
});

test("screen or app changes also run the project's smoke check", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-smoke-check-"));
  try {
    mkdirSync(join(root, "src", "renderer"), { recursive: true });
    mkdirSync(join(root, "test"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { typecheck: "tsc", test: "tsx --test test/*.test.ts", "test:desktop": "node smoke.mjs" } }));
    writeFileSync(join(root, "src", "renderer", "panel.tsx"), "export const a = 1;\n");
    writeFileSync(join(root, "src", "core.ts"), "export const b = 1;\n");
    assert.equal(await autoCheckCommand(root, ["src/renderer/panel.tsx"]), "npm run typecheck && npm run test:desktop");
    assert.equal(await autoCheckCommand(root, ["src/core.ts"]), "npm run typecheck", "core-only changes skip the slow smoke check");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
