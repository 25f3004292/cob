/**
 * Lean dependencies and bundle: lists dependencies nothing uses and the
 * largest parts of the built app, so they can be removed or loaded later.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

const CODE = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"]);
const SKIP = new Set(["node_modules", "dist", "release", ".git", ".cobble"]);

function codeFiles(root: string, dir: string, out: string[], depth = 0): void {
  if (depth > 8 || out.length > 10_000 || !existsSync(join(root, dir))) return;
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (SKIP.has(e.name) || e.name.startsWith(".")) continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) codeFiles(root, rel, out, depth + 1);
    else if (CODE.has(extname(e.name))) out.push(rel);
  }
}

/** The command a package provides, when it differs from its name. */
const BINARIES: Record<string, string[]> = {
  typescript: ["tsc"],
  "@vscode/vsce": ["vsce"],
  "electron-builder": ["electron-builder"],
};

export interface DependencyReport {
  unused: string[];
  checked: number;
}

/**
 * Dependencies that no source, script or test imports, and whose command no
 * npm script runs. Type packages count as used when their package is.
 */
export function unusedDependencies(root: string, options: { dev?: boolean } = {}): DependencyReport {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    scripts?: Record<string, string>;
  };
  const deps = Object.keys(pkg.dependencies ?? {});
  const dev = options.dev === false ? [] : Object.keys(pkg.devDependencies ?? {});
  const files: string[] = [];
  for (const dir of ["src", "scripts", "test", "extensions", "evaluation"]) codeFiles(root, dir, files);
  for (const f of readdirSync(root)) if (CODE.has(extname(f)) && statSync(join(root, f)).isFile()) files.push(f);
  const text = files.map((f) => readFileSync(join(root, f), "utf8")).join("\n");
  const scripts = Object.values(pkg.scripts ?? {}).join("\n");
  const imported = (name: string) => {
    const esc = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    return new RegExp(`(?:from\\s*|import\\s*\\(\\s*|require\\s*\\(\\s*|import\\s+)["']${esc}(?:/[^"']*)?["']`).test(text);
  };
  const runByScript = (name: string) =>
    [name, ...(BINARIES[name] ?? [])].some((bin) => new RegExp(`(?:^|[\\s;&|(])(?:npx\\s+)?${bin.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?:\\s|$)`, "m").test(scripts) || text.includes(`"${bin}"`));
  const used = (name: string): boolean => {
    if (name.startsWith("@types/")) {
      const of = name.slice(7);
      if (of === "node") return true;
      const real = of.includes("__") ? `@${of.replace("__", "/")}` : of;
      return used(real) || imported(real);
    }
    return imported(name) || runByScript(name);
  };
  const all = [...deps, ...dev];
  return { unused: all.filter((name) => !used(name)).sort(), checked: all.length };
}

export interface BundlePart {
  file: string;
  bytes: number;
}

/** The largest files of a built app. */
export function largestBundleParts(dir: string, top = 8): BundlePart[] {
  const files: BundlePart[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else files.push({ file: relative(dir, p).replace(/\\/g, "/"), bytes: statSync(p).size });
    }
  };
  walk(dir);
  return files.sort((a, b) => b.bytes - a.bytes).slice(0, top);
}

export function leanReport(root: string, bundleDir = join(root, "dist", "renderer")): string {
  const deps = unusedDependencies(root);
  const parts = largestBundleParts(bundleDir);
  const kb = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);
  return [
    deps.unused.length ? `Unused dependencies (${deps.unused.length} of ${deps.checked}): ${deps.unused.join(", ")}` : `No unused dependencies (${deps.checked} checked).`,
    parts.length ? `Largest parts of the app:\n${parts.map((p) => `- ${p.file} ${kb(p.bytes)}`).join("\n")}` : "No built app found; run the build first.",
  ].join("\n");
}
