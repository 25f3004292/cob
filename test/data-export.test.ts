import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli";
import { exportProjectData } from "../src/core/data-export";
import { Store } from "../src/core/store";
import { TeamStore, TEAM_STORE_LIMITS } from "../src/core/team/team-store";

const files = [
  "README.md",
  "chat.jsonl",
  "decisions.jsonl",
  "members.csv",
  "runs.jsonl",
  "tasks.jsonl",
];
const email = "export-fixture@example.invalid";
const apiKey = "sk-FAKEexportRegressionKey000000000000";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cobble-export-"));
  const database = join(root, "fixture.sqlite");
  const store = new Store(database);
  store.saveProfile("Export fixture", email);
  const team = new TeamStore(store);
  const alpha = store.createTeam("Alpha", "Export", root).id;
  const beta = store.createTeam("Beta", "Other", root).id;
  const outDir = join(root, "export");
  return {
    root,
    database,
    store,
    team,
    alpha,
    beta,
    outDir,
    close() {
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

type Row = Record<string, unknown>;
function jsonl(dir: string, file: string): Row[] {
  const content = readFileSync(join(dir, file), "utf8");
  if (!content) return [];
  assert.ok(content.endsWith("\n"), `${file} ends with a newline`);
  return content
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Row);
}

// Parse quoted fields, escaped quotes, and embedded newlines without dependencies.
function csv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [],
    field = "",
    quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = !quoted;
    } else if (c === "," && !quoted) {
      row.push(field);
      field = "";
    } else if (c === "\n" && !quoted) {
      row.push(field.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  assert.equal(quoted, false, "CSV quotes are balanced");
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function insertRun(
  f: ReturnType<typeof fixture>,
  id: string,
  projectId = f.alpha,
  data: Row = {},
  at = "2026-01-01",
) {
  f.store.db
    .prepare("INSERT INTO team_runs VALUES(?,?,?,?,?)")
    .run(id, projectId, "done", at, JSON.stringify(data));
}
function insertChildren(
  f: ReturnType<typeof fixture>,
  runId: string,
  marker: string,
  data: Row = {},
) {
  const db = f.store.db;
  db.prepare("INSERT INTO team_tasks VALUES(?,?,?,?,?)").run(
    `task-${marker}`,
    runId,
    "done",
    1,
    JSON.stringify(data),
  );
  db.prepare("INSERT INTO team_decisions VALUES(?,?,?,?)").run(
    `decision-${marker}`,
    runId,
    "2026-01-01",
    JSON.stringify(data),
  );
  db.prepare("INSERT INTO team_chat(run_id,data) VALUES(?,?)").run(
    runId,
    JSON.stringify(data),
  );
}

function dictionaryPaths(value: unknown, prefix = ""): string[] {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed !== null && typeof parsed === "object")
        return [prefix, ...dictionaryPaths(parsed, `${prefix}{json}`)];
    } catch {
      /* ordinary text */
    }
  }
  if (Array.isArray(value))
    return [prefix, ...value.flatMap((v) => dictionaryPaths(v, `${prefix}[]`))];
  if (value !== null && typeof value === "object")
    return [
      prefix,
      ...Object.entries(value).flatMap(([k, v]) =>
        dictionaryPaths(v, prefix ? `${prefix}.${k}` : k),
      ),
    ].filter(Boolean);
  return [prefix];
}
function assertDictionary(dir: string) {
  const readme = readFileSync(join(dir, "README.md"), "utf8");
  for (const file of files)
    assert.ok(readme.includes(file), `dictionary explains ${file}`);
  for (const [file, fields] of Object.entries({
    "runs.jsonl": ["id", "projectId", "data"],
    "tasks.jsonl": ["id", "runId", "data"],
    "decisions.jsonl": ["id", "runId", "data"],
    "chat.jsonl": ["source", "projectId", "runId", "sequence", "data"],
  })) {
    for (const field of fields)
      assert.ok(
        readme
          .split("\n")
          .some((line) => line.startsWith(`- ${file}: ${field} `)),
        `${file}: static dictionary explains ${field}`,
      );
  }
  for (const file of files.filter((name) => name.endsWith("jsonl"))) {
    for (const row of jsonl(dir, file)) {
      for (const path of new Set(dictionaryPaths(row))) {
        assert.ok(
          readme
            .split("\n")
            .some((line) =>
              line.startsWith(`- ${JSON.stringify(`${file}: ${path}`)} `),
            ),
          `${file}: dictionary explains ${path}`,
        );
      }
    }
  }
  for (const column of csv(readFileSync(join(dir, "members.csv"), "utf8"))[0]) {
    assert.ok(
      readme.includes(`- members.csv: ${column} `),
      `dictionary explains CSV ${column}`,
    );
  }
  for (const term of [
    /UTF-?8/i,
    /JSONL|JSON Lines/i,
    /CSV/i,
    /order/i,
    /redact/i,
    /source/i,
    /type|string|number|boolean/i,
  ])
    assert.match(readme, term);
}

test("export preserves both chat sources, nested history and CSV while removing private values everywhere", async () => {
  const f = fixture();
  const homeDir = "C:\\Users\\ExportFixture";
  const privateValues = [
    apiKey,
    email,
    "opaque-api-value",
    "opaque-token-value",
    "opaque-password-value",
    "opaque-secret-value",
  ];
  const payload = {
    historicalField: "kept",
    count: 3,
    enabled: false,
    absent: null,
    nested: {
      api_key: privateValues[2],
      accessToken: privateValues[3],
      passWord: privateValues[4],
      "client-secret": privateValues[5],
    },
    messages: [
      {
        text: `${apiKey} ${email}`,
        paths: [`${homeDir}\\repo`, "c:/users/exportfixture/repo"],
      },
      [null, true, 12],
    ],
    [email]: "private key name",
    nativePath: `${homeDir}\\source`,
    slashPath: "C:/Users/ExportFixture/source",
    sibling: `${homeDir}Sibling/repo`,
  };
  try {
    insertRun(f, "run-b", f.alpha, payload, "2026-01-02");
    insertRun(f, "run-a", f.alpha, { historicalField: "older" });
    insertChildren(f, "run-b", "alpha", payload);
    f.store.db
      .prepare("INSERT INTO team_project_chat(team_id,data) VALUES(?,?)")
      .run(f.alpha, JSON.stringify(payload));
    insertRun(f, "other-run", f.beta, { sentinel: "OTHER_PROJECT_SENTINEL" });
    insertChildren(f, "other-run", "other", {
      sentinel: "OTHER_PROJECT_SENTINEL",
    });
    f.store.db
      .prepare("INSERT INTO team_project_chat(team_id,data) VALUES(?,?)")
      .run(f.beta, '{"sentinel":"OTHER_PROJECT_SENTINEL"}');
    const memberName = 'reader,"quoted"\nsecond line';
    f.store.db
      .prepare("INSERT INTO team_members VALUES(?,?,?,?,?,?,?)")
      .run(f.alpha, memberName, "researcher", "codex", null, 1, 0);
    f.store.set(`teamMemberModel:${f.alpha}:${memberName}`, "org/model:latest");
    f.store.db
      .prepare("INSERT INTO team_members VALUES(?,?,?,?,?,?,?)")
      .run(f.alpha, email, apiKey, `${homeDir}\\agent`, "", 0, 1);
    f.store.db
      .prepare("INSERT INTO team_members VALUES(?,?,?,?,?,?,?)")
      .run(f.beta, "OTHER_PROJECT_SENTINEL", "coder", "codex", null, 0, 0);
    const before = f.store.db
      .prepare("SELECT * FROM team_runs ORDER BY id")
      .all();
    mkdirSync(f.outDir);
    await exportProjectData({
      db: f.store.db,
      projectId: f.alpha,
      outDir: f.outDir,
      homeDir,
    });
    assert.deepEqual(readdirSync(f.outDir).sort(), files);
    for (const file of files) {
      const text = readFileSync(join(f.outDir, file), "utf8");
      for (const secret of privateValues)
        assert.ok(!text.includes(secret), `${file} removes fake private input`);
      assert.ok(
        !text.includes("OTHER_PROJECT_SENTINEL"),
        `${file} isolates project`,
      );
      // The sibling directory is intentionally preserved; only the actual home prefix is private.
      assert.ok(!text.includes("C:/Users/ExportFixture/source"));
      assert.ok(!text.includes("c:/users/exportfixture/repo"));
      assert.ok(
        !text.includes(JSON.stringify(`${homeDir}\\source`).slice(1, -1)),
      );
    }
    const runs = jsonl(f.outDir, "runs.jsonl");
    assert.deepEqual(
      runs.map((r) => r.id),
      ["run-a", "run-b"],
    );
    assert.deepEqual(Object.keys(runs[1]).sort(), ["data", "id", "projectId"]);
    assert.equal(runs[1].projectId, f.alpha);
    const data = runs[1].data as Row;
    assert.equal(data.historicalField, "kept");
    assert.equal(data.count, 3);
    assert.equal(data.enabled, false);
    assert.equal(data.absent, null);
    assert.match(data.nativePath as string, /^~[\\/]/);
    assert.match(data.slashPath as string, /^~\//);
    assert.equal(data.sibling, payload.sibling);
    assert.deepEqual((data.messages as unknown[])[1], [null, true, 12]);
    for (const file of ["tasks.jsonl", "decisions.jsonl"]) {
      const rows = jsonl(f.outDir, file);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].runId, "run-b");
      assert.deepEqual(Object.keys(rows[0]).sort(), ["data", "id", "runId"]);
    }
    const chat = jsonl(f.outDir, "chat.jsonl");
    assert.deepEqual(
      chat.map((r) => r.source),
      ["your", "team"],
    );
    assert.deepEqual(
      chat.map((r) => r.runId),
      [null, "run-b"],
    );
    for (const row of chat) {
      assert.equal(row.projectId, f.alpha);
      assert.equal(typeof row.sequence, "number");
      assert.deepEqual(Object.keys(row).sort(), [
        "data",
        "projectId",
        "runId",
        "sequence",
        "source",
      ]);
    }
    const members = csv(readFileSync(join(f.outDir, "members.csv"), "utf8"));
    assert.deepEqual(members[0], [
      "projectId",
      "name",
      "role",
      "agent",
      "backup",
      "fullAccess",
      "model",
    ]);
    assert.ok(
      members.some(
        (r) =>
          JSON.stringify(r) ===
          JSON.stringify([
            f.alpha,
            memberName,
            "researcher",
            "codex",
            "",
            "true",
            "org/model:latest",
          ]),
      ),
    );
    assert.equal(members.length, 3);
    assert.ok(members.some((r) => r[5] === "false" && r[6] === ""));
    assertDictionary(f.outDir);
    assert.deepEqual(
      f.store.db.prepare("SELECT * FROM team_runs ORDER BY id").all(),
      before,
    );
    assert.equal(f.store.db.prepare("SELECT 1 AS open").get()?.open, 1);
  } finally {
    f.close();
  }
});

test("sanitized key collisions preserve recursive and embedded subtrees with reserved suffixes", async () => {
  const f = fixture();
  const privateKeys = [email, "second@example.invalid", apiKey];
  const collision = {
    [privateKeys[0]]: { first: [1, { retained: true }] },
    [privateKeys[1]]: { second: { leaf: "kept" } },
    "[redacted]__2": { natural: 2 },
    [privateKeys[2]]: { third: [null, false] },
    "[redacted]": { fourth: "also kept" },
    "[redacted]__3": { natural: 3 },
    "[redacted]__4__2": { natural: "nested suffix" },
  };
  const expected = {
    "[redacted]": { first: [1, { retained: true }] },
    "[redacted]__4": { second: { leaf: "kept" } },
    "[redacted]__2": { natural: 2 },
    "[redacted]__5": { third: [null, false] },
    "[redacted]__6": { fourth: "also kept" },
    "[redacted]__3": { natural: 3 },
    "[redacted]__4__2": { natural: "nested suffix" },
  };
  const payload = {
    ordinary: "unchanged",
    collision,
    recursive: [{ collision }, [collision]],
    embedded: JSON.stringify({
      collision,
      nested: [JSON.stringify(collision)],
    }),
    // These two names both become [redacted]__2, whose own suffix is reserved.
    suffixCollision: {
      [`${privateKeys[0]}__2`]: { first: 1 },
      [`${privateKeys[1]}__2`]: { second: 2 },
      "[redacted]__2__2": { natural: 3 },
    },
  };
  try {
    insertRun(f, "collision-run", f.alpha, payload);
    insertChildren(f, "collision-run", "collision", payload);
    f.store.db
      .prepare("INSERT INTO team_project_chat(team_id,data) VALUES(?,?)")
      .run(f.alpha, JSON.stringify(payload));
    await exportProjectData({
      db: f.store.db,
      projectId: f.alpha,
      outDir: f.outDir,
    });
    for (const file of files) {
      const content = readFileSync(join(f.outDir, file), "utf8");
      for (const key of privateKeys)
        assert.ok(!content.includes(key), `${file} excludes private keys`);
      if (!file.endsWith("jsonl")) continue;
      for (const row of jsonl(f.outDir, file)) {
        const data = row.data as Row;
        assert.equal(data.ordinary, "unchanged");
        assert.deepEqual(data.collision, expected);
        assert.deepEqual(data.recursive, [{ collision: expected }, [expected]]);
        assert.deepEqual(JSON.parse(data.embedded as string), {
          collision: expected,
          nested: [JSON.stringify(expected)],
        });
        assert.deepEqual(data.suffixCollision, {
          "[redacted]__2": { first: 1 },
          "[redacted]__2__3": { second: 2 },
          "[redacted]__2__2": { natural: 3 },
        });
      }
    }
    assertDictionary(f.outDir);
    const readme = readFileSync(join(f.outDir, "README.md"), "utf8");
    assert.match(readme, /Later collisions append __2, __3/);
    assert.match(readme, /skipping all naturally occurring sanitized names/);
    const repeat = join(f.root, "repeat");
    await exportProjectData({
      db: f.store.db,
      projectId: f.alpha,
      outDir: repeat,
    });
    for (const file of files)
      assert.equal(
        readFileSync(join(repeat, file), "utf8"),
        readFileSync(join(f.outDir, file), "utf8"),
      );
  } finally {
    f.close();
  }
});

test("empty project exports six files and a complete static dictionary; missing projects write nothing", async () => {
  const f = fixture();
  try {
    await assert.rejects(
      exportProjectData({
        db: f.store.db,
        projectId: "missing",
        outDir: f.outDir,
      }),
    );
    assert.equal(existsSync(f.outDir), false);
    await exportProjectData({
      db: f.store.db,
      projectId: f.alpha,
      outDir: f.outDir,
    });
    assert.deepEqual(readdirSync(f.outDir).sort(), files);
    for (const file of files.filter((name) => name.endsWith("jsonl")))
      assert.equal(readFileSync(join(f.outDir, file), "utf8"), "");
    assert.equal(
      csv(readFileSync(join(f.outDir, "members.csv"), "utf8")).length,
      1,
    );
    assertDictionary(f.outDir);
    const readme = readFileSync(join(f.outDir, "README.md"), "utf8");
    for (const field of [
      "id",
      "projectId",
      "runId",
      "data",
      "source",
      "sequence",
    ])
      assert.ok(readme.includes(field));
  } finally {
    f.close();
  }
});

test("all stored history is exported beyond normal run and chat caps in stable order", async () => {
  const f = fixture();
  try {
    const count = TEAM_STORE_LIMITS.runsPerTeam + 1;
    f.store.transaction(() => {
      for (let i = count - 1; i >= 0; i--)
        insertRun(f, `run-${String(i).padStart(4, "0")}`);
      for (let i = 0; i <= TEAM_STORE_LIMITS.projectChatPerTeam; i++)
        f.store.db
          .prepare("INSERT INTO team_project_chat(team_id,data) VALUES(?,?)")
          .run(f.alpha, JSON.stringify({ ordinal: i }));
      for (let i = 0; i <= TEAM_STORE_LIMITS.chatPerRun; i++)
        f.store.db
          .prepare("INSERT INTO team_chat(run_id,data) VALUES(?,?)")
          .run("run-0000", JSON.stringify({ ordinal: i }));
    });
    await exportProjectData({
      db: f.store.db,
      projectId: f.alpha,
      outDir: f.outDir,
    });
    const runs = jsonl(f.outDir, "runs.jsonl");
    assert.equal(runs.length, count);
    assert.deepEqual(
      runs.map((r) => r.id),
      [...runs.map((r) => r.id as string)].sort(),
    );
    const chat = jsonl(f.outDir, "chat.jsonl");
    for (const [source, size] of [
      ["your", TEAM_STORE_LIMITS.projectChatPerTeam + 1],
      ["team", TEAM_STORE_LIMITS.chatPerRun + 1],
    ] as const) {
      const rows = chat.filter((r) => r.source === source);
      assert.equal(rows.length, size);
      assert.deepEqual(
        rows.map((r) => (r.data as Row).ordinal),
        Array.from({ length: size }, (_, i) => i),
      );
    }
  } finally {
    f.close();
  }
});

test("every existing export filename refuses overwrite before producing any files", async () => {
  const f = fixture();
  try {
    for (const file of files) {
      const dir = join(f.root, file.replace(".", "-"));
      mkdirSync(dir);
      writeFileSync(join(dir, file), "KEEP_EXISTING_CONTENT");
      await assert.rejects(
        exportProjectData({ db: f.store.db, projectId: f.alpha, outDir: dir }),
      );
      assert.deepEqual(readdirSync(dir), [file]);
      assert.equal(
        readFileSync(join(dir, file), "utf8"),
        "KEEP_EXISTING_CONTENT",
      );
    }
  } finally {
    f.close();
  }
});

test("CLI selects --data, active or named project, --out, help and reports selection/argument errors offline", async () => {
  const f = fixture();
  const output: string[] = [];
  const log = console.log,
    fetch = globalThis.fetch;
  console.log = (...args: unknown[]) => {
    output.push(args.map(String).join(" "));
  };
  globalThis.fetch = async () => {
    throw new Error("Unexpected network access during export");
  };
  try {
    insertRun(f, "alpha-run", f.alpha, {
      marker: "ALPHA_ONLY",
      path: join(homedir(), "fixture-source"),
    });
    insertRun(f, "beta-run", f.beta, { marker: "BETA_ONLY" });
    const base = ["--data", f.database, "data", "export"];
    await main([...base, "--out", f.outDir, "--project", "alpha"]);
    assert.deepEqual(
      jsonl(f.outDir, "runs.jsonl").map((r) => r.id),
      ["alpha-run"],
    );
    assert.match(
      (jsonl(f.outDir, "runs.jsonl")[0].data as Row).path as string,
      /^~[\\/]/,
    );
    const active = join(f.root, "active");
    await main([...base, "--out", active]);
    assert.deepEqual(
      jsonl(active, "runs.jsonl").map((r) => r.id),
      ["beta-run"],
    );
    await main(["--help"]);
    assert.match(output.join("\n"), /cobble data export.*--out.*--project/);
    for (const args of [
      ["--project", "unknown"],
      ["--out"],
      ["--project"],
      ["extra-argument"],
    ]) {
      const bad = join(f.root, "bad");
      await assert.rejects(main([...base, "--out", bad, ...args]));
      assert.equal(existsSync(join(bad, "runs.jsonl")), false);
    }
    await assert.rejects(main([...base, "--out", f.outDir]));
    f.store.createTeam("ALPHA", "Duplicate selection", f.root);
    await assert.rejects(
      main([...base, "--project", "alpha", "--out", join(f.root, "ambiguous")]),
    );
    await assert.rejects(
      main([
        "--data",
        join(f.root, "empty.sqlite"),
        "data",
        "export",
        "--out",
        join(f.root, "no-project"),
      ]),
    );
    assert.ok(!output.join("\n").includes(email));
    assert.ok(!output.join("\n").includes(apiKey));
  } finally {
    console.log = log;
    globalThis.fetch = fetch;
    f.close();
  }
});

test("wrapper identifiers and nested serialized JSON strings are sanitized before dictionary generation", async () => {
  const f = fixture();
  try {
    const id = `run-${email}`;
    insertRun(f, id, f.alpha, {
      serialized: JSON.stringify({
        apiKey: "opaque-embedded-value",
        contact: email,
      }),
      layers: [{ credentials: { refresh_token: "opaque-refresh-value" } }],
    });
    insertChildren(f, id, "wrapper", { message: apiKey });
    await exportProjectData({
      db: f.store.db,
      projectId: f.alpha,
      outDir: f.outDir,
    });
    for (const file of files) {
      const text = readFileSync(join(f.outDir, file), "utf8");
      for (const value of [
        email,
        apiKey,
        "opaque-embedded-value",
        "opaque-refresh-value",
      ])
        assert.ok(
          !text.includes(value),
          `${file} sanitizes wrappers and embedded objects`,
        );
    }
    const exportedId = jsonl(f.outDir, "runs.jsonl")[0].id;
    assert.equal(jsonl(f.outDir, "tasks.jsonl")[0].runId, exportedId);
    assert.equal(jsonl(f.outDir, "decisions.jsonl")[0].runId, exportedId);
    assert.equal(jsonl(f.outDir, "chat.jsonl")[0].runId, exportedId);
    assertDictionary(f.outDir);
  } finally {
    f.close();
  }
});

test("tasks, decisions and Team chat follow stored ordering across runs, after Your chat", async () => {
  const f = fixture();
  try {
    insertRun(f, "z-run");
    insertRun(f, "a-run");
    const task = f.store.db.prepare("INSERT INTO team_tasks VALUES(?,?,?,?,?)");
    for (const [id, run, seq] of [
      ["z-task", "a-run", 1],
      ["a-task", "a-run", 1],
      ["first", "z-run", 0],
      ["late", "a-run", 2],
    ] as const)
      task.run(id, run, "done", seq, "{}");
    const decision = f.store.db.prepare(
      "INSERT INTO team_decisions VALUES(?,?,?,?)",
    );
    decision.run("z-decision", "a-run", "2026-02-01", "{}");
    decision.run("a-decision", "z-run", "2026-02-01", "{}");
    decision.run("older", "z-run", "2026-01-01", "{}");
    const chat = f.store.db.prepare(
      "INSERT INTO team_chat(run_id,data) VALUES(?,?)",
    );
    chat.run("z-run", '{"label":"z-first"}');
    chat.run("a-run", '{"label":"a-first"}');
    chat.run("a-run", '{"label":"a-second"}');
    f.store.db
      .prepare("INSERT INTO team_project_chat(team_id,data) VALUES(?,?)")
      .run(f.alpha, '{"label":"your-last-inserted"}');
    await exportProjectData({
      db: f.store.db,
      projectId: f.alpha,
      outDir: f.outDir,
    });
    assert.deepEqual(
      jsonl(f.outDir, "tasks.jsonl").map((r) => r.id),
      ["a-task", "z-task", "late", "first"],
    );
    assert.deepEqual(
      jsonl(f.outDir, "decisions.jsonl").map((r) => r.id),
      ["older", "a-decision", "z-decision"],
    );
    const rows = jsonl(f.outDir, "chat.jsonl");
    assert.deepEqual(
      rows.map((r) => (r.data as Row).label),
      ["your-last-inserted", "a-first", "a-second", "z-first"],
    );
    assert.deepEqual(
      rows.map((r) => r.sequence),
      [1, 2, 3, 1],
    );
  } finally {
    f.close();
  }
});

test("dictionary explains realistic schema fields with relationships and units, without examples", async () => {
  const f = fixture();
  try {
    insertRun(f, "run-schema", f.alpha, {
      id: "run-schema",
      teamId: f.alpha,
      goal: "UNIQUE_GOAL_VALUE",
      state: "running",
      budget: { maxTasks: 30, wallClockMs: 60000, maxCostUsd: 2 },
      plannerUsage: {
        inputTokens: 100,
        costUsd: 0.02,
        costParts: [{ loginType: "api", valueUsd: 0.02 }],
      },
      gate: {
        kind: "questions",
        message: "Intake",
        questions: [{ question: "Which scope?", options: ["Local"] }],
      },
      legacyOnly: { nested: [false] },
    });
    f.store.db.prepare("INSERT INTO team_tasks VALUES(?,?,?,?,?)").run(
      "task-schema",
      "run-schema",
      "done",
      1,
      JSON.stringify({
        id: "task-schema",
        runId: "run-schema",
        dependsOn: ["task-before"],
        report: {
          status: "done",
          summary: "UNIQUE_REPORT_VALUE",
          needsHuman: { service: "Local", hint: "Inspect" },
        },
        check: { command: "npm test", passed: true },
        usage: { outputTokens: 200 },
      }),
    );
    f.store.db.prepare("INSERT INTO team_decisions VALUES(?,?,?,?)").run(
      "decision-schema",
      "run-schema",
      "2026-01-01",
      JSON.stringify({
        question: "Which approach?",
        choice: "Local",
        why: "UNIQUE_REASON_VALUE",
      }),
    );
    f.store.db.prepare("INSERT INTO team_chat(run_id,data) VALUES(?,?)").run(
      "run-schema",
      JSON.stringify({
        author: "agent",
        taskId: "task-schema",
        text: "UNIQUE_CHAT_VALUE",
        proposal: {
          goal: "Next",
          items: ["One"],
          itemRunIds: { One: "run-schema" },
          status: "started",
          runId: "run-schema",
        },
        control: { command: { kind: "status", details: true }, status: "done" },
      }),
    );
    await exportProjectData({
      db: f.store.db,
      projectId: f.alpha,
      outDir: f.outDir,
    });
    assertDictionary(f.outDir);
    const readme = readFileSync(join(f.outDir, "README.md"), "utf8");
    for (const [file, path, meaning] of [
      ["runs.jsonl", "data.budget.wallClockMs", /milliseconds/i],
      ["runs.jsonl", "data.budget.maxCostUsd", /US dollars/i],
      ["runs.jsonl", "data.plannerUsage.inputTokens", /token count/i],
      ["runs.jsonl", "data.plannerUsage.costParts[].valueUsd", /US dollars/i],
      ["runs.jsonl", "data.gate.questions[].question", /intake question/i],
      ["tasks.jsonl", "data.dependsOn[]", /prerequisite tasks/i],
      ["tasks.jsonl", "data.report.needsHuman.hint", /action or command/i],
      ["tasks.jsonl", "data.check.passed", /verification succeeded/i],
      ["decisions.jsonl", "data.why", /rationale/i],
      ["chat.jsonl", "data.taskId", /tasks.jsonl id/i],
      ["chat.jsonl", "data.proposal.runId", /runs.jsonl id/i],
    ] as const) {
      const line = readme
        .split("\n")
        .find((line) =>
          line.startsWith(`- ${JSON.stringify(`${file}: ${path}`)} `),
        );
      assert.ok(line, `${file}: ${path} has its own entry`);
      assert.match(line, meaning);
      assert.match(line, /Observed type: .*source:/);
      assert.doesNotMatch(line, /unrecognized historical/i);
    }
    const unknown = readme
      .split("\n")
      .find((line) =>
        line.startsWith('- "runs.jsonl: data.legacyOnly.nested[]" '),
      );
    assert.match(
      unknown!,
      /Unrecognized historical.*Observed type: boolean; source: runs.jsonl/,
    );
    for (const value of [
      "UNIQUE_GOAL_VALUE",
      "UNIQUE_REPORT_VALUE",
      "UNIQUE_REASON_VALUE",
      "UNIQUE_CHAT_VALUE",
    ])
      assert.ok(
        !readme.includes(value),
        "dictionary contains no example values",
      );
  } finally {
    f.close();
  }
});
