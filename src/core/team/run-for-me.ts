/**
 * Commands an agent's sandbox will not let it run (a build, the desktop app,
 * the tests, a Git index change): the agent lists them in its report as
 * "runForMe", and Cobble runs them itself in the task's worktree and resumes
 * the agent with the results, instead of waiting for a person.
 *
 * Only the project's own kinds of commands are run: its package scripts,
 * typecheck and test runners, and Git commands that only read or change the
 * index. No shell symbols, nothing else; anything else still goes to you.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const RUN_FOR_ME_LIMITS = { commands: 4, outputChars: 2_500, perTask: 3 };

const FILE_ARGS = String.raw`(?: (?:"[\w./*-]+"|[\w./*-]+))*`;
const ALLOWED: RegExp[] = [
  /^npx tsc --noEmit(?: -p \.)?$/,
  new RegExp(String.raw`^npx tsx --test${FILE_ARGS}$`),
  new RegExp(String.raw`^npx vitest run${FILE_ARGS}$`),
  new RegExp(String.raw`^npx jest${FILE_ARGS}$`),
  new RegExp(String.raw`^node --test${FILE_ARGS}$`),
  new RegExp(String.raw`^python -m pytest(?: -q)?${FILE_ARGS}$`),
  // Git: read, or change only the index (never history, remotes or files).
  new RegExp(String.raw`^git (?:status|diff|log|show)(?: [\w./:=~^-]+)*$`),
  new RegExp(String.raw`^git rm (?:-r )?(?:-q )?--cached(?: --)?${FILE_ARGS}$`),
  new RegExp(String.raw`^git add(?: --)?${FILE_ARGS}$`),
  new RegExp(String.raw`^git restore --staged(?: --)?${FILE_ARGS}$`),
];

/** Whether Cobble may run this command for an agent in this project. */
export function allowedForAgent(command: string, workspace: string): boolean {
  const cmd = command.trim();
  if (!cmd || cmd.length > 400 || /[;&|<>`$%\r\n\\]|\.\.\//.test(cmd)) return false;
  const script = /^npm (?:run ([\w:.-]+)|(test))$/.exec(cmd);
  if (script) {
    const name = script[1] ?? script[2]!;
    try {
      const pkg = JSON.parse(readFileSync(join(workspace, "package.json"), "utf8")) as { scripts?: Record<string, string> };
      return typeof pkg.scripts?.[name] === "string";
    } catch {
      return false;
    }
  }
  return ALLOWED.some((re) => re.test(cmd));
}

/** Splits an agent's list into commands Cobble runs and ones it will not. */
export function sortRunForMe(commands: readonly string[], workspace: string): { run: string[]; refused: string[] } {
  const list = [...new Set(commands.map((c) => c.trim()).filter(Boolean))].slice(0, RUN_FOR_ME_LIMITS.commands);
  return {
    run: list.filter((c) => allowedForAgent(c, workspace)),
    refused: list.filter((c) => !allowedForAgent(c, workspace)),
  };
}

/**
 * Commands named in an agent's plain words ("run npm run build and npx tsc
 * --noEmit"), for when it asked for help without listing them in runForMe.
 */
export function commandsIn(text: string): string[] {
  const found = text.match(/\b(?:npm run [\w:.-]+|npm test|npx tsc --noEmit(?: -p \.)?|npx tsx --test(?: (?:"[\w./*-]+"|[\w./*-]+\.test\.[cm]?[jt]s))+|node --test(?: [\w./*-]+\.test\.[cm]?[jt]s)+|python -m pytest(?: -q)?(?: [\w./:-]+)*)/g) ?? [];
  return [...new Set(found.map((c) => c.trim()))].slice(0, RUN_FOR_ME_LIMITS.commands);
}

/** The note the agent is resumed with. */
export function runForMeNote(results: readonly { command: string; passed: boolean; output: string }[]): string {
  return [
    "Cobble ran the commands your sandbox could not, in this same worktree (outside the sandbox):",
    ...results.map(
      (r) =>
        `$ ${r.command} -> ${r.passed ? "passed" : "FAILED"}\n${r.output.trim().slice(-RUN_FOR_ME_LIMITS.outputChars) || "(no output)"}`,
    ),
    "Use these results and continue the task. Do not ask the user to run them again.",
  ].join("\n\n");
}

export function hasPackage(workspace: string): boolean {
  return existsSync(join(workspace, "package.json"));
}
