/**
 * Merge conflicts without a person: when a finished run clashes with newer
 * work on the team branch, Cobble merges the newer work into the run's own
 * branch, asks the coder to resolve the conflict markers (keeping what both
 * sides meant), checks the result, and only then lets Autopilot merge it.
 * If anything goes wrong the run's branch is put back exactly as it was and
 * the item is set aside for a person, as before.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface ConflictFixDeps {
  /** Runs git in a folder; rejects on a non-zero exit. */
  git(cwd: string, ...args: string[]): Promise<string>;
  /** Asks the coder to resolve the markers; resolves when it has finished. */
  resolve(cwd: string, prompt: string): Promise<{ ok: boolean; note?: string }>;
  /** Checks the merged result (typecheck and related tests); optional. */
  check?(cwd: string, files: string[]): Promise<{ passed: boolean; output: string }>;
}

export interface ConflictFixResult {
  resolved: boolean;
  files: string[];
  message: string;
}

const MARKER = /^(<{7}|={7}|>{7})( |$)/m;

/** The prompt for the agent that resolves a merge conflict. */
export function conflictPrompt(goal: string, target: string, files: readonly string[]): string {
  return [
    `Resolve a Git merge conflict in this folder. This branch built: ${goal.slice(0, 600)}`,
    `Newer work from other runs on ${target} was merged in and conflicts in: ${files.join(", ")}.`,
    "For every conflict, keep what both sides meant: the newer work from the team branch and this branch's own change. Combine them; do not drop either side's features or tests.",
    "Remove every conflict marker (<<<<<<<, =======, >>>>>>>). Change nothing outside the conflicted parts. Do not commit, do not run git merge or git reset; Cobble commits and checks the result.",
    "When done, reply with one sentence on how you combined them.",
  ].join("\n");
}

/** Resolves a run's conflict with the team branch in the run's worktree. */
export async function resolveRunConflict(
  deps: ConflictFixDeps,
  input: { runPath: string; target: string; goal: string },
): Promise<ConflictFixResult> {
  const { runPath, target } = input;
  const git = (...args: string[]) => deps.git(runPath, ...args);
  if ((await git("status", "--porcelain", "--untracked-files=no")).trim())
    return { resolved: false, files: [], message: "the run's folder has uncommitted changes" };
  const before = (await git("rev-parse", "HEAD")).trim();
  const restore = async () => {
    await git("merge", "--abort").catch(() => undefined);
    await git("reset", "--hard", "-q", before).catch(() => undefined);
  };
  let conflicted: string[] = [];
  try {
    await git("-c", "user.name=Cobble Autopilot", "-c", "user.email=autopilot@cobble.invalid", "merge", "--no-edit", "--no-ff", target);
    // No conflict here after all (the team branch moved): nothing to resolve.
    return { resolved: true, files: [], message: `merged ${target} without conflicts` };
  } catch {
    conflicted = (await git("diff", "--name-only", "--diff-filter=U").catch(() => ""))
      .split(/\r?\n/)
      .filter(Boolean);
  }
  if (!conflicted.length) {
    await restore();
    return { resolved: false, files: [], message: "the merge failed for a reason other than a conflict" };
  }
  try {
    const answer = await deps.resolve(runPath, conflictPrompt(input.goal, target, conflicted));
    if (!answer.ok) throw new Error(answer.note ?? "the coder could not resolve it");
    for (const file of conflicted) {
      const text = await readFile(join(runPath, file), "utf8").catch(() => "");
      if (MARKER.test(text)) throw new Error(`conflict markers are still in ${file}`);
    }
    await git("add", "-A", "--", ...conflicted);
    if ((await git("diff", "--name-only", "--diff-filter=U").catch(() => "")).trim())
      throw new Error("some files are still unmerged");
    await git("-c", "user.name=Cobble Autopilot", "-c", "user.email=autopilot@cobble.invalid", "commit", "--no-edit", "--no-verify", "-q");
    if (deps.check) {
      const checked = await deps.check(runPath, conflicted);
      if (!checked.passed) throw new Error(`the check failed after resolving: ${checked.output.slice(-400)}`);
    }
    return {
      resolved: true,
      files: conflicted,
      message: `resolved the conflict in ${conflicted.join(", ")}${answer.note ? `: ${answer.note.slice(0, 200)}` : ""}`,
    };
  } catch (error) {
    await restore();
    return { resolved: false, files: conflicted, message: error instanceof Error ? error.message : String(error) };
  }
}
