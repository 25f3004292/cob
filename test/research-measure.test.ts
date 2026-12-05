import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  collectPerfReport,
  runProcess,
  type CollectorDependencies,
  type ProcessRequest,
} from "../src/core/research/measure-collect";
import {
  formatPerfOutput,
  parsePerfOutput,
  type PerfReport,
} from "../src/core/research/perf-contract";
import { runMeasure } from "../src/core/research/measure";
import { finishPerfProbe } from "../src/main/perf-probe";

test("desktop probe settles before measuring actual app process working sets", async () => {
  const events: string[] = [];
  const lines: string[] = [];
  const dependencies = {
    settle: async (milliseconds: number) => {
      events.push(`settle:${milliseconds}`);
    },
    workingSets: () => {
      events.push("memory");
      return [100, 200];
    },
    launchedAt: 100,
    output: (line: string) => lines.push(line),
  };
  await finishPerfProbe(250, dependencies);
  assert.deepEqual(events, ["settle:5000", "memory"]);
  assert.deepEqual(JSON.parse(lines[0].slice(20)), {
    launchedAt: 100,
    readyAt: 250,
    workingSetBytes: 307200,
  });
  await assert.rejects(
    finishPerfProbe(250, { ...dependencies, workingSets: () => [NaN] }),
  );
  await assert.rejects(
    finishPerfProbe(250, { ...dependencies, launchedAt: 300 }),
  );
});

const report: PerfReport = {
  schemaVersion: 1,
  version: "1.0.0",
  measuredAt: "2026-01-01T00:00:00.000Z",
  environment: "test",
  metrics: [{ key: "cli.startup", value: 10, unit: "ms" }],
};

test("shared report format accepts npm noise and rejects malformed or unsafe payloads", () => {
  const line = formatPerfOutput(report);
  assert.deepEqual(
    parsePerfOutput(`> npm measure\n\n${line}\nfinished`),
    report,
  );
  for (const invalid of [
    { ...report, schemaVersion: 2 },
    { ...report, measuredAt: "2026-02-30T00:00:00.000Z" },
    { ...report, metrics: [{ key: "a", value: -1, unit: "ms" }] },
    { ...report, metrics: [{ key: "a", value: 1, unit: "seconds" }] },
    { ...report, metrics: [...report.metrics, ...report.metrics] },
    {
      ...report,
      metrics: Array.from({ length: 1001 }, (_, i) => ({
        key: String(i),
        value: 1,
        unit: "ms",
      })),
    },
    { ...report, version: "password=private" },
    { ...report, extra: true },
  ])
    assert.throws(() =>
      parsePerfOutput(`COBBLE_PERF_V1 ${JSON.stringify(invalid)}`),
    );
  assert.throws(() =>
    formatPerfOutput({
      ...report,
      metrics: [{ key: "x", value: Infinity, unit: "ms" }],
    }),
  );
  assert.throws(() => parsePerfOutput(`${line}\n${line}`));
  assert.throws(() => parsePerfOutput("COBBLE_PERF_V1 {"));
  assert.throws(() => parsePerfOutput("no report"));
});

function fixture() {
  const requests: ProcessRequest[] = [];
  const removed: string[] = [];
  const d: CollectorDependencies = {
    async run(request) {
      requests.push(request);
      if (request.args.includes("--help"))
        return { output: "help", elapsedMs: 12 };
      if (request.args.includes("--test"))
        return {
          output: "ok 1 - test\n# duration_ms 25\n# fail 0",
          elapsedMs: 30,
        };
      return {
        output:
          'COBBLE_DESKTOP_PERF {"launchedAt":100,"readyAt":250,"workingSetBytes":4096}',
        elapsedMs: 5150,
      };
    },
    async files(path) {
      return path.endsWith("test")
        ? [join(path, "sample.test.ts")]
        : [join(path, "a.js"), join(path, "a.css"), join(path, "a.js.map")];
    },
    async size() {
      return 50;
    },
    async read(path) {
      return path.endsWith("package.json")
        ? '{"version":"1.0.0"}'
        : "electron.exe";
    },
    async temporary() {
      return join(process.cwd(), "fake-perf-profile");
    },
    async remove(path) {
      removed.push(path);
    },
    now: () => new Date(report.measuredAt),
  };
  return { d, requests, removed };
}

test("collectors measure built targets with isolated bounded processes and clean up", async () => {
  const { d, requests, removed } = fixture();
  const result = await collectPerfReport({ dependencies: d });
  assert.deepEqual(result.metrics, [
    { key: "cli.startup", value: 12, unit: "ms" },
    { key: "renderer.bundle", value: 100, unit: "bytes" },
    { key: "desktop.startup", value: 150, unit: "ms" },
    { key: "desktop.idleMemory", value: 4096, unit: "bytes" },
    { key: "test:test/sample.test.ts", value: 25, unit: "ms" },
  ]);
  assert.equal(removed.length, 1);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.ok(request.timeoutMs > 0 && request.timeoutMs <= 120_000);
    assert.equal(request.env.HOME, removed[0]);
    assert.equal(request.env.COBBLE_RENDERER_URL, undefined);
    assert.equal(request.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.ok(request.env.COBBLE_DATA?.startsWith(removed[0]));
  }
  assert.equal(requests[1].env.COBBLE_PERF_PROFILE, removed[0]);
});

test("collector failures omit unavailable measurements and report diagnostics", async () => {
  const { d, removed } = fixture();
  const diagnostics: string[] = [];
  d.run = async () => {
    throw new Error("password=private");
  };
  d.files = async () => {
    throw new Error("missing build");
  };
  const result = await collectPerfReport({
    dependencies: d,
    diagnostic: (line) => diagnostics.push(line),
  });
  assert.deepEqual(result.metrics, []);
  assert.equal(diagnostics.length, 4);
  assert.ok(diagnostics.every((line) => !line.includes("private")));
  assert.equal(removed.length, 1);
});

test("failed test TAP cannot be reported as a successful test measurement", async () => {
  const { d } = fixture();
  d.run = async () => ({
    output: "not ok 1 - bad\n# duration_ms 2\n# fail 1",
    elapsedMs: 3,
  });
  const result = await collectPerfReport({ dependencies: d });
  assert.ok(!result.metrics.some((metric) => metric.key.startsWith("test:")));
});

test("skip-tests avoids test execution; cleanup failure is surfaced", async () => {
  const { d, requests } = fixture();
  await collectPerfReport({ dependencies: d, skipTests: true });
  assert.equal(requests.length, 2);
  d.remove = async () => {
    throw new Error("cleanup failed");
  };
  await assert.rejects(
    collectPerfReport({ dependencies: d, skipTests: true }),
    /cleanup failed/,
  );
});

test("command emits the shared report and persists only with both explicit flags", async () => {
  const lines: string[] = [];
  const persisted: unknown[] = [];
  const dependencies = {
    collect: async () => report,
    output: (line: string) => lines.push(line),
    persist: async (path: string, team: string, value: PerfReport) => {
      persisted.push([path, team, value]);
    },
  };
  await runMeasure([], dependencies);
  assert.deepEqual(parsePerfOutput(lines[0]), report);
  assert.equal(persisted.length, 0);
  await runMeasure(
    ["--db", "existing.sqlite", "--team", "team-1"],
    dependencies,
  );
  assert.deepEqual(persisted, [["existing.sqlite", "team-1", report]]);
  for (const args of [
    ["--db", "db"],
    ["--team", "id"],
    ["--db", "", "--team", "id"],
    ["--unknown"],
  ])
    await assert.rejects(runMeasure(args, dependencies));
  let skip: boolean | undefined;
  await runMeasure(["--skip-tests"], {
    ...dependencies,
    collect: async (options) => {
      skip = options.skipTests;
      return report;
    },
  });
  assert.equal(skip, true);
  await assert.rejects(
    runMeasure(["--db", "db", "--team", "id"], {
      ...dependencies,
      persist: async () => {
        throw new Error("failed");
      },
    }),
  );
});

test("default command persistence uses an existing repository team and database", async () => {
  const { mkdtempSync, rmSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { Store } = await import("../src/core/store");
  const { perfHistory } = await import("../src/core/research/perf");
  const root = mkdtempSync(join(tmpdir(), "cobble-measure-test-"));
  const path = join(root, "project.sqlite");
  const store = new Store(path);
  const lines: string[] = [];
  const dependencies = {
    collect: async () => report,
    output: (line: string) => lines.push(line),
  };
  try {
    store.db
      .prepare("INSERT INTO teams(id,data) VALUES(?,?)")
      .run("existing", "{}");
    await runMeasure(["--db", path, "--team", "existing"], dependencies);
    assert.deepEqual(perfHistory(store.db, "existing"), [report]);
    assert.deepEqual(parsePerfOutput(lines[0]), report);
    await assert.rejects(
      runMeasure(["--db", path, "--team", "missing"], dependencies),
      /Team does not exist/,
    );
    assert.equal(
      store.db.prepare("SELECT count(*) AS n FROM team_perf_runs").get()?.n,
      1,
    );
    const missing = join(root, "missing.sqlite");
    await assert.rejects(
      runMeasure(["--db", missing, "--team", "existing"], dependencies),
    );
    assert.equal(existsSync(missing), false);
    assert.equal(lines.length, 1);
  } finally {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("process lifecycle clears timers on close, errors and hard timeout without repeated tree killers", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  for (const outcome of ["close", "error", "timeout"] as const) {
    const child = Object.assign(new EventEmitter(), {
      pid: 123,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
    const active = new Set<unknown>();
    const callbacks: Array<() => void> = [];
    let spawns = 0;
    const killer = Object.assign(new EventEmitter(), {
      exitCode: 0,
      kill: () => true,
    });
    const lifecycle = {
      platform: "win32" as NodeJS.Platform,
      killGroup: (() => true) as typeof process.kill,
      spawn: (() =>
        ++spawns === 1
          ? child
          : killer) as unknown as typeof import("node:child_process").spawn,
      setTimeout: ((callback: () => void) => {
        callbacks.push(callback);
        const timer = {};
        active.add(timer);
        return timer;
      }) as unknown as typeof setTimeout,
      clearTimeout: ((timer: unknown) => {
        active.delete(timer);
      }) as typeof clearTimeout,
    };
    const result = runProcess(
      { command: "fake", args: [], cwd: ".", env: {}, timeoutMs: 5 },
      lifecycle,
    );
    if (outcome === "close") {
      child.stdout.write("measured");
      child.emit("close", 0);
      assert.equal((await result).output, "measured");
    } else if (outcome === "error") {
      child.emit("error", new Error("spawn failed"));
      await assert.rejects(result, /spawn failed/);
    } else {
      callbacks[0]();
      callbacks[1]();
      await assert.rejects(result, /did not stop/);
      assert.equal(child.stdout.destroyed, true);
      assert.equal(child.stderr.destroyed, true);
    }
    assert.equal(active.size, 0, outcome);
    assert.equal(spawns, 2, "one owned process and one tree terminator");
    // Late close must not restart termination or change the settled result.
    child.emit("close", 0);
    assert.equal(active.size, 0);
  }
});
