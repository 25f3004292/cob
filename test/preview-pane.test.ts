import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PreviewServer, previewAddress, previewCommand } from "../src/core/preview";
import { navigationAllowed } from "../src/main/window-safety";
import { PreviewControls, PreviewPaneView } from "../src/renderer/preview-pane";
import { freePort } from "../src/core/stage/runner";

test("the command comes from the saved setting, then dev, then start", () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-preview-"));
  try {
    assert.equal(previewCommand(root), null, "nothing to run");
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { start: "node s.js" } }));
    assert.deepEqual(previewCommand(root), { command: "npm run start", from: "start" });
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { dev: "vite", start: "node s.js" } }));
    assert.deepEqual(previewCommand(root), { command: "npm run dev", from: "dev" });
    assert.deepEqual(previewCommand(root, "python -m http.server 9000"), { command: "python -m http.server 9000", from: "saved" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the port is read from the server's output in its usual shapes", () => {
  assert.deepEqual(previewAddress("  VITE v5  ready in 300 ms\n  ➜  Local:   \u001b[36mhttp://localhost:5173/\u001b[39m"), { port: 5173, url: "http://localhost:5173/" });
  assert.deepEqual(previewAddress("Server running at http://127.0.0.1:3000"), { port: 3000, url: "http://localhost:3000/" });
  assert.deepEqual(previewAddress("ready - started server on 0.0.0.0:3001, url: http://0.0.0.0:3001"), { port: 3001, url: "http://localhost:3001/" });
  assert.deepEqual(previewAddress("Listening on port 8080"), { port: 8080, url: "http://localhost:8080/" });
  assert.equal(previewAddress("compiling..."), null);
});

test("the server runs from the project, is found by its output, and stops when the preview closes", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-preview-"));
  const port = await freePort();
  writeFileSync(join(root, "s.js"), `require("node:http").createServer((q, s) => s.end("hi")).listen(${port}, "127.0.0.1", () => console.log("Server running at http://127.0.0.1:${port}"));`);
  const server = new PreviewServer();
  try {
    const address = await server.start(root, "node s.js", 15_000);
    assert.deepEqual(address, { port, url: `http://localhost:${port}/` });
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "hi");
    assert.equal(server.status().running, true);
    assert.match(server.status().log.join("\n"), /Server running at/);
    server.stop();
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(server.status().running, false);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) }), "stopped");
  } finally {
    server.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the preview only shows the project on this PC", () => {
  assert.ok(navigationAllowed("preview", "http://localhost:5173/about", { port: 5173 }));
  assert.ok(!navigationAllowed("preview", "https://example.com/", { port: 5173 }));
  assert.ok(!navigationAllowed("preview", "http://localhost:9999/", { port: 5173 }), "another local server");
});

test("the pane renders its controls and the server's log", () => {
  const controls = renderToStaticMarkup(React.createElement(PreviewControls, { state: { open: true, expanded: false, width: 560, url: "http://localhost:5173/" }, onAction: () => undefined }));
  assert.match(controls, /Preview · http:\/\/localhost:5173\//);
  for (const label of ["Reload", "Open in browser", "Expand", "Stop"]) assert.match(controls, new RegExp(`>${label}</button>`));
  assert.equal(renderToStaticMarkup(React.createElement(PreviewControls, { state: { open: false, expanded: false, width: 560 }, onAction: () => undefined })), "");
  const pane = renderToStaticMarkup(React.createElement(PreviewPaneView, { status: { running: true, command: "npm run dev", url: "http://localhost:5173/", log: ["VITE ready", "page reload src/App.tsx"] }, command: "", onCommand: () => undefined, onStart: () => undefined }));
  assert.match(pane, /Running at http:\/\/localhost:5173\/ \(npm run dev\)\./);
  assert.match(pane, /<pre class="preview-log" aria-label="Server log">VITE ready\npage reload src\/App\.tsx<\/pre>/);
  assert.match(pane, /Restart the preview/);
});
