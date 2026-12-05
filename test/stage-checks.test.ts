import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { FetchDriver, linksIn, type PageDriver, type PageVisit } from "../src/core/stage/driver";
import { runStageChecks } from "../src/core/stage/checks";
import { PageMemory } from "../src/core/stage/light";

/** A fixture site: home links to about, a broken page, a failing page and another site. */
const SITE: Record<string, { status: number; body: string; delay?: number }> = {
  "/": { status: 200, body: '<a href="/about">About</a> <a href="/missing">Old</a> <a href="/boom">Boom</a> <a href="https://example.com/x">Out</a> <a href="mailto:a@b.c">Mail</a>' },
  "/about": { status: 200, body: '<h1>About</h1><a href="/">Home</a><a href="/slow#top">Slow</a>' },
  "/boom": { status: 500, body: "Internal error" },
  "/slow": { status: 200, body: "<p>slow</p>", delay: 250 },
  "/health": { status: 200, body: "ok" },
};

async function site(): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const page = SITE[(req.url ?? "/").split("?")[0]!];
    const send = () => {
      res.statusCode = page?.status ?? 404;
      res.setHeader("content-type", "text/html");
      res.end(page?.body ?? "Not found");
    };
    if (page?.delay) setTimeout(send, page.delay);
    else send();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** The fetch driver plus what a real browser adds: console errors and screenshots. */
class BrowserLike implements PageDriver {
  private inner = new FetchDriver();
  shots: string[] = [];
  async open(url: string): Promise<PageVisit> {
    const visit = await this.inner.open(url);
    if (url.endsWith("/about")) visit.consoleErrors = ["Uncaught TypeError: x is undefined"];
    return visit;
  }
  text() {
    return this.inner.text();
  }
  click() {
    return this.inner.click();
  }
  type() {
    return this.inner.type();
  }
  async screenshot(file: string) {
    writeFileSync(file, "png");
    this.shots.push(file);
    return true;
  }
  close() {
    return this.inner.close();
  }
}

test("links are read from a page and made absolute", () => {
  assert.deepEqual(linksIn('<a href="/a">a</a><a href=\'b?x=1#frag\'>b</a><a href="#top">t</a><a href="javascript:void(0)">j</a>', "http://h/dir/"), ["http://h/a", "http://h/dir/b?x=1"]);
});

test("pages are found by links; a 500, a broken link, a console error and a slow page are reported; screenshots saved", async () => {
  const { server, url } = await site();
  const root = mkdtempSync(join(tmpdir(), "cobble-stage-checks-"));
  const driver = new BrowserLike();
  try {
    const result = await runStageChecks({ baseUrl: url, driver, slowMs: 200, shotsDir: join(root, "shots") });
    assert.deepEqual(result.pages.map((p) => p.path).sort(), ["/", "/about", "/boom", "/health", "/missing", "/slow"]);
    assert.ok(result.failures.includes("/boom answered 500"));
    assert.ok(result.failures.includes("Broken link on /: /missing (404)"));
    assert.ok(result.failures.includes("Console error on /about: Uncaught TypeError: x is undefined"));
    assert.ok(result.notes.some((n) => /^Slow page: \/slow took 0\.\d s$/.test(n)), "slow pages are flagged");
    assert.ok(!result.pages.some((p) => p.path.includes("example.com")), "other sites are not checked");
    const shot = result.pages.find((p) => p.path === "/about")!.screenshot!;
    assert.ok(existsSync(shot), "each working page gets a screenshot");
    assert.equal(result.pages.find((p) => p.path === "/boom")!.screenshot, undefined, "no screenshot of an error page");
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("at most the page limit is visited, and unchanged pages skip their screenshot next time", async () => {
  const { server, url } = await site();
  const root = mkdtempSync(join(tmpdir(), "cobble-stage-checks-"));
  try {
    const limited = await runStageChecks({ baseUrl: url, driver: new FetchDriver(), maxPages: 2, healthPaths: [] });
    assert.equal(limited.pages.length, 2);
    assert.match(limited.notes.join("\n"), /Stopped after 2 pages/);
    const first = new BrowserLike();
    await runStageChecks({ baseUrl: url, driver: first, shotsDir: join(root, "s"), memory: new PageMemory(join(root, "pages.json")), healthPaths: [] });
    const second = new BrowserLike();
    await runStageChecks({ baseUrl: url, driver: second, shotsDir: join(root, "s"), memory: new PageMemory(join(root, "pages.json")), healthPaths: [] });
    assert.ok(first.shots.length >= 3);
    assert.equal(second.shots.length, 0, "nothing changed, so no new screenshots");
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
