import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StagePanelView, StageReportView } from "../src/renderer/stage-panel";
import { measureProcessTree } from "../src/core/stage/runner";
import type { StageReport } from "../src/core/service";

const passing: StageReport = {
  commit: "abc1234def",
  at: "2026-11-25T10:00:00Z",
  passed: true,
  failures: [],
  notes: ["Slow page: /reports took 3.4 s"],
  pages: [
    { path: "/", status: 200, loadMs: 420, consoleErrors: [], screenshot: "C:\\stage\\shots\\index.png" },
    { path: "/reports", status: 200, loadMs: 3400, consoleErrors: [] },
  ],
  scenarios: [{ name: "Sign up", passed: true, ms: 900 }],
  log: "listening on 4123",
  resources: { peakMemoryMb: 182, cpuSeconds: 3.5, processes: 3 },
};
const failing: StageReport = {
  ...passing,
  commit: "fff0000aaa",
  passed: false,
  failures: ["/checkout answered 500", "Scenario “Buy” failed at step 2 (click #buy): nothing matches #buy"],
  notes: [],
  pages: [{ path: "/checkout", status: 500, loadMs: 80, consoleErrors: ["TypeError: cart is null"] }],
  scenarios: [{ name: "Buy", passed: false, ms: 300, failedStep: { number: 2, step: "click #buy", reason: "nothing matches #buy" }, screenshot: "C:\\stage\\shots\\Buy-step2.png" }],
  resources: undefined,
};

test("a passing report shows its pages, screenshots, scenarios and resource use", () => {
  const html = renderToStaticMarkup(React.createElement(StageReportView, { report: passing }));
  assert.match(html, /class="stage-report is-passed"/);
  assert.match(html, /Passed · <code>abc1234<\/code>/);
  assert.match(html, /Peak memory 182 MB · CPU time 3\.5 s · 3 processes/);
  assert.match(html, /<td>\/reports<\/td><td>200<\/td><td>3\.4 s<\/td>/);
  assert.match(html, /<img src="file:\/\/\/C:\/stage\/shots\/index\.png" alt="Screenshot of \/"/);
  assert.match(html, /✓ Sign up/);
  assert.match(html, /Slow page: \/reports took 3\.4 s/);
  assert.match(html, /<summary>Server log<\/summary><pre>listening on 4123<\/pre>/);
});

test("a failing report shows what failed, the failing step with its screenshot, and missing measurements", () => {
  const html = renderToStaticMarkup(React.createElement(StageReportView, { report: failing }));
  assert.match(html, /class="stage-report is-failed"/);
  assert.match(html, /<li>\/checkout answered 500<\/li>/);
  assert.match(html, /<tr class="is-bad"><td>\/checkout<\/td><td>500<\/td>/);
  assert.match(html, /✗ Buy — step 2 \(click #buy\): nothing matches #buy<img src="file:\/\/\/C:\/stage\/shots\/Buy-step2\.png"/);
  assert.match(html, /Resource use was not measured\./);
});

test("the screen lists the last run of each commit and starts a run", () => {
  const html = renderToStaticMarkup(React.createElement(StagePanelView, { reports: [failing, passing], onSelect: () => undefined, onRun: () => undefined }));
  assert.match(html, /<button type="button">Run the stage<\/button>/);
  assert.match(html, /<option value="fff0000aaa"[^>]*>fff0000 · failed<\/option><option value="abc1234def">abc1234 · passed<\/option>/);
  assert.match(html, /Failed · <code>fff0000<\/code>/, "the newest is shown first");
  const chosen = renderToStaticMarkup(React.createElement(StagePanelView, { reports: [failing, passing], selected: "abc1234def", onSelect: () => undefined }));
  assert.match(chosen, /Passed · <code>abc1234<\/code>/);
  assert.match(renderToStaticMarkup(React.createElement(StagePanelView, { reports: [], onSelect: () => undefined })), /has not run yet/);
});

test("resource use of a process tree is measured", () => {
  const used = measureProcessTree(process.pid);
  assert.ok(used, "this process can be measured");
  assert.ok(used.peakMemoryMb > 0);
  assert.ok(used.processes >= 1);
  assert.equal(measureProcessTree(2 ** 30), null, "a process that does not exist");
});
