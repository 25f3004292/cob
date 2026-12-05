import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { errorFixItem, fixRequest, parseErrors, spotsText } from "../src/core/team/error-fix";
import { describeControlCommand, needsConfirmation, parseControlCommand } from "../src/core/team/control-commands";

test("error output becomes exact places: TypeScript, esbuild, node:test, Python, Go, stack traces", () => {
  const root = "C:\\work\\shop";
  const output = [
    "src/core/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/core/a.ts(12,5): error TS2322: duplicate line is dropped",
    "✘ [ERROR] Expected \";\" but found \"}\"",
    "",
    "    src/renderer/b.tsx:40:2:",
    "  location: 'C:\\work\\shop\\test\\c.test.ts:7:3'",
    '  File "app/models.py", line 33, in save',
    "./cmd/main.go:9:2: undefined: handler",
    "    at render (src/renderer/b.tsx:41:9)",
    "    at Module._compile (node:internal/modules/cjs/loader:1100:14)",
    "    at x (C:\\work\\shop\\node_modules\\lib\\index.js:1:1)",
  ].join("\n");
  const spots = parseErrors(output, root);
  assert.deepEqual(
    spots.map((s) => `${s.file}:${s.line}`),
    ["src/core/a.ts:12", "src/renderer/b.tsx:40", "test/c.test.ts:7", "app/models.py:33", "cmd/main.go:9", "src/renderer/b.tsx:41"],
  );
  assert.equal(spots[0]!.message, "TS2322: Type 'string' is not assignable to type 'number'.");
  assert.equal(spots[1]!.message, 'Expected ";" but found "}"');
  assert.match(spotsText(spots.slice(0, 1)), /^- src\/core\/a\.ts:12:5 — TS2322/);
  assert.deepEqual(parseErrors("everything is fine"), []);
});

test("a failing command becomes a fix item for the front of the plan", () => {
  const spots = parseErrors("src/a.ts(3,7): error TS2304: Cannot find name 'x'.\nsrc/b.ts(9,1): error TS1005: ';' expected.");
  const item = errorFixItem("npm run typecheck", "", spots, "the typecheck");
  assert.equal(
    item,
    "- [ ] Reported by Cobble: fix the typecheck `npm run typecheck`: TS2304: Cannot find name 'x'. at src/a.ts:3 (and 1 more place: src/b.ts:9). Start from src/a.ts, src/b.ts. Fix the cause, never weaken or skip the check. — done when: `npm run typecheck` passes.",
  );
  assert.match(errorFixItem("make", "line one\nboom: it broke\n", []), /fix the failing command `make`: boom: it broke\./);
});

test("plain requests name the command; a command you type is confirmed first", () => {
  const scripts = { build: "vite build", test: "vitest", typecheck: "tsc" };
  assert.deepEqual(fixRequest("fix the build", scripts), { command: "npm run build", what: "the build" });
  assert.deepEqual(fixRequest("please fix the tests", scripts), { command: "npm test", what: "the tests" });
  assert.deepEqual(fixRequest("fix types", scripts), { command: "npm run typecheck", what: "the typecheck" });
  assert.deepEqual(fixRequest("fix: cargo test", scripts), { command: "cargo test", what: "the failing command" });
  assert.equal(fixRequest("fix the lint", scripts), null, "no lint script");
  assert.equal(fixRequest("fix the pebble button", scripts), null, "a bug report is not a command");
  const typed = parseControlCommand("fix: npm run lint")!;
  assert.deepEqual(typed, { kind: "fix", text: "fix: npm run lint", explicit: true });
  assert.equal(needsConfirmation(typed), true);
  assert.match(describeControlCommand(typed), /^Run `npm run lint` and put a fix for its errors first\?$/);
  const plain = parseControlCommand("fix the build")!;
  assert.equal(plain.kind, "fix");
  assert.equal(needsConfirmation(plain), false);
  assert.equal(parseControlCommand("fix the chat scroll bug"), null);
});

test("fix the build: runs it, lists the places, puts the fix first once; a pass needs nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-fix-"));
  writeFileSync(join(root, "fail.mjs"), "console.error(\"src/app.ts(3,7): error TS2304: Cannot find name 'x'.\"); process.exit(1);\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { build: "node fail.mjs", test: "node -e \"process.exit(0)\"" } }));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const added: unknown[][] = [];
    (service as unknown as { addRoadmap: (...a: unknown[]) => Promise<object> }).addRoadmap = async (...args) => {
      added.push(args);
      return { commit: "c", added: args[1] };
    };
    const first = await service.fixFailing("fix the build");
    assert.match(first, /^`npm run build` fails here:\n- src\/app\.ts:3:7 — TS2304: Cannot find name 'x'\.\nI put the fix at the front of the build plan/);
    assert.equal(added.length, 1);
    assert.deepEqual(added[0]![3], { front: true });
    assert.match((added[0]![1] as string[])[0]!, /^- \[ \] Reported by Cobble: fix the build `npm run build`: TS2304/);
    assert.match(await service.fixFailing("fix the build"), /already in the build plan/);
    assert.equal(added.length, 1, "the same failure is added once");
    assert.equal(await service.fixFailing("fix the tests"), "`npm test` passes now, so there is nothing to fix.");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed app update puts what broke at the front of the plan", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-fix-update-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const added: unknown[][] = [];
    (service as unknown as { addRoadmap: (...a: unknown[]) => Promise<object> }).addRoadmap = async (...args) => {
      added.push(args);
      return { commit: "c", added: args[1] };
    };
    await (service as unknown as { fixFailedUpdate: (id: string, r: object) => Promise<void> }).fixFailedUpdate(team.id, {
      status: "failed",
      steps: [
        { name: "typecheck", passed: true, output: "" },
        { name: "tests", passed: false, failedFiles: ["test/a.test.ts"], output: "== test/a.test.ts ==\n  location: 'test/a.test.ts:12:3'\n" },
      ],
    });
    const item = (added[0]![1] as string[])[0]!;
    assert.match(item, /fix the tests that blocked the app update `npx tsx --test "test\/a\.test\.ts"`: test failed here at test\/a\.test\.ts:12/);
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /did not pass tests, so your app keeps the current version/);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
