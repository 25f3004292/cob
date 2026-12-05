import assert from "node:assert/strict";
import test from "node:test";
import { TeamDaemon } from "../src/core/team/daemon";
import type { TeamStore } from "../src/core/team/team-store";
import type { TeamOrchestrator } from "../src/core/team/orchestrator";

function fixture(retention: () => void, log?: (line: string) => void) {
  let now = 0;
  let owned = false;
  let stopRequested = false;
  let work = 0;
  const daemon = new TeamDaemon({
    now: () => now,
    tickMs: 2_000_000_000,
    retention: () => {
      assert.ok(owned);
      retention();
    },
    log,
    teamStore: {
      acquireDaemonLock() {
        owned = true;
        return null;
      },
      heartbeatDaemonLock() {
        return owned ? { stopRequested } : null;
      },
      releaseDaemonLock() {
        owned = false;
      },
      runsInState() {
        return [];
      },
      recordRecovery() {},
    } as unknown as TeamStore,
    orchestrator: {
      ownerId: "owner",
      recover() {},
      armRetries() {},
      drainOrphans() {},
      keepLeases() {},
      adoptHandoffs() {},
      drainOwned() {
        work++;
      },
    } as unknown as TeamOrchestrator,
  });
  return {
    daemon,
    advance(ms: number) {
      now += ms;
      daemon.tick();
    },
    loseLock() {
      owned = false;
    },
    requestStop() {
      stopRequested = true;
    },
    work: () => work,
  };
}

test("daemon retention runs initially and at the exact daily boundary", async () => {
  let calls = 0;
  const f = fixture(() => {
    calls++;
  });
  try {
    f.daemon.tick();
    assert.equal(calls, 0);
    await f.daemon.start();
    assert.equal(calls, 1);
    f.advance(86_399_999);
    assert.equal(calls, 1);
    f.advance(1);
    assert.equal(calls, 2);
    f.advance(86_400_000);
    assert.equal(calls, 3);
  } finally {
    await f.daemon.stop();
  }
  f.advance(86_400_000);
  assert.equal(calls, 3);
});

test("retention errors and logging errors cannot stall daemon work or cause heartbeat retries", async () => {
  let calls = 0;
  const messages: string[] = [];
  const f = fixture(
    () => {
      calls++;
      throw new Error("retention unavailable");
    },
    (line) => {
      messages.push(line);
      throw new Error("logger unavailable");
    },
  );
  try {
    await f.daemon.start();
    assert.equal(f.work(), 1);
    assert.match(messages[0], /retention failed.*retention unavailable/);
    f.advance(5_000);
    assert.equal(calls, 1);
    assert.equal(f.work(), 2);
    f.advance(86_395_000);
    assert.equal(calls, 2);
    assert.equal(f.work(), 3);
  } finally {
    await f.daemon.stop();
  }
});

for (const mode of ["lost lock", "stop requested"] as const) {
  test(`retention does not run after ${mode}`, async () => {
    let calls = 0;
    const f = fixture(() => {
      calls++;
    });
    try {
      await f.daemon.start();
      if (mode === "lost lock") f.loseLock();
      else f.requestStop();
      f.advance(86_400_000);
      await f.daemon.done;
      assert.equal(calls, 1);
      assert.equal(f.work(), 1);
    } finally {
      await f.daemon.stop();
    }
  });
}

test("retention never runs when another daemon owns the startup lock", async () => {
  let calls = 0;
  const daemon = new TeamDaemon({
    retention: () => {
      calls++;
    },
    orchestrator: { ownerId: "contender" } as unknown as TeamOrchestrator,
    teamStore: {
      acquireDaemonLock() {
        throw new Error("Already running");
      },
    } as unknown as TeamStore,
  });
  await assert.rejects(daemon.start(), /Already running/);
  daemon.tick();
  assert.equal(calls, 0);
  await daemon.stop();
});
