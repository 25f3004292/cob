import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectRunCommand, freePort, StageRunner } from "../src/core/stage/runner";

const FIXTURE = `
const http = require("node:http");
const os = require("node:os");
const delay = Number(process.env.READY_DELAY || 0);
setTimeout(() => {
  http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ nodeOptions: process.env.NODE_OPTIONS, priority: os.getPriority(), port: process.env.PORT }));
  }).listen(Number(process.env.PORT), "127.0.0.1", () => console.log("listening"));
}, delay);
`;

function project() {
  const root = mkdtempSync(join(tmpdir(), "cobble-stage-"));
  writeFileSync(join(root, "server.js"), FIXTURE);
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { start: "node server.js" } }));
  return root;
}

test("the run command is read from the project", () => {
  const root = project();
  try {
    assert.equal(detectRunCommand(root), "npm run start");
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { dev: "vite", preview: "vite preview" } }));
    assert.equal(detectRunCommand(root), "npm run preview", "a production preview is preferred");
    assert.equal(detectRunCommand(join(root, "missing")), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a free port is found", async () => {
  const port = await freePort();
  assert.ok(port > 0 && port < 65536);
});

test("the stage starts on a free port, waits until ready, is capped and low priority, and runs one at a time", async () => {
  const root = project();
  const stops: string[] = [];
  const runner = new StageRunner(join(root, ".cobble"), (r) => stops.push(r));
  try {
    const info = await runner.start({ workspace: root, command: "node server.js", env: { READY_DELAY: "700" }, memoryMb: 256 });
    assert.match(info.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const body = (await (await fetch(info.url)).json()) as { nodeOptions: string; priority: number; port: string };
    assert.equal(body.port, String(info.port), "the project got the free port");
    assert.match(body.nodeOptions, /--max-old-space-size=256/, "memory cap applied");
    assert.ok(body.priority > 0, `low priority applied (got ${body.priority})`);
    assert.ok(existsSync(join(root, ".cobble", "stage.pid")), "the running stage is remembered");
    await assert.rejects(runner.start({ workspace: root, command: "node server.js" }), /Only one stage runs at a time/);
    runner.stop();
    assert.deepEqual(stops, ["done"]);
    assert.equal(runner.running, null);
    assert.ok(!existsSync(join(root, ".cobble", "stage.pid")));
    await new Promise((r) => setTimeout(r, 500));
    await assert.rejects(fetch(info.url, { signal: AbortSignal.timeout(1500) }), "the server is gone");
  } finally {
    runner.stop("closed");
    rmSync(root, { recursive: true, force: true });
  }
});

test("an idle stage stops by itself, and a project that never answers is reported", async () => {
  const root = project();
  const runner = new StageRunner(undefined);
  try {
    await runner.start({ workspace: root, command: "node server.js", idleMs: 300 });
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(runner.running, null);
    assert.equal(runner.lastStop, "idle");
    writeFileSync(join(root, "broken.js"), "console.log('crashing'); process.exit(3);");
    await assert.rejects(runner.start({ workspace: root, command: "node broken.js" }), /stopped before it answered[\s\S]*crashing/);
    assert.equal(runner.running, null, "a failed start leaves nothing running");
  } finally {
    runner.stop("closed");
    rmSync(root, { recursive: true, force: true });
  }
});
