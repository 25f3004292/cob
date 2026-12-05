import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import {
  DATA_DICTIONARY_DESCRIPTIONS,
  getDataDictionary,
  formatDataDictionary,
  type DataDictionary,
} from "../src/core/data-dictionary";

// Deliberately independent of the implementation's catalog and object list.
const OBJECTS = [
  "v_runs",
  "v_tasks",
  "v_members",
  "v_decisions",
  "v_team_chat",
  "v_your_chat",
  "v_events",
  "team_search",
];

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cobble-dictionary-"));
  const file = join(dir, "isolated.sqlite");
  const store = new Store(file);
  new TeamStore(store);
  return {
    dir,
    file,
    db: store.db,
    close() {
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function cli(file: string, ...args: string[]) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "src/cli.ts", "--data", file, ...args],
    {
      cwd: resolve(import.meta.dirname, ".."),
      encoding: "utf8",
      timeout: 30_000,
    },
  );
}

function plainDescription(value: string, label: string) {
  assert.equal(typeof value, "string", label);
  assert.ok(value.trim().length > 0, `${label} must be nonempty`);
  assert.doesNotMatch(value, /[\r\n]/, `${label} must be one line`);
}

function assertText(text: string, dictionary: DataDictionary) {
  for (const entry of dictionary.views) {
    for (const value of [
      entry.name,
      entry.description,
      ...entry.columns.flatMap((column) => [
        column.name,
        column.type,
        column.description,
      ]),
      ...entry.examples,
    ]) {
      assert.ok(text.includes(value), `output must include ${value}`);
    }
  }
}

test("dictionary covers every live public column, in database order, with executable examples", () => {
  const f = fixture();
  try {
    // Both introspection and example execution must work on a read-only connection.
    const db = new DatabaseSync(f.file, { readOnly: true });
    try {
      const dictionary = getDataDictionary(db);
      assert.deepEqual(Object.keys(dictionary), ["views"]);
      assert.deepEqual(
        dictionary.views.map((entry) => entry.name),
        OBJECTS,
      );
      for (const entry of dictionary.views) {
        assert.deepEqual(Object.keys(entry).sort(), [
          "columns",
          "description",
          "examples",
          "name",
        ]);
        const metadata = db
          .prepare(`PRAGMA table_info("${entry.name}")`)
          .all() as {
          name: string;
          type: string;
        }[];
        assert.ok(metadata.length > 0, `${entry.name} exists independently`);
        assert.deepEqual(
          entry.columns.map(({ name, type }) => ({ name, type })),
          metadata.map(({ name, type }) => ({ name, type: type || "UNKNOWN" })),
          `${entry.name}: no public column omitted or type inferred`,
        );
        const documented = DATA_DICTIONARY_DESCRIPTIONS[entry.name];
        assert.ok(documented, `${entry.name} has an exported description`);
        plainDescription(entry.description, entry.name);
        assert.equal(entry.description, documented.description);
        for (const column of entry.columns) {
          assert.deepEqual(Object.keys(column).sort(), [
            "description",
            "name",
            "type",
          ]);
          plainDescription(column.description, `${entry.name}.${column.name}`);
          assert.equal(column.description, documented.columns[column.name]);
        }
        assert.equal(entry.examples.length, 2, entry.name);
        assert.deepEqual(entry.examples, [...documented.examples]);
        assert.notEqual(entry.examples[0], entry.examples[1]);
        for (const sql of entry.examples) {
          assert.match(sql, /^\s*SELECT\b/i, entry.name);
          assert.ok(
            sql.includes(entry.name),
            `example must query ${entry.name}`,
          );
          assert.doesNotThrow(
            () => db.prepare(sql).all(),
            `${entry.name}: ${sql}`,
          );
        }
        if (entry.name === "team_search") {
          assert.ok(
            entry.examples.some((sql) => /\bMATCH\b/i.test(sql)),
            "FTS example",
          );
          const allColumns = db
            .prepare('PRAGMA table_xinfo("team_search")')
            .all() as {
            name: string;
            hidden: number;
          }[];
          assert.deepEqual(
            entry.columns.map((column) => column.name),
            allColumns
              .filter((column) => column.hidden === 0)
              .map((column) => column.name),
          );
        }
      }
      assertText(formatDataDictionary(dictionary), dictionary);
    } finally {
      db.close();
    }
  } finally {
    f.close();
  }
});

test("a real view gaining an undocumented column fails with its object and column", () => {
  const f = fixture();
  try {
    const original = f.db
      .prepare("SELECT sql FROM sqlite_schema WHERE name = 'v_runs'")
      .get() as { sql: string };
    const select = original.sql.slice(original.sql.search(/\bAS\b/i) + 2);
    f.db.exec(`DROP VIEW v_runs;
      CREATE VIEW v_runs AS SELECT existing.*, 42 AS undocumented_dictionary_probe
      FROM (${select}) AS existing`);
    assert.ok(
      f.db
        .prepare('PRAGMA table_info("v_runs")')
        .all()
        .some((column) => column.name === "undocumented_dictionary_probe"),
    );
    assert.throws(
      () => getDataDictionary(f.db),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /v_runs/);
        assert.match(error.message, /undocumented_dictionary_probe/);
        return true;
      },
    );
  } finally {
    f.close();
  }
});

for (const name of OBJECTS) {
  test(`missing ${name} produces an actionable failure`, () => {
    const f = fixture();
    try {
      f.db.exec(`DROP ${name === "team_search" ? "TABLE" : "VIEW"} "${name}"`);
      assert.throws(() => getDataDictionary(f.db), new RegExp(name));
    } finally {
      f.close();
    }
  });
}

test("schema CLI JSON is exactly the core dictionary and default text is useful without writes", () => {
  const f = fixture();
  try {
    const expected = getDataDictionary(f.db);
    // A reserved write lock permits readers but prevents services/migrations writing.
    f.db.exec("PRAGMA wal_checkpoint(TRUNCATE); BEGIN IMMEDIATE");
    const before = readFileSync(f.file);
    try {
      const json = cli(f.file, "data", "schema", "--json");
      assert.ifError(json.error);
      assert.equal(json.status, 0, json.stderr);
      assert.deepEqual(JSON.parse(json.stdout), expected);
      assert.equal(json.stdout.trimEnd(), JSON.stringify(expected, null, 2));
      const human = cli(f.file, "data", "schema");
      assert.ifError(human.error);
      assert.equal(human.status, 0, human.stderr);
      assertText(human.stdout, expected);
      assert.deepEqual(readFileSync(f.file), before);
    } finally {
      f.db.exec("ROLLBACK");
    }
    const help = cli(f.file, "--help");
    assert.equal(help.status, 0, help.stderr);
    assert.match(
      help.stdout,
      /cobble data schema.*\[--json\].*\[--data PATH\]/,
    );
  } finally {
    f.close();
  }
});

test("schema CLI rejects extra positionals with schema usage", () => {
  const f = fixture();
  try {
    for (const suffix of [["extra"], ["extra", "--json"]]) {
      const child = cli(f.file, "data", "schema", ...suffix);
      assert.ifError(child.error);
      assert.notEqual(child.status, 0);
      assert.match(child.stderr, /Usage: cobble data schema/);
      assert.equal(child.stdout, "");
    }
  } finally {
    f.close();
  }
});

test("schema CLI fails for missing objects without repairing the database", () => {
  const f = fixture();
  try {
    f.db.exec("DROP VIEW v_events");
    const child = cli(f.file, "data", "schema", "--json");
    assert.ifError(child.error);
    assert.notEqual(child.status, 0);
    assert.match(child.stderr, /v_events/);
    assert.equal(child.stdout, "");
    assert.equal(
      f.db
        .prepare("SELECT name FROM sqlite_schema WHERE name = 'v_events'")
        .get(),
      undefined,
    );
    const missing = join(f.dir, "must-not-be-created.sqlite");
    const absent = cli(missing, "data", "schema", "--json");
    assert.ifError(absent.error);
    assert.notEqual(absent.status, 0);
    assert.equal(existsSync(missing), false);
  } finally {
    f.close();
  }
});
