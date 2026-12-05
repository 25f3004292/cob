/**
 * What the stage needs from a browser. The desktop app drives an offscreen
 * Electron window (src/main/stage-driver.ts); without one, the fetch driver
 * reads pages over HTTP (status, timing and links, no scripts).
 */

export interface PageVisit {
  url: string;
  status: number;
  loadMs: number;
  /** Errors the page logged to its console while loading. */
  consoleErrors: string[];
  /** Links found on the page (absolute URLs). */
  links: string[];
  html: string;
}

export interface PageDriver {
  /** Loads a page and waits until it has finished loading. */
  open(url: string): Promise<PageVisit>;
  /** The visible text of the current page. */
  text(): Promise<string>;
  click(selector: string): Promise<void>;
  type(selector: string, text: string): Promise<void>;
  /** Saves a picture of the current page; false when this driver cannot. */
  screenshot(file: string): Promise<boolean>;
  close(): Promise<void>;
}

/** Links in a page's HTML, made absolute against the page's URL. */
export function linksIn(html: string, base: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const href = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!href || /^(?:#|mailto:|tel:|javascript:|data:)/i.test(href)) continue;
    try {
      const url = new URL(href, base);
      url.hash = "";
      out.add(url.href);
    } catch {
      /* not a link */
    }
  }
  return [...out];
}

/** Reads pages over HTTP: no scripts run, so no console errors or clicks. */
export class FetchDriver implements PageDriver {
  private current = "";
  async open(url: string): Promise<PageVisit> {
    const started = Date.now();
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: "follow" });
    const html = /text\/html|^$/i.test(response.headers.get("content-type") ?? "") ? await response.text() : (await response.body?.cancel(), "");
    this.current = html;
    return { url, status: response.status, loadMs: Date.now() - started, consoleErrors: [], links: linksIn(html, response.url || url), html };
  }
  async text(): Promise<string> {
    return this.current.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  }
  async click(): Promise<void> {
    throw new Error("Clicking needs the desktop app's stage window.");
  }
  async type(): Promise<void> {
    throw new Error("Typing needs the desktop app's stage window.");
  }
  async screenshot(): Promise<boolean> {
    return false;
  }
  async close(): Promise<void> {
    this.current = "";
  }
}
