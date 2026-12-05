import assert from "node:assert/strict";
import test from "node:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { main } from "../src/cli";
import { CobbleService } from "../src/core/service";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import {
  DATA_HEALTH_BACKUP_KEY,
  DATA_HEALTH_LAST_CHECK_KEY,
  checkDataHealth,
  formatDataHealthSummary,
} from "../src/core/data-health";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cobble-health-integration-"));
  const database = join(root, "fixture.sqlite");
  const store = new Store(database);
  store.saveProfile("Health fixture", "health@example.invalid");
  const teamStore = new TeamStore(store);
  const teamId = store.createTeam("Health fixture", "Plan", root).id;
  store.set("activeTeamId", teamId);
  return { root, database, store, teamStore, teamId };
}

async function captureCli(args: string[]) {
  const lines: string[] = [];
  const errors: string[] = [];
  const previous = process.exitCode;
  const log = console.log;
  const error = console.error;
  process.exitCode = undefined;
  console.log = (text: unknown) => {
    lines.push(String(text));
  };
  console.error = (text: unknown) => {
    errors.push(String(text));
  };
  try {
    await main(args, undefined, {
      createService: () => {
        throw new Error("Health CLI must not construct a service");
      },
    });
    return { lines, errors, exitCode: process.exitCode };
  } finally {
    console.log = log;
    console.error = error;
    process.exitCode = previous;
  }
}

test("data check opens healthy and unhealthy existing databases read-only and closes them", async () => {
  for (const unhealthy of [false, true]) {
    const f = fixture();
    try {
      if (unhealthy)
        f.store.db
          .prepare("UPDATE teams SET data=? WHERE id=?")
          .run("{private-broken-record", f.teamId);
      const expected = formatDataHealthSummary(checkDataHealth(f.store.db));
      f.store.db.close();
      const before = readFileSync(f.database);
      const result = await captureCli(["data", "check", "--data", f.database]);
      assert.equal(result.lines[0], expected);
      assert.match(result.lines[1] ?? "", /^Database size: [\d.]+ MB/, "the size is reported too");
      assert.equal(result.lines.length, 2);
      assert.deepEqual(result.errors, []);
      assert.equal(result.exitCode ?? 0, unhealthy ? 1 : 0);
      assert.deepEqual(readFileSync(f.database), before);
      const db = new DatabaseSync(f.database, { readOnly: true });
      try {
        assert.equal(
          db
            .prepare("SELECT value FROM settings WHERE key=?")
            .get(DATA_HEALTH_LAST_CHECK_KEY),
          undefined,
        );
      } finally {
        db.close();
      }
      // On Windows a leaked owned SQLite handle prevents this cleanup.
      rmSync(f.root, { recursive: true, force: true });
    } finally {
      if (f.store.db.isOpen) f.store.db.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test("data check reports missing database without creating files or directories", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-health-missing-"));
  try {
    for (const database of [
      join(root, "missing.sqlite"),
      join(root, "absent", "missing.sqlite"),
    ]) {
      const result = await captureCli(["data", "check", "--data", database]);
      assert.equal(result.exitCode, 1);
      assert.deepEqual(result.lines, []);
      assert.deepEqual(result.errors, ["Unable to check database health."]);
      assert.equal(existsSync(database), false);
    }
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("data export still dispatches and produces its existing files", async () => {
  const f = fixture();
  try {
    f.store.db.close();
    const out = join(f.root, "export");
    const log = console.log;
    console.log = () => {};
    try {
      await main(["data", "export", "--data", f.database, "--out", out]);
    } finally {
      console.log = log;
    }
    assert.deepEqual(readdirSync(out).sort(), [
      "README.md",
      "chat.jsonl",
      "decisions.jsonl",
      "members.csv",
      "runs.jsonl",
      "tasks.jsonl",
    ]);
  } finally {
    if (f.store.db.isOpen) f.store.db.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

// Exercise the real lifecycle method with only its unrelated I/O replaced.
function startup(f: ReturnType<typeof fixture>) {
  const diagnostics: string[] = [];
  let recovered = false;
  const service = {
    store: f.store,
    teamStore: f.teamStore,
    agentTeam: {
      recover() {
        assert.equal(
          typeof f.store.setting(DATA_HEALTH_LAST_CHECK_KEY, null),
          "number",
        );
        recovered = true;
      },
      armRetries() {},
      drainOrphans() {},
    },
    bridge: { async start() {} },
    network: { async resume() {} },
    async monitor() {},
    async observe() {},
    async drainAgentEvents() {},
    emit(_event: string, text: string) {
      diagnostics.push(text);
    },
  } as unknown as CobbleService;
  return { service, diagnostics, recovered: () => recovered };
}

test("startup healthy and daily-skipped checks stay silent before recovery", async () => {
  const f = fixture();
  try {
    const h = startup(f);
    await CobbleService.prototype.start.call(h.service);
    assert.equal(h.recovered(), true);
    const checkedAt = f.store.setting(DATA_HEALTH_LAST_CHECK_KEY, null);
    f.store.db
      .prepare("UPDATE teams SET data=? WHERE id=?")
      .run("{broken", f.teamId);
    await CobbleService.prototype.start.call(h.service);
    assert.equal(f.store.setting(DATA_HEALTH_LAST_CHECK_KEY, null), checkedAt);
    assert.deepEqual(f.teamStore.projectChatMessages(f.teamId), []);
    assert.deepEqual(h.diagnostics, []);
  } finally {
    f.store.db.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("startup posts unhealthy report to active Your chat without parsing project JSON", async () => {
  const f = fixture();
  try {
    f.store.db
      .prepare("UPDATE teams SET data=? WHERE id=?")
      .run("{broken", f.teamId);
    const expected = formatDataHealthSummary(checkDataHealth(f.store.db));
    const h = startup(f);
    await CobbleService.prototype.start.call(h.service);
    const messages = f.teamStore.projectChatMessages(f.teamId);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].author, "cobble");
    assert.equal(messages[0].kind, "message");
    assert.equal(messages[0].text, expected);
    assert.deepEqual(h.diagnostics, []);
    await CobbleService.prototype.start.call(h.service);
    assert.equal(f.teamStore.projectChatMessages(f.teamId).length, 1);
  } finally {
    f.store.db.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("unhealthy startup guards missing projects, chat failures and diagnostic listener failures", async () => {
  for (const failure of ["missing", "chat", "listener"]) {
    const f = fixture();
    try {
      f.store.db
        .prepare("UPDATE teams SET data=? WHERE id=?")
        .run("{broken", f.teamId);
      const h = startup(f);
      if (failure === "missing") f.store.set("activeTeamId", "does-not-exist");
      else
        h.service.teamStore.projectChat = () => {
          throw new Error("Cannot write chat");
        };
      if (failure === "listener")
        h.service.emit = () => {
          throw new Error("Listener failed");
        };
      await CobbleService.prototype.start.call(h.service);
      assert.equal(h.recovered(), true);
      if (failure !== "listener") assert.equal(h.diagnostics.length, 1);
      assert.deepEqual(f.teamStore.projectChatMessages(f.teamId), []);
    } finally {
      f.store.db.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test("successful encrypted backup records destination only after success and failures retain history", async () => {
  const f = fixture();
  try {
    const previous = join(f.root, "previous.backup");
    const destination = join(f.root, "new.backup");
    f.store.set(DATA_HEALTH_BACKUP_KEY, previous);
    const service = {
      store: f.store,
      closed: false,
      backupTasks: new Set<Promise<unknown>>(),
      secrets: {
        protect: (value: string) => `test-device:${value}`,
        unprotect: (value: string) => value.slice(12),
      },
    } as unknown as CobbleService;
    const pending = CobbleService.prototype.createBackup.call(
      service,
      destination,
    );
    assert.equal(f.store.setting(DATA_HEALTH_BACKUP_KEY, null), previous);
    const result = await pending;
    assert.equal(result.path, destination);
    assert.equal(f.store.setting(DATA_HEALTH_BACKUP_KEY, null), destination);
    assert.equal(
      JSON.parse(readFileSync(destination, "utf8")).format,
      "cobble-local-backup-v1",
    );
    await assert.rejects(
      CobbleService.prototype.createBackup.call(service, destination),
    );
    assert.equal(f.store.setting(DATA_HEALTH_BACKUP_KEY, null), destination);
    await assert.rejects(
      CobbleService.prototype.createBackup.call(
        service,
        join(f.root, "absent", "failed.backup"),
      ),
    );
    assert.equal(f.store.setting(DATA_HEALTH_BACKUP_KEY, null), destination);
    assert.equal(checkDataHealth(f.store.db).backupPath, destination);
  } finally {
    f.store.db.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});
