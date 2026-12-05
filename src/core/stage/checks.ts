/**
 * Stage checks without AI: the stage visits the project's pages (the start
 * pages and the links found on them, up to 30) and its health routes, and
 * reports status codes, slow pages, console errors and broken links. Each
 * page gets a screenshot, unless it has not changed since the last run.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { PageDriver, PageVisit } from "./driver";
import { PageMemory } from "./light";

export const CHECK_DEFAULTS = { maxPages: 30, slowMs: 3_000, healthPaths: ["/health", "/api/health", "/healthz"] };

export interface PageResult {
  path: string;
  status: number;
  loadMs: number;
  consoleErrors: string[];
  screenshot?: string;
  /** Where the page was linked from (for broken links). */
  from?: string;
}

export interface StageCheckResult {
  pages: PageResult[];
  failures: string[];
  /** Warnings that do not fail the stage (a slow page, a missing health route). */
  notes: string[];
}

export interface StageCheckOptions {
  baseUrl: string;
  driver: PageDriver;
  startPaths?: string[];
  /** Health routes to try; a missing one is only a note. */
  healthPaths?: string[];
  maxPages?: number;
  slowMs?: number;
  /** Folder for screenshots; none are taken without it. */
  shotsDir?: string;
  /** Remembers page contents between runs, so unchanged pages skip their screenshot. */
  memory?: PageMemory;
  onPage?: () => void;
}

function pathOf(url: string): string {
  const u = new URL(url);
  return `${u.pathname}${u.search}` || "/";
}

function fileName(path: string): string {
  return `${path.replace(/^\/+/, "").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "index"}.png`;
}

export async function runStageChecks(options: StageCheckOptions): Promise<StageCheckResult> {
  const base = new URL(options.baseUrl);
  const maxPages = options.maxPages ?? CHECK_DEFAULTS.maxPages;
  const slowMs = options.slowMs ?? CHECK_DEFAULTS.slowMs;
  const result: StageCheckResult = { pages: [], failures: [], notes: [] };
  const seen = new Set<string>();
  const queue: { url: string; from?: string }[] = (options.startPaths?.length ? options.startPaths : ["/"]).map((p) => ({ url: new URL(p, base).href }));
  if (options.shotsDir) mkdirSync(options.shotsDir, { recursive: true });

  const visit = async (url: string): Promise<PageVisit | null> => {
    try {
      return await options.driver.open(url);
    } catch (error) {
      result.failures.push(`${pathOf(url)} did not load: ${String(error instanceof Error ? error.message : error).slice(0, 160)}`);
      return null;
    } finally {
      options.onPage?.();
    }
  };

  while (queue.length && result.pages.length < maxPages) {
    const { url, from } = queue.shift()!;
    const key = url.replace(/#.*$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    const page = await visit(url);
    if (!page) continue;
    const path = pathOf(url);
    const entry: PageResult = { path, status: page.status, loadMs: page.loadMs, consoleErrors: page.consoleErrors, ...(from ? { from } : {}) };
    result.pages.push(entry);
    if (page.status >= 400)
      result.failures.push(from && page.status === 404 ? `Broken link on ${from}: ${path} (404)` : `${path} answered ${page.status}`);
    if (page.loadMs > slowMs) result.notes.push(`Slow page: ${path} took ${(page.loadMs / 1000).toFixed(1)} s`);
    for (const message of page.consoleErrors.slice(0, 3)) result.failures.push(`Console error on ${path}: ${message.slice(0, 200)}`);
    if (options.shotsDir && page.status < 400 && (!options.memory || options.memory.needsScreenshot(url, page.html))) {
      const file = join(options.shotsDir, fileName(path));
      if (await options.driver.screenshot(file).catch(() => false)) entry.screenshot = file;
    }
    // Same-site links only; other sites are not the project's to check.
    for (const link of page.links) {
      const u = new URL(link);
      if (u.origin !== base.origin) continue;
      if (!seen.has(u.href)) queue.push({ url: u.href, from: path });
    }
  }
  if (queue.length && result.pages.length >= maxPages) result.notes.push(`Stopped after ${maxPages} pages.`);

  for (const health of options.healthPaths ?? CHECK_DEFAULTS.healthPaths) {
    const url = new URL(health, base).href;
    if (seen.has(url)) continue;
    const page = await visit(url);
    if (!page) continue;
    if (page.status === 404) continue; // the project has no such route
    result.pages.push({ path: health, status: page.status, loadMs: page.loadMs, consoleErrors: [] });
    if (page.status >= 400) result.failures.push(`Health route ${health} answered ${page.status}`);
  }
  options.memory?.save();
  return result;
}
