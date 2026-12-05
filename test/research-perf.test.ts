import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  installPerf,
  perfHistory,
  recordPerf,
} from "../src/core/research/perf";
import {
  formatPerfOutput,
  parsePerfOutput,
  type PerfReport,
} from "../src/core/research/perf-contract";
import { topics } from "../src/core/research/topics";

function report(
  version = "1",
  value = 100,
  environment = "test-runtime",
): PerfReport {
  return {
    schemaVersion: 1,
    version,
    measuredAt: "2026-11-22T12:00:00.000Z",
    environment,
    metrics: [{ key: "cli.startup", value, unit: "ms" }],
  };
}

test("performance runs retain versions and insertion order after reopening the database", () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-perf-"));
  const path = join(root, "perf.sqlite");
  let db = new DatabaseSync(path);
  try {
    installPerf(db);
    recordPerf(db, "alpha", report());
    recordPerf(db, "alpha", report("2", 110));
    recordPerf(db, "alpha", report("2", 120));
    db.close();
    db = new DatabaseSync(path);
    assert.deepEqual(
      perfHistory(db, "alpha").map((run) => [
        run.version,
        run.metrics[0].value,
      ]),
      [
        ["1", 100],
        ["2", 110],
        ["2", 120],
      ],
    );
    assert.equal(perfHistory(db, "alpha", "2").length, 2);
    assert.equal(perfHistory(db, "other").length, 0);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("strictly over 15 percent raises a research topic and same-version reruns keep the different-version baseline", () => {
  const db = new DatabaseSync(":memory:");
  try {
    recordPerf(db, "a", report());
    assert.deepEqual(recordPerf(db, "a", report("2", 115)), {
      regressions: [],
      topicsAdded: 0,
    });
    const result = recordPerf(db, "a", report("2", 116));
    assert.deepEqual(result.regressions, [
      { key: "cli.startup", previous: 100, current: 116, percent: 16 },
    ]);
    assert.equal(result.topicsAdded, 1);
    assert.equal(topics(db, "a")[0].origin, "research");
    assert.equal(recordPerf(db, "a", report("2", 130)).topicsAdded, 0);
    assert.equal(topics(db, "a").length, 1);
    assert.equal(recordPerf(db, "a", report("3", 149.5)).regressions.length, 0);
    assert.equal(
      recordPerf(db, "a", report("3", 151)).regressions[0].previous,
      130,
    );
  } finally {
    db.close();
  }
});

test("baselines are isolated by team, environment and unit, and missing or zero values do not regress", () => {
  const db = new DatabaseSync(":memory:");
  try {
    recordPerf(db, "a", report());
    assert.equal(recordPerf(db, "b", report("2", 1000)).regressions.length, 0);
    assert.equal(
      recordPerf(db, "a", report("2", 1000, "another-runtime")).regressions
        .length,
      0,
    );
    const bytes = report("2", 1000);
    bytes.metrics[0].unit = "bytes";
    assert.equal(recordPerf(db, "a", bytes).regressions.length, 0);
    assert.equal(
      recordPerf(db, "a", report("3", 2000)).regressions.length,
      0,
      "latest different version has incompatible units",
    );
    recordPerf(db, "zero", report("1", 0));
    assert.equal(recordPerf(db, "zero", report("2", 10)).regressions.length, 0);
    const missing = report();
    missing.metrics = [];
    recordPerf(db, "missing", missing);
    assert.equal(
      recordPerf(db, "missing", report("2", 10)).regressions.length,
      0,
    );
    assert.equal(recordPerf(db, "same", report("1", 1)).regressions.length, 0);
    assert.equal(
      recordPerf(db, "same", report("1", 100)).regressions.length,
      0,
    );
  } finally {
    db.close();
  }
});

test("the three slowest duration test areas become bounded, deduplicated research topics", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const measured = report();
    measured.metrics = ["alpha", "bravo", "charlie", "delta"].map(
      (name, index) => ({
        key: `test:${name}.test.ts`,
        value: (index + 1) * 100,
        unit: "ms",
      }),
    );
    measured.metrics.push({
      key: "test:large-file",
      value: 100000,
      unit: "bytes",
    });
    assert.equal(recordPerf(db, "a", measured).topicsAdded, 3);
    const created = topics(db, "a");
    assert.equal(created.length, 3);
    assert.ok(
      created.every(
        (topic) =>
          topic.origin === "research" &&
          topic.question.length <= 500 &&
          topic.why.length <= 300,
      ),
    );
    assert.ok(
      created.some((topic) => topic.question.includes("delta.test.ts")),
    );
    assert.ok(
      created.every(
        (topic) =>
          !topic.question.includes("alpha.test.ts") &&
          !topic.question.includes("large-file"),
      ),
    );
    assert.equal(recordPerf(db, "a", measured).topicsAdded, 0);
  } finally {
    db.close();
  }
});

test("stored reports and topic evidence redact secrets", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const measured = report("token=privatevalue");
    recordPerf(db, "a", report());
    measured.metrics[0].value = 200;
    recordPerf(db, "a", measured);
    assert.ok(!JSON.stringify(perfHistory(db, "a")).includes("privatevalue"));
    assert.ok(!JSON.stringify(topics(db, "a")).includes("privatevalue"));
  } finally {
    db.close();
  }
});

test("invalid reports are rejected before any run or topic is written", () => {
  const db = new DatabaseSync(":memory:");
  try {
    recordPerf(db, "a", report());
    const invalid: unknown[] = [
      null,
      { ...report(), version: 42 },
      { ...report(), environment: {} },
      { ...report(), extra: true },
      { ...report(), metrics: [null] },
      { ...report(), metrics: [{ key: 42, value: 1, unit: "ms" }] },
      {
        ...report(),
        metrics: [{ key: "x", value: 1, unit: "ms", extra: true }],
      },
      { ...report(), metrics: [{ key: "x", value: "1", unit: "ms" }] },
      {
        ...report(),
        metrics: [
          { key: "token=firstprivate", value: 1, unit: "ms" },
          { key: "token=secondprivate", value: 2, unit: "ms" },
        ],
      },
      { ...report(), schemaVersion: 2 },
      { ...report(), measuredAt: "not-a-date" },
      {
        ...report(),
        metrics: [{ key: "cli.startup", unit: "seconds", value: 100 }],
      },
      ...[-1, NaN, Infinity].map((value) => report("2", value)),
      { ...report(), metrics: [report().metrics[0], report().metrics[0]] },
      {
        ...report(),
        metrics: Array.from({ length: 10001 }, (_, i) => ({
          key: `test:${i}`,
          value: 1,
          unit: "ms",
        })),
      },
    ];
    for (const value of invalid)
      assert.throws(() => recordPerf(db, "a", value as PerfReport));
    assert.equal(perfHistory(db, "a").length, 1);
    assert.equal(topics(db, "a").length, 0);
    assert.throws(() => recordPerf(db, "", report()));
  } finally {
    db.close();
  }
});

test("topic creation rolls back with failed storage and successful recording respects an outer transaction", () => {
  const db = new DatabaseSync(":memory:");
  try {
    recordPerf(db, "a", report());
    db.exec(
      "CREATE TRIGGER reject_perf BEFORE INSERT ON team_perf_runs BEGIN SELECT RAISE(ABORT, 'blocked'); END",
    );
    assert.throws(() => recordPerf(db, "a", report("2", 200)), /blocked/);
    assert.equal(perfHistory(db, "a").length, 1);
    assert.equal(topics(db, "a").length, 0);
    db.exec("DROP TRIGGER reject_perf; BEGIN");
    assert.equal(recordPerf(db, "a", report("2", 200)).topicsAdded, 1);
    db.exec("ROLLBACK");
    assert.equal(perfHistory(db, "a").length, 1);
    assert.equal(topics(db, "a").length, 0);
  } finally {
    db.close();
  }
});

test("parsePerfOutput reads the agreed measure line amid npm diagnostics", () => {
  const measured = report();
  const line = formatPerfOutput(measured);
  assert.match(line, /^COBBLE_PERF_V1 \{/);
  assert.equal(line.split(/\r?\n/).length, 1);
  assert.deepEqual(
    parsePerfOutput(
      `> cobble measure\n> tsx src/core/research/measure.ts\nDesktop build missing; skipped\n${line}\n`,
    ),
    measured,
  );
  assert.deepEqual(
    parsePerfOutput(`COBBLE_PERF_V1 ${JSON.stringify(measured)}`),
    measured,
  );
  assert.throws(() => parsePerfOutput("no measurements"));
  assert.throws(() => parsePerfOutput(`${line}\n${line}`));
  assert.throws(() => parsePerfOutput("COBBLE_PERF_V1 {broken"));
});

test("parsePerfOutput rejects invalid payloads rather than accepting partial measurements", () => {
  for (const payload of [
    { ...report(), schemaVersion: 0 },
    { ...report(), measuredAt: "yesterday" },
    { ...report(), metrics: [{ key: "cli.startup", value: -1, unit: "ms" }] },
    { ...report(), metrics: [{ key: "cli.startup", value: null, unit: "ms" }] },
    {
      ...report(),
      metrics: [{ key: "cli.startup", value: 1, unit: "seconds" }],
    },
    { ...report(), metrics: [report().metrics[0], report().metrics[0]] },
    {
      ...report(),
      metrics: Array.from({ length: 10001 }, (_, i) => ({
        key: `test:${i}`,
        value: 1,
        unit: "ms",
      })),
    },
  ])
    assert.throws(() =>
      parsePerfOutput(`COBBLE_PERF_V1 ${JSON.stringify(payload)}`),
    );
  assert.throws(() =>
    parsePerfOutput(
      'COBBLE_PERF_V1 {"schemaVersion":1,"version":"1","measuredAt":"2026-11-22T12:00:00.000Z","environment":"test","metrics":[{"key":"cli.startup","value":1e999,"unit":"ms"}]}',
    ),
  );
});
