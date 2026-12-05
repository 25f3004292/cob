import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { appendAppLog, filterLogs, parseLogText, runLogEntries } from "../src/core/logs";
import { LogsView } from "../src/renderer/logs-panel";
import { CobbleService } from "../src/core/service";
import { DEFAULT_BUDGET, type TeamRun } from "../src/core/team/types";

const KEY = "sk-ant-" + "z".repeat(40);

test("log lines are read with their level, time and run, and secrets removed", () => {
  const entries = parseLogText(
    [
      "2026-11-25T10:00:00.000Z [info] Keep building tick",
      `2026-11-25T10:01:00.000Z [error] run 42836653 failed: api_key=${KEY}`,
      "    at Object.<anonymous> (service.ts:10:3)",
      "Retrying after a timed out request",
    ].join("\n"),
    "daemon",
  );
  assert.equal(entries.length, 3, "the stack frame joins its line");
  assert.deepEqual([entries[0]!.level, entries[1]!.level, entries[2]!.level], ["info", "error", "warn"]);
  assert.equal(entries[1]!.runId, "42836653");
  assert.doesNotMatch(entries[1]!.text, /sk-ant-z/);
  assert.match(entries[1]!.text, /\nat Object/);
});

test("logs are filtered by level and run and rendered", () => {
  const now = "2026-11-25T10:05:00.000Z";
  const entries = [
    ...parseLogText("2026-11-25T10:00:00.000Z [info] started\n2026-11-25T10:02:00.000Z [error] build failed", "app"),
    ...runLogEntries([
      { id: "e1", runId: "aaaaaaaa-1111", kind: "task", message: "T1 started", createdAt: now },
      { id: "e2", runId: "aaaaaaaa-1111", taskId: "T1", kind: "failed", message: `check failed with token=${KEY}`, createdAt: now },
      { id: "e3", runId: "bbbbbbbb-2222", kind: "task", message: "other run", createdAt: now },
    ]),
  ];
  const errors = filterLogs(entries, { level: "error" });
  assert.deepEqual(errors.map((e) => e.text), ["T1: check failed with token=[redacted]", "build failed"]);
  assert.deepEqual(filterLogs(entries, { runId: "aaaaaaaa" }).map((e) => e.runId), ["aaaaaaaa", "aaaaaaaa"]);
  assert.equal(filterLogs(entries, { level: "warn", source: "app" }).length, 1);
  const html = renderToStaticMarkup(React.createElement(LogsView, { entries: errors, filter: { level: "error" }, onFilter: () => undefined }));
  assert.match(html, /<li class="log-error">/);
  assert.match(html, /run · aaaaaaaa · error/);
  assert.match(html, /T1: check failed with token=\[redacted\]/);
  assert.doesNotMatch(html, /sk-ant/);
  assert.match(renderToStaticMarkup(React.createElement(LogsView, { entries: [], filter: {}, onFilter: () => undefined })), /No log lines match/);
});

test("the service merges the app, daemon and run logs", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-logs-"));
  const db = join(root, "c.sqlite");
  const service = new CobbleService(db, undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    appendAppLog(`${db}.app.log`, "error", `sign-in failed ${KEY}`, new Date("2026-11-25T09:00:00Z"));
    assert.doesNotMatch(readFileSync(`${db}.app.log`, "utf8"), /sk-ant-z/, "secrets never reach the file");
    writeFileSync(`${db}.daemon.log`, "2026-11-25T09:30:00.000Z [warn] slow tick\n");
    const now = new Date().toISOString();
    service.teamStore.saveRun({ id: "cccccccc-3333", teamId: team.id, state: "done", goal: "g", budget: DEFAULT_BUDGET, pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun);
    service.teamStore.event("cccccccc-3333", "task", "T1 done");
    const all = service.logs();
    assert.deepEqual([...new Set(all.map((e) => e.source))].sort(), ["app", "daemon", "run"]);
    assert.deepEqual(service.logs({ level: "error" }).map((e) => e.source), ["app"]);
    assert.deepEqual(service.logs({ runId: "cccccccc", source: "run" }).map((e) => e.text), ["T1 done"]);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
