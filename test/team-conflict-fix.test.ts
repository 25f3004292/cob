import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conflictPrompt, resolveRunConflict } from "../src/core/team/conflict-fix";
import { Autopilot, type BacklogItem } from "../src/core/team/autopilot";
import type { TeamRun } from "../src/core/team/types";

function repo() {
  const root = mkdtempSync(join(tmpdir(), "cobble-conflict-"));
  const g = (...a: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...a]).toString();
  g("init", "-q", "-b", "cobble/autopilot");
  writeFileSync(join(root, "menu.ts"), "export const items = [\"home\"];\n");
  g("add", ".");
  g("commit", "-q", "-m", "base");
  g("checkout", "-q", "-b", "team/run1");
  writeFileSync(join(root, "menu.ts"), "export const items = [\"home\", \"settings\"];\n");
  g("commit", "-q", "-am", "run adds settings");
  g("checkout", "-q", "cobble/autopilot");
  writeFileSync(join(root, "menu.ts"), "export const items = [\"home\", \"help\"];\n");
  g("commit", "-q", "-am", "newer work adds help");
  g("checkout", "-q", "team/run1");
  return { root, g };
}
const git = async (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args]).toString();

test("a run that clashes with newer work is resolved by the coder, checked, and committed", async () => {
  const { root, g } = repo();
  try {
    const prompts: string[] = [];
    const result = await resolveRunConflict(
      {
        git,
        resolve: async (cwd, prompt) => {
          prompts.push(prompt);
          writeFileSync(join(cwd, "menu.ts"), "export const items = [\"home\", \"help\", \"settings\"];\n");
          return { ok: true, note: "kept both menu entries" };
        },
        check: async (_cwd, files) => ({ passed: files.includes("menu.ts"), output: "" }),
      },
      { runPath: root, target: "cobble/autopilot", goal: "Add a settings entry" },
    );
    assert.deepEqual(result, { resolved: true, files: ["menu.ts"], message: "resolved the conflict in menu.ts: kept both menu entries" });
    assert.match(prompts[0]!, /This branch built: Add a settings entry/);
    assert.match(prompts[0]!, /conflicts in: menu\.ts/);
    assert.equal(readFileSync(join(root, "menu.ts"), "utf8"), "export const items = [\"home\", \"help\", \"settings\"];\n");
    assert.equal(g("status", "--porcelain").trim(), "");
    // The run's branch now contains the newer work, so it merges cleanly.
    g("merge-base", "--is-ancestor", "cobble/autopilot", "team/run1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("markers left behind, a failed check or a failed agent put the branch back exactly as it was", async () => {
  for (const failure of ["markers", "check", "agent"] as const) {
    const { root, g } = repo();
    try {
      const before = g("rev-parse", "HEAD").trim();
      const result = await resolveRunConflict(
        {
          git,
          resolve: async (cwd) => {
            if (failure === "agent") return { ok: false, note: "usage limit" };
            if (failure === "check") writeFileSync(join(cwd, "menu.ts"), "export const items = [];\n");
            return { ok: true };
          },
          check: async () => ({ passed: false, output: "test failed" }),
        },
        { runPath: root, target: "cobble/autopilot", goal: "x" },
      );
      assert.equal(result.resolved, false, failure);
      assert.match(result.message, failure === "markers" ? /conflict markers are still in menu\.ts/ : failure === "check" ? /the check failed/ : /usage limit/);
      assert.equal(g("rev-parse", "HEAD").trim(), before, `${failure}: branch restored`);
      assert.equal(g("status", "--porcelain").trim(), "", `${failure}: folder clean`);
      assert.equal(readFileSync(join(root, "menu.ts"), "utf8").replace(/\r\n/g, "\n"), "export const items = [\"home\", \"settings\"];\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  assert.match(conflictPrompt("g", "t", ["a.ts"]), /Do not commit/);
});

test("Autopilot resolves a conflict before setting the item aside, and sets it aside if that fails", async () => {
  for (const resolves of [true, false]) {
    const calls: boolean[] = [];
    const pilot = new Autopilot({
      orchestrator: {} as never,
      team: () => null,
      worktreeRoot: "x",
      resolveConflict: async () => resolves,
    });
    const p = pilot as unknown as Record<string, unknown>;
    p.completeItem = async (_t: string, _r: TeamRun, _i: BacklogItem, _b: string, defer: boolean) => {
      calls.push(defer);
      if (defer) return { status: "conflict", message: "Run conflicts", deferred: true };
      return resolves ? { status: "merged", message: "Run merged" } : { status: "conflict", message: "Run conflicts; set aside" };
    };
    const outcome = await pilot.complete("t", { id: "r1" } as TeamRun, { line: 0, text: "A" }, "docs/BACKLOG.md");
    assert.deepEqual(calls, [true, false]);
    assert.equal(outcome.status, resolves ? "merged" : "conflict");
    if (resolves) assert.match(outcome.message, /after Cobble resolved a merge conflict/);
  }
});
