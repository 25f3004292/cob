import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needsWeb, webLookup, webQuery, webSection } from "../src/core/research/web-lookup";
import { CobbleService } from "../src/core/service";

const ok = (body: unknown) => ({ ok: true, json: async () => body });
function fakeFetch(calls: string[], fail = false, slowMs = 0) {
  return (async (url: string, init?: { signal?: AbortSignal }) => {
    calls.push(url);
    if (slowMs) await new Promise((r, j) => { const t = setTimeout(r, slowMs); init?.signal?.addEventListener("abort", () => (clearTimeout(t), j(new Error("aborted")))); });
    if (fail) throw new Error("offline");
    if (url.includes("duckduckgo")) return ok({ Heading: "Kaya AI Grand Challenge", AbstractText: "A competition for AI agents.", AbstractURL: "https://example.org/kaya" });
    if (url.includes("search/page")) return ok({ pages: [{ key: "Google_Cloud_Platform", title: "Google Cloud Platform", description: "Cloud services" }] });
    return ok({ extract: "Google Cloud Platform is a suite of cloud services.", content_urls: { desktop: { page: "https://en.wikipedia.org/wiki/Google_Cloud_Platform" } } });
  }) as never;
}

test("which questions need the web, and the search text has no project data", () => {
  assert.equal(needsWeb("What is the Kaya AI Grand Challenge?"), true);
  assert.equal(needsWeb("can I use Google Cloud Platform for this?"), true);
  assert.equal(needsWeb("What is the team working on?"), false, "the team's own work comes from Cobble's records");
  assert.equal(needsWeb("why does src/core/service.ts fail?"), false, "file paths are never sent");
  assert.equal(needsWeb("thanks"), false);
  const q = webQuery("Hey Cobble, can Aarya Shop use Google Cloud Platform for C:\\work\\shop\\api.ts with key abc@example.com 12345678?", { projectNames: ["Shop"], peopleNames: ["Aarya"] });
  assert.equal(q, "can use Google Cloud Platform for with key");
  assert.doesNotMatch(q, /Aarya|Shop|work|example\.com|12345678/);
});

test("results and links reach the prompt; a failing or slow source gives nothing and never throws", async () => {
  const calls: string[] = [];
  const results = await webLookup("Google Cloud Platform", fakeFetch(calls));
  assert.ok(results.length >= 2 && results.length <= 5);
  assert.ok(results.some((r) => r.url === "https://en.wikipedia.org/wiki/Google_Cloud_Platform"));
  assert.match(webSection(results), /^\[W1\] .+ \(https:\/\/.+\)\n/);
  assert.match(webSection(results), /Cite the links you use/);
  assert.deepEqual(await webLookup("x y", fakeFetch([], true)), []);
  const started = Date.now();
  assert.deepEqual(await webLookup("x y", fakeFetch([], false, 5_000), 100), []);
  assert.ok(Date.now() - started < 2_000, "gives up after the timeout");
});

test("in Your chat: the web context is built from the question only, and 'web off' makes no requests", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-web-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Aarya", "");
    const team = service.store.createTeam("Shop", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const calls: string[] = [];
    service.webFetch = fakeFetch(calls);
    const deps = (service as unknown as { projectChat: { deps: { webContext: (t: string, q: string) => Promise<string> } } }).projectChat.deps;
    const context = await deps.webContext(team.id, "What is the Kaya AI Grand Challenge?");
    assert.match(context, /\[W1\] Kaya AI Grand Challenge: A competition for AI agents\. \(https:\/\/example\.org\/kaya\)/);
    assert.ok(calls.every((u) => !/Aarya|Shop/i.test(decodeURIComponent(u))), "no names or project in any request");
    assert.equal(await deps.webContext(team.id, "What is the team working on?"), "");
    service.store.set("webAnswers", false);
    calls.length = 0;
    assert.equal(await deps.webContext(team.id, "What is the Kaya AI Grand Challenge?"), "");
    assert.deepEqual(calls, [], "off: no requests");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
