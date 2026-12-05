/**
 * Keeps the stage light on the PC: the build is reused when nothing changed,
 * and pages whose content is unchanged skip their screenshot.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

/** The stage aims to stay under this much memory in all. */
export const STAGE_MEMORY_BUDGET_MB = 500;

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : "";
}

/**
 * A key for the project's source as it is now: the committed tree plus any
 * uncommitted changes. Equal keys mean the last build still fits.
 */
export function sourceKey(workspace: string): string {
  const tree = git(workspace, ["rev-parse", "HEAD^{tree}"]);
  const dirty = git(workspace, ["status", "--porcelain", "--untracked-files=normal"]);
  const diff = dirty ? git(workspace, ["diff", "HEAD"]) : "";
  return createHash("sha256").update(`${tree}\n${dirty}\n${diff}`).digest("hex").slice(0, 24);
}

interface BuildRecord {
  key: string;
  output: string;
  builtAt: string;
}

/** The project's build output folder, if it has a known one. */
export function buildOutputDir(workspace: string): string | undefined {
  return ["dist", "build", ".next", "out"].map((d) => join(workspace, d)).find((d) => existsSync(d));
}

/**
 * Whether the build can be skipped: the source has not changed since the last
 * build and its output is still there.
 */
export function canReuseBuild(stateFile: string, workspace: string, key = sourceKey(workspace)): boolean {
  if (!existsSync(stateFile)) return false;
  try {
    const record = JSON.parse(readFileSync(stateFile, "utf8")) as BuildRecord;
    return record.key === key && existsSync(record.output);
  } catch {
    return false;
  }
}

export function rememberBuild(stateFile: string, workspace: string, key = sourceKey(workspace)): void {
  const output = buildOutputDir(workspace);
  if (!output) return;
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ key, output, builtAt: new Date().toISOString() } satisfies BuildRecord));
}

/** A short fingerprint of a page's content, ignoring whitespace changes. */
export function pageFingerprint(html: string): string {
  return createHash("sha256").update(html.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
}

/**
 * Remembers each page's fingerprint between stage runs and says which pages
 * need a new screenshot.
 */
export class PageMemory {
  private seen: Record<string, string> = {};
  constructor(private readonly file: string) {
    try {
      this.seen = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      this.seen = {};
    }
  }

  /** True when the page is new or changed; records it either way. */
  needsScreenshot(url: string, html: string): boolean {
    const path = url.replace(/^https?:\/\/[^/]+/, "") || "/";
    const print = pageFingerprint(html);
    const changed = this.seen[path] !== print;
    this.seen[path] = print;
    return changed;
  }

  save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.seen));
  }
}
