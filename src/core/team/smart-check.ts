/**
 * The automatic check: when a run has no check command of its own, every
 * task is checked with the project's typecheck plus only the tests related
 * to the files it changed (changed test files, and tests that import a
 * changed module). Fast enough to run on every task, and relevant.
 *
 * Works out the project's tools from its files: package.json (typecheck,
 * node:test/tsx, vitest, jest) or Python (pytest).
 */
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";

/** The run's check command that means "work it out for each task". */
export const AUTO_CHECK = "cobble:auto";

export interface ProjectChecks {
  /** Typecheck or lint command, if any. */
  typecheck?: string;
  /** Builds the test command for some test files. */
  testFiles?: (files: string[]) => string;
  /** Where tests live, relative to the project. */
  testDirs: string[];
  /** The project's own end-to-end or smoke script, run when screen or app code changes. */
  smoke?: string;
  /** Whether a path is a test file. */
  isTest: (path: string) => boolean;
}

function quote(path: string): string {
  return `"${path.replace(/"/g, "")}"`;
}

/** The project's typecheck and test runner, read from its files. */
export function detectProjectChecks(workspace: string): ProjectChecks | null {
  const pkgPath = join(workspace, "package.json");
  if (existsSync(pkgPath)) {
    let pkg: { scripts?: Record<string, string>; devDependencies?: Record<string, string>; dependencies?: Record<string, string> };
    try {
      pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    } catch {
      return null;
    }
    const scripts = pkg.scripts ?? {};
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const typecheck = scripts.typecheck
      ? "npm run typecheck"
      : deps.typescript && existsSync(join(workspace, "tsconfig.json"))
        ? "npx tsc --noEmit"
        : undefined;
    const test = scripts.test ?? "";
    const isTest = (p: string) => /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(p.replace(/\\/g, "/"));
    let testFiles: ProjectChecks["testFiles"];
    if (/\bvitest\b/.test(test) || deps.vitest) testFiles = (f) => `npx vitest run ${f.map(quote).join(" ")}`;
    else if (/\bjest\b/.test(test) || deps.jest) testFiles = (f) => `npx jest ${f.map(quote).join(" ")}`;
    else if (/\btsx\b.*--test/.test(test)) testFiles = (f) => `npx tsx --test ${f.map(quote).join(" ")}`;
    else if (/\bnode\b.*--test/.test(test)) testFiles = (f) => `node --test ${f.map(quote).join(" ")}`;
    const smokeScript = ["test:desktop", "test:smoke", "test:e2e", "smoke"].find((name) => scripts[name]);
    return {
      ...(typecheck ? { typecheck } : {}),
      ...(testFiles ? { testFiles } : {}),
      ...(smokeScript ? { smoke: `npm run ${smokeScript}` } : {}),
      testDirs: ["test", "tests", "src"].filter((d) => existsSync(join(workspace, d))),
      isTest,
    };
  }
  if (existsSync(join(workspace, "pyproject.toml")) || existsSync(join(workspace, "setup.py")) || existsSync(join(workspace, "pytest.ini")))
    return {
      testFiles: (f) => `python -m pytest -q ${f.map(quote).join(" ")}`,
      testDirs: ["tests", "test"].filter((d) => existsSync(join(workspace, d))),
      isTest: (p) => /(^|\/)test_[^/]+\.py$|_test\.py$/.test(p.replace(/\\/g, "/")),
    };
  return null;
}

async function listFiles(root: string, dir: string, out: string[], depth = 0) {
  if (depth > 6 || out.length > 5_000) return;
  let entries;
  try {
    entries = await readdir(join(root, dir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "dist") continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) await listFiles(root, rel, out, depth + 1);
    else out.push(rel);
  }
}

/**
 * Test files related to a change: changed tests themselves, and tests that
 * mention a changed source module by name (an import like ".../work-ledger").
 */
export async function relatedTests(
  workspace: string,
  changed: readonly string[],
  checks: ProjectChecks,
  max = 25,
): Promise<string[]> {
  const found = new Set<string>();
  const clean = changed.map((p) => p.replace(/\\/g, "/"));
  for (const p of clean) if (checks.isTest(p) && existsSync(join(workspace, p))) found.add(p);
  const modules = clean
    .filter((p) => !checks.isTest(p) && /\.[cm]?[jt]sx?$|\.py$/.test(p))
    .map((p) => basename(p, extname(p)))
    .filter((name) => name.length >= 3 && name !== "index");
  if (modules.length) {
    const tests: string[] = [];
    for (const dir of checks.testDirs) await listFiles(workspace, dir, tests);
    const patterns = modules.map((m) => new RegExp(`[/\\\\.]${m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\.[cm]?[jt]sx?)?["']|\\bimport ${m}\\b|from \\.?${m} import`));
    for (const t of tests.filter((t) => checks.isTest(t))) {
      if (found.size >= max) break;
      let text = "";
      try {
        text = await readFile(join(workspace, t), "utf8");
      } catch {
        continue;
      }
      if (patterns.some((re) => re.test(text))) found.add(t);
    }
  }
  return [...found].sort().slice(0, max);
}

/**
 * The check command for one task's changes, or undefined when there is
 * nothing to check (no tools found, or only documents changed).
 */
export async function autoCheckCommand(workspace: string, changed: readonly string[]): Promise<string | undefined> {
  const checks = detectProjectChecks(workspace);
  if (!checks) return undefined;
  const code = changed.some((p) => /\.([cm]?[jt]sx?|py|json|css|html)$/.test(p));
  if (!code) return undefined;
  const parts: string[] = [];
  if (checks.typecheck && changed.some((p) => /\.[cm]?tsx?$/.test(p))) parts.push(checks.typecheck);
  if (checks.testFiles) {
    const tests = await relatedTests(workspace, changed, checks);
    if (tests.length) parts.push(checks.testFiles(tests));
  }
  // Screen or app-shell changes also run the project's smoke check, so a
  // change that breaks the app itself is caught before it merges.
  if (checks.smoke && changed.some((p) => /(^|\/)(src\/(renderer|main|ui|app|pages|components)|app|pages|components)\//.test(p.replace(/\\/g, "/"))))
    parts.push(checks.smoke);
  return parts.length ? parts.join(" && ") : undefined;
}
