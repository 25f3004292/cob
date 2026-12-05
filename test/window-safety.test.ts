import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  APP_CSP,
  EXTERNAL_CSP,
  guardContents,
  navigationAllowed,
  windowCsp,
  windowPreferences,
  withCsp,
  WINDOW_KINDS,
  type GuardedContents,
} from "../src/main/window-safety";

test("no window kind ever gets Node access", () => {
  for (const kind of WINDOW_KINDS) {
    const prefs = windowPreferences(kind, "preload.cjs") as Record<string, unknown>;
    assert.equal(prefs.nodeIntegration, false, kind);
    assert.equal(prefs.nodeIntegrationInWorker, false, kind);
    assert.equal(prefs.nodeIntegrationInSubFrames, false, kind);
    assert.equal(prefs.contextIsolation, true, kind);
    assert.equal(prefs.sandbox, true, kind);
    assert.equal(prefs.webviewTag, false, kind);
    if (["sign-in", "preview", "stage"].includes(kind)) {
      assert.equal(prefs.preload, undefined, `${kind}: pages Cobble does not own never get the app's bridge`);
      assert.equal(prefs.partition, `persist:cobble-${kind}`, `${kind}: its own cookies, apart from the app`);
    } else assert.equal(prefs.preload, "preload.cjs");
  }
});

test("each kind has a content security policy, and the app's matches its page", () => {
  const html = readFileSync("src/renderer/index.html", "utf8");
  assert.ok(html.includes(`content="${APP_CSP}"`), "index.html carries the same app policy");
  for (const kind of WINDOW_KINDS) assert.match(windowCsp(kind), /object-src 'none'/, kind);
  const headers = withCsp("sign-in", { "content-security-policy": ["default-src https:"], "x-frame-options": "DENY" });
  assert.deepEqual(headers["Content-Security-Policy"], ["default-src https:", EXTERNAL_CSP], "the provider's own policy is kept, ours is added");
  assert.deepEqual(headers["x-frame-options"], ["DENY"]);
  assert.deepEqual(withCsp("app", {})["Content-Security-Policy"], [APP_CSP]);
});

test("navigation stays on each kind's allowed hosts", () => {
  const app = "file:///C:/cobble/dist/renderer/index.html";
  assert.ok(navigationAllowed("app", `${app}#chat`, { appUrl: app }));
  assert.ok(!navigationAllowed("app", "https://example.com", { appUrl: app }));
  assert.ok(!navigationAllowed("chat", "file:///C:/Windows/system32/x.html", { appUrl: app }));
  assert.ok(navigationAllowed("sign-in", "https://claude.ai/login", { agent: "claude" }));
  assert.ok(!navigationAllowed("sign-in", "https://claude.ai/login", { agent: "codex" }), "only that provider's hosts");
  assert.ok(!navigationAllowed("sign-in", "https://claude.ai/login"), "no provider: nothing");
  assert.ok(navigationAllowed("preview", "http://127.0.0.1:5173/about", { port: 5173 }));
  assert.ok(!navigationAllowed("preview", "http://127.0.0.1:9999/", { port: 5173 }), "another local server");
  assert.ok(!navigationAllowed("stage", "https://cdn.example.com/app.js", { port: 4000 }));
  assert.ok(!navigationAllowed("stage", "file:///C:/secret.txt", { port: 4000 }));
});

test("the guards refuse outside navigation, pop-ups, webviews, permissions and downloads", async () => {
  const listeners: Record<string, (event: { preventDefault(): void }, url: string) => void> = {};
  let openHandler: ((d: { url: string }) => { action: "deny" }) | undefined;
  let permission: ((c: unknown, p: string, cb: (g: boolean) => void) => void) | undefined;
  let download: ((e: { preventDefault(): void }) => void) | undefined;
  let headers: ((d: { responseHeaders?: Record<string, string[]> }, cb: (r: { responseHeaders: Record<string, string[]> }) => void) => void) | undefined;
  const loaded: string[] = [];
  const contents: GuardedContents = {
    on: (event, listener) => void (listeners[event] = listener),
    setWindowOpenHandler: (h) => void (openHandler = h),
    loadURL: async (url) => void loaded.push(url),
    session: {
      setPermissionRequestHandler: (h) => void (permission = h),
      on: (_e, l) => void (download = l),
      webRequest: { onHeadersReceived: (l) => void (headers = l) },
    },
  };
  const external: string[] = [];
  guardContents(contents, "sign-in", () => ({ agent: "codex" }), (url) => external.push(url));
  const fire = (event: string, url: string) => {
    let prevented = false;
    listeners[event]!({ preventDefault: () => (prevented = true) }, url);
    return prevented;
  };
  assert.equal(fire("will-navigate", "https://auth.openai.com/log-in"), false, "the provider's page is allowed");
  assert.equal(fire("will-navigate", "https://evil.example.com/"), true);
  assert.deepEqual(external, ["https://evil.example.com/"], "outside links open in the user's browser");
  assert.equal(fire("will-redirect", "http://localhost:1455/auth/callback?code=1"), false, "the CLI's callback");
  assert.equal(fire("will-redirect", "https://evil.example.com/"), true);
  assert.equal(fire("will-attach-webview", ""), true);
  assert.deepEqual(openHandler!({ url: "https://chatgpt.com/auth" }), { action: "deny" });
  assert.deepEqual(loaded, ["https://chatgpt.com/auth"], "a provider pop-up stays in the side window");
  let granted: boolean | undefined;
  permission!(null, "media", (g) => (granted = g));
  assert.equal(granted, false);
  let cancelled = false;
  download!({ preventDefault: () => (cancelled = true) });
  assert.equal(cancelled, true);
  let response: Record<string, string[]> = {};
  headers!({ responseHeaders: {} }, (r) => (response = r.responseHeaders));
  assert.deepEqual(response["Content-Security-Policy"], [EXTERNAL_CSP]);
});
