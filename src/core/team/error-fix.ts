/**
 * The error fix loop: when a build, a test or a check fails, Cobble finds the
 * exact places in the output (file, line, message) and puts a fix at the
 * front of the build plan, so the team fixes it next without anyone copying
 * error logs into the chat.
 *
 * Understands TypeScript, esbuild/Vite, Node stack traces and node:test
 * locations, ESLint, Python tracebacks and pytest, Rust and Go messages.
 */
export interface ErrorSpot {
  file: string;
  line: number;
  column?: number;
  message: string;
}

const PATTERNS: { re: RegExp; pick(m: RegExpExecArray): ErrorSpot | null }[] = [
  // TypeScript: src/a.ts(12,5): error TS2322: Type ...
  { re: /^(.+?\.[cm]?[jt]sx?)\((\d+),(\d+)\): error (TS\d+: .+)$/gm, pick: (m) => ({ file: m[1]!, line: +m[2]!, column: +m[3]!, message: m[4]! }) },
  // TypeScript pretty / ESLint style: src/a.ts:12:5 - error TS2322: ...
  { re: /^(.+?\.[cm]?[jt]sx?):(\d+):(\d+) - error (TS\d+: .+)$/gm, pick: (m) => ({ file: m[1]!, line: +m[2]!, column: +m[3]!, message: m[4]! }) },
  // esbuild / Vite: ✘ [ERROR] Expected ";" ... then   src/a.ts:12:5:
  { re: /\[ERROR\] (.+)\n\s*\n?\s*([^\s:]+\.[cm]?[jt]sx?):(\d+):(\d+):/g, pick: (m) => ({ file: m[2]!, line: +m[3]!, column: +m[4]!, message: m[1]! }) },
  // node:test failure location: location: 'C:\x\test\a.test.ts:12:3'
  { re: /location: '(.+?):(\d+):(\d+)'/g, pick: (m) => ({ file: m[1]!, line: +m[2]!, column: +m[3]!, message: "test failed here" }) },
  // Python traceback: File "app/x.py", line 12, in f
  { re: /File "(.+?\.py)", line (\d+)/g, pick: (m) => ({ file: m[1]!, line: +m[2]!, message: "raised here" }) },
  // pytest short summary: tests/test_x.py:12: AssertionError
  { re: /^(.+?\.py):(\d+): (\w*Error.*)$/gm, pick: (m) => ({ file: m[1]!, line: +m[2]!, message: m[3]! }) },
  // Rust: --> src/main.rs:12:5
  { re: /--> (.+?\.rs):(\d+):(\d+)/g, pick: (m) => ({ file: m[1]!, line: +m[2]!, column: +m[3]!, message: "error here" }) },
  // Go: ./main.go:12:5: undefined: x
  { re: /^(\.?\/?[\w./-]+\.go):(\d+):(\d+): (.+)$/gm, pick: (m) => ({ file: m[1]!, line: +m[2]!, column: +m[3]!, message: m[4]! }) },
  // Node stack frames in the project: at f (src/a.ts:12:5)
  { re: /\bat (?:.+? \()?((?:[A-Za-z]:)?[^\s():]+\.[cm]?[jt]sx?):(\d+):(\d+)\)?/g, pick: (m) => ({ file: m[1]!, line: +m[2]!, column: +m[3]!, message: "error passed through here" }) },
];

/** Makes a path relative to the workspace and uses forward slashes; drops outside files. */
export function projectPath(file: string, workspace?: string): string | null {
  let clean = file.replace(/\\/g, "/").replace(/^file:\/\/\/?/, "");
  if (workspace) {
    const root = workspace.replace(/\\/g, "/").replace(/\/$/, "");
    if (clean.toLowerCase().startsWith(root.toLowerCase() + "/")) clean = clean.slice(root.length + 1);
  }
  clean = clean.replace(/^\.\//, "");
  if (/(^|\/)node_modules\//.test(clean) || clean.startsWith("node:") || /^[A-Za-z]:\//.test(clean) || clean.startsWith("/"))
    return null;
  return clean;
}

/** The places an error output points at, most specific first, without repeats. */
export function parseErrors(output: string, workspace?: string, max = 8): ErrorSpot[] {
  const seen = new Set<string>();
  const spots: ErrorSpot[] = [];
  for (const { re, pick } of PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(output); m; m = re.exec(output)) {
      const spot = pick(m);
      if (!spot) continue;
      const file = projectPath(spot.file, workspace);
      if (!file) continue;
      const key = `${file}:${spot.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      spots.push({ ...spot, file, message: spot.message.trim().slice(0, 200) });
      if (spots.length >= max) return spots;
    }
  }
  return spots;
}

/** "src/a.ts:12" lines for a chat message. */
export function spotsText(spots: readonly ErrorSpot[]): string {
  return spots.map((s) => `- ${s.file}:${s.line}${s.column ? `:${s.column}` : ""} — ${s.message}`).join("\n");
}

/** The build-plan line that fixes a failing command, ready for the front of the plan. */
export function errorFixItem(command: string, output: string, spots: readonly ErrorSpot[], what = "the failing command"): string {
  const first = spots[0];
  const summary = first
    ? `${first.message} at ${first.file}:${first.line}${spots.length > 1 ? ` (and ${spots.length - 1} more place${spots.length > 2 ? "s" : ""}: ${spots.slice(1, 4).map((s) => `${s.file}:${s.line}`).join(", ")})` : ""}`
    : (output.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? "it fails").slice(0, 200);
  const files = [...new Set(spots.map((s) => s.file))].slice(0, 6);
  return `- [ ] Reported by Cobble: fix ${what} \`${command}\`: ${summary.replace(/\s+/g, " ")}.${files.length ? ` Start from ${files.join(", ")}.` : ""} Fix the cause, never weaken or skip the check. — done when: \`${command}\` passes.`;
}

/** Which command a plain request means: "fix the build", "fix the tests", "fix: npm run lint". */
export function fixRequest(
  text: string,
  scripts: Record<string, string> = {},
): { command: string; what: string } | null {
  const t = text.trim();
  const explicit = /^fix\s*:\s*(.+)$/i.exec(t);
  if (explicit) return { command: explicit[1]!.trim(), what: "the failing command" };
  const plain = /^(?:please\s+)?fix\s+(?:the\s+)?(build|tests?|typecheck|types|lint)(?:\s+errors?)?[.!]?$/i.exec(t);
  if (!plain) return null;
  const word = plain[1]!.toLowerCase();
  const pick = (names: string[]) => names.find((n) => scripts[n]);
  const script =
    word === "build"
      ? pick(["build"])
      : word.startsWith("test")
        ? pick(["test"])
        : word === "lint"
          ? pick(["lint"])
          : pick(["typecheck", "type-check", "tsc"]);
  if (!script) return null;
  return { command: script === "test" ? "npm test" : `npm run ${script}`, what: `the ${word === "types" ? "typecheck" : word}` };
}
