import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { main } from "../src/cli";
import type { CobbleService } from "../src/core/service";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cobble-tidy-"));
  const path = join(root, "data.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE team_runs (id TEXT PRIMARY KEY, team_id TEXT, state TEXT, updated_at TEXT, data TEXT);
    CREATE TABLE team_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, data TEXT);`);
  const run = db.prepare(
    "INSERT INTO team_runs VALUES (?, 'team', 'done', ?, '{}')",
  );
  run.run("old", "2000-01-01T00:00:00.000Z");
  run.run("recent", new Date().toISOString());
  const event = db.prepare(
    "INSERT INTO team_events (run_id, data) VALUES (?, ?)",
  );
  const data = JSON.stringify({
    id: "event",
    runId: "old",
    kind: "message",
    message: "Finished",
    createdAt: "2000-01-01T00:00:00.000Z",
  });
  event.run("old", data);
  event.run("old", data);
  event.run("recent", data);
  event.run("recent", data);
  db.close();
  return { root, path };
}

test("CLI dry-run reports projected counts with a read-only database and leaves bytes unchanged", async (t) => {
  const f = fixture();
  const output: string[] = [];
  t.mock.method(console, "log", (line: string) => output.push(line));
  try {
    const before = readFileSync(f.path);
    // The command needs no profile, project, service, or agent lifecycle.
    await main(["data", "tidy", "--dry-run", "--data", f.path]);
    assert.deepEqual(readFileSync(f.path), before);
    assert.match(
      output.join("\n"),
      /dry-run \(projected\): 1 runs compacted, 3 events removed, 1 summary events created, 1 duplicates removed/,
    );
    await main(["data", "tidy", "--data", f.path]);
    assert.match(output.at(-1)!, /applied: 1 runs compacted, 3 events removed/);
    const check = new DatabaseSync(f.path, { readOnly: true });
    try {
      assert.equal(
        check.prepare("SELECT COUNT(*) AS n FROM team_events").get()!.n,
        2,
      );
    } finally {
      check.close();
    }
    const missing = join(f.root, "missing.sqlite");
    await assert.rejects(
      main(["data", "tidy", "--dry-run", "--data", missing]),
    );
    assert.equal(existsSync(missing), false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("CLI tidy applies retention and preserves service injection and closure", async (t) => {
  const f = fixture();
  const output: string[] = [];
  t.mock.method(console, "log", (line: string) => output.push(line));
  const db = new DatabaseSync(f.path);
  let closed = false;
  try {
    await main(["data", "tidy", "--data", f.path], undefined, {
      createService(path) {
        assert.equal(path, f.path);
        return {
          store: { db },
          async close() {
            closed = true;
          },
        } as unknown as CobbleService;
      },
    });
    assert.equal(closed, true);
    assert.match(
      output.join("\n"),
      /applied: 1 runs compacted, 3 events removed, 1 summary events created, 1 duplicates removed/,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM team_events").get()!.n,
      2,
    );
  } finally {
    db.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("CLI tidy closes injected service when retention fails and validates data commands", async () => {
  const db = new DatabaseSync(":memory:");
  db.close();
  let closed = false;
  await assert.rejects(
    main(["data", "tidy"], undefined, {
      createService: () =>
        ({
          store: { db },
          async close() {
            closed = true;
          },
        }) as unknown as CobbleService,
    }),
  );
  assert.equal(closed, true);
  await assert.rejects(main(["data", "tidy", "extra"]), /Usage: cobble data/);
});
