/**
 * Code quality research without AI: a plain scan of the project's source for
 * what makes code hard to work on: the largest files and functions, deep
 * nesting, blocks copied in several places, exports nothing uses, and the
 * heaviest dependencies. Every finding has a file and line.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative } from "node:path";

export const CODE_SCAN_LIMITS = { files: 3_000, fileBytes: 2_000_000, window: 8, depth: 8 };
const CODE = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"]);
const SKIP = new Set(["node_modules", "dist", "build", "out", "coverage", ".git", "release", "vendor", "__pycache__", ".venv", "venv", "resources"]);

export interface CodeScan {
  largestFiles: { file: string; lines: number }[];
  longFunctions: { file: string; line: number; name: string; lines: number }[];
  deepNesting: { file: string; line: number; depth: number }[];
  duplicates: { lines: number; places: { file: string; line: number }[] }[];
  unusedExports: { file: string; line: number; name: string }[];
  heavyDependencies: { name: string; megabytes: number }[];
}

async function walk(root: string, dir: string, depth: number, out: string[]) {
  if (depth > CODE_SCAN_LIMITS.depth || out.length >= CODE_SCAN_LIMITS.files) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".") || SKIP.has(e.name)) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) await walk(root, full, depth + 1, out);
    else if (e.isFile() && CODE.has(extname(e.name).toLowerCase()) && !/\.(min|d)\.[cm]?[jt]sx?$/.test(e.name)) out.push(relative(root, full).replace(/\\/g, "/"));
  }
}

const FUNCTION_START =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s+([A-Za-z_$][\w$]*)|(?:public|private|protected|static|readonly|\s)*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^={]+)?\{\s*$|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*(?::\s*[^=]+)?=>\s*\{\s*$|def\s+([A-Za-z_]\w*)\s*\()/;
const NOT_A_FUNCTION = new Set(["if", "for", "while", "switch", "catch", "return", "else", "do", "try", "with"]);

/** Counts braces outside strings and comments, roughly. */
function braceDelta(line: string): number {
  const code = line.replace(/\/\/.*$/, "").replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "");
  return (code.match(/\{/g)?.length ?? 0) - (code.match(/\}/g)?.length ?? 0);
}

function functionsIn(file: string, lines: string[]): CodeScan["longFunctions"] {
  const out: CodeScan["longFunctions"] = [];
  const python = file.endsWith(".py");
  for (let i = 0; i < lines.length; i++) {
    const m = FUNCTION_START.exec(lines[i]!);
    if (!m) continue;
    const name = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (!name || NOT_A_FUNCTION.has(name)) continue;
    let end = i;
    if (python) {
      const indent = lines[i]!.search(/\S/);
      end = i + 1;
      while (end < lines.length && (!lines[end]!.trim() || lines[end]!.search(/\S/) > indent)) end++;
      end--;
    } else {
      let depth = braceDelta(lines[i]!);
      while (depth > 0 && end + 1 < lines.length) {
        end++;
        depth += braceDelta(lines[end]!);
      }
    }
    out.push({ file, line: i + 1, name, lines: end - i + 1 });
  }
  return out;
}

/** Scans a project's source code; heavy dependencies come from its node_modules. */
export async function scanCode(root: string): Promise<CodeScan> {
  const files: string[] = [];
  await walk(root, root, 0, files);
  const texts = new Map<string, string[]>();
  for (const file of files) {
    const s = await stat(join(root, file)).catch(() => null);
    if (!s || s.size > CODE_SCAN_LIMITS.fileBytes) continue;
    texts.set(file, (await readFile(join(root, file), "utf8").catch(() => "")).replace(/\r\n?/g, "\n").split("\n"));
  }
  const largestFiles = [...texts].map(([file, lines]) => ({ file, lines: lines.length })).sort((a, b) => b.lines - a.lines).slice(0, 10);
  const longFunctions = [...texts]
    .flatMap(([file, lines]) => functionsIn(file, lines))
    .filter((f) => f.lines >= 80)
    .sort((a, b) => b.lines - a.lines)
    .slice(0, 15);
  const deepNesting: CodeScan["deepNesting"] = [];
  for (const [file, lines] of texts) {
    let worst = { line: 0, depth: 0 };
    let depth = 0;
    lines.forEach((line, i) => {
      if (file.endsWith(".py")) {
        const d = line.trim() ? Math.floor(line.search(/\S/) / 4) : 0;
        if (d > worst.depth) worst = { line: i + 1, depth: d };
        return;
      }
      depth += braceDelta(line);
      if (depth > worst.depth) worst = { line: i + 1, depth };
    });
    if (worst.depth >= 7) deepNesting.push({ file, ...worst });
  }
  deepNesting.sort((a, b) => b.depth - a.depth);
  // Copied blocks: the same 8 meaningful lines in more than one place.
  const windows = new Map<string, { file: string; line: number }[]>();
  for (const [file, lines] of texts) {
    const meaningful = lines
      .map((text, i) => ({ text: text.trim(), line: i + 1 }))
      .filter((l) => l.text.length > 3 && !/^(import|export \{|\}|\*|\/\/|\/\*)/.test(l.text) && !/^[{}()[\];,]+$/.test(l.text));
    for (let i = 0; i + CODE_SCAN_LIMITS.window <= meaningful.length; i++) {
      const key = createHash("sha1").update(meaningful.slice(i, i + CODE_SCAN_LIMITS.window).map((l) => l.text).join("\n")).digest("hex");
      const list = windows.get(key) ?? [];
      list.push({ file, line: meaningful[i]!.line });
      windows.set(key, list);
    }
  }
  const duplicates: CodeScan["duplicates"] = [];
  const reported = new Set<string>();
  for (const places of windows.values()) {
    if (places.length < 2) continue;
    const distinct = places.filter((p, i) => !places.slice(0, i).some((q) => q.file === p.file && Math.abs(q.line - p.line) < CODE_SCAN_LIMITS.window));
    if (distinct.length < 2) continue;
    const key = distinct.map((p) => `${p.file}:${Math.floor(p.line / 20)}`).join("|");
    if (reported.has(key)) continue;
    reported.add(key);
    duplicates.push({ lines: CODE_SCAN_LIMITS.window, places: distinct.slice(0, 4) });
    if (duplicates.length >= 15) break;
  }
  // Exports no other file mentions (tests count as users).
  const unusedExports: CodeScan["unusedExports"] = [];
  const everything = [...texts].map(([file, lines]) => ({ file, text: lines.join("\n") }));
  for (const [file, lines] of texts) {
    if (/(^|\/)(index|main|cli|preload)\.[cm]?[jt]sx?$/.test(file) || /(^|\/)test\//.test(file)) continue;
    lines.forEach((line, i) => {
      const m = /^export\s+(?:async\s+)?(?:function\*?|class|const|let|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (!m) return;
      const name = m[1]!;
      const used = everything.some((o) => o.file !== file && new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\b`).test(o.text));
      if (!used && unusedExports.length < 30) unusedExports.push({ file, line: i + 1, name });
    });
  }
  // The heaviest dependencies on disk.
  const heavyDependencies: CodeScan["heavyDependencies"] = [];
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    for (const name of Object.keys(pkg.dependencies ?? {}).slice(0, 60)) {
      const dir = join(root, "node_modules", name);
      if (!existsSync(dir)) continue;
      const bytes = await folderSize(dir, 0);
      if (bytes > 5_000_000) heavyDependencies.push({ name, megabytes: Math.round(bytes / 100_000) / 10 });
    }
    heavyDependencies.sort((a, b) => b.megabytes - a.megabytes);
  } catch {
    /* Not a Node project. */
  }
  return { largestFiles, longFunctions, deepNesting: deepNesting.slice(0, 10), duplicates, unusedExports, heavyDependencies: heavyDependencies.slice(0, 5) };
}

async function folderSize(dir: string, depth: number): Promise<number> {
  if (depth > 6) return 0;
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) total += await folderSize(full, depth + 1);
    else if (e.isFile()) total += (await stat(full).catch(() => null))?.size ?? 0;
  }
  return total;
}

/** The scan in a few plain lines. */
export function codeScanText(scan: CodeScan): string {
  const lines: string[] = [];
  if (scan.largestFiles[0]) lines.push(`Largest files: ${scan.largestFiles.slice(0, 5).map((f) => `${f.file} (${f.lines} lines)`).join(", ")}`);
  if (scan.longFunctions.length) lines.push(`Long functions: ${scan.longFunctions.slice(0, 5).map((f) => `${f.name} at ${f.file}:${f.line} (${f.lines} lines)`).join(", ")}`);
  if (scan.deepNesting.length) lines.push(`Deep nesting: ${scan.deepNesting.slice(0, 3).map((d) => `${d.file}:${d.line} (${d.depth} levels)`).join(", ")}`);
  if (scan.duplicates.length) lines.push(`Copied blocks: ${scan.duplicates.length}, e.g. ${scan.duplicates[0]!.places.map((p) => `${p.file}:${p.line}`).join(" and ")}`);
  if (scan.unusedExports.length) lines.push(`Exports nothing uses: ${scan.unusedExports.length}, e.g. ${scan.unusedExports.slice(0, 3).map((u) => `${u.name} (${u.file}:${u.line})`).join(", ")}`);
  if (scan.heavyDependencies.length) lines.push(`Heaviest dependencies: ${scan.heavyDependencies.map((d) => `${d.name} (${d.megabytes} MB)`).join(", ")}`);
  return lines.join("\n") || "The code scan found nothing worth changing.";
}

/** The worst findings as refactor items with a measurable target. */
export function refactorItems(scan: CodeScan): string[] {
  const items: string[] = [];
  const big = scan.largestFiles.find((f) => f.lines > 1_500 && !/(^|\/)test\//.test(f.file));
  if (big)
    items.push(
      `- [ ] Proposed by research: split ${big.file} (${big.lines} lines, found by the code scan) into modules by domain with no behaviour change — done when: the full test suite passes and ${big.file} is under 1,500 lines.`,
    );
  const fn = scan.longFunctions.find((f) => f.lines > 150 && !/(^|\/)test\//.test(f.file));
  if (fn)
    items.push(
      `- [ ] Proposed by research: break up ${fn.name} at ${fn.file}:${fn.line} (${fn.lines} lines) into smaller named steps with no behaviour change — done when: the tests touching ${fn.file} pass and no function in it is over 150 lines.`,
    );
  return items;
}
