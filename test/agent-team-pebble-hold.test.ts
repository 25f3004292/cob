import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { TeamOrchestrator } from "../src/core/team/orchestrator";
import type { AgentAdapter, AdapterRunInput } from "../src/core/team/adapters";
import {
  DEFAULT_BUDGET,
  DEFAULT_POLICY,
  type TeamRun,
  type TeamTask,
} from "../src/core/team/types";
import * as workMap from "../src/core/team/work-map";
import type { WorkItem } from "../src/core/team/work-map";

const { runningFileClashes } = workMap;

const HOLD_MS = 30 * 60_000;
const blocker = (patch: Partial<WorkItem> = {}): WorkItem => ({
  who: "Rahul",
  mine: false,
  runId: "other-run",
  taskId: "T2",
  title: "Update shared component",
  area: "frontend",
  state: "running",
  files: ["src/a.tsx"],
  ...patch,
});

function fixture(withWorkMap = true, onWorkRead?: () => void) {
  const root = mkdtempSync(join(tmpdir(), "cobble-pebble-hold-"));
  const backing = new Store(":memory:");
  backing.saveProfile("Owner", "");
  const team = backing.createTeam("Team", "Build locally", root);
  const store = new TeamStore(backing);
  store.setRole(team.id, "planner", "claude");
  let now = Date.parse("2026-01-01T00:00:00Z");
  let items = [blocker()];
  const calls: AdapterRunInput[] = [];
  const plannerPrompts: string[] = [];
  // Keep workers active until close. Read-only researcher tasks exercise the
  // real scheduler and adapter path without preparing Git worktrees or CLIs.
  const worker: AgentAdapter = {
    id: "codex",
    detect: async () => ({ agent: "codex", installed: true }),
    run: async (input) => {
      calls.push(input);
      await new Promise<void>((resolve) => {
        if (input.signal?.aborted) resolve();
        else
          input.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          });
      });
      return { exitCode: 0, durationMs: 1, finalText: "Stopped locally" };
    },
  };
  const planner: AgentAdapter = {
    id: "claude",
    detect: async () => ({ agent: "claude", installed: true }),
    run: async (input) => {
      plannerPrompts.push(input.prompt);
      return {
        exitCode: 0,
        durationMs: 1,
        finalText:
          '```cobble-actions\n{"actions":[{"type":"wait","reason":"Waiting for held work"}]}\n```',
      };
    },
  };
  const handles: {
    fn: () => void;
    at: number;
    cleared: boolean;
    fired: boolean;
  }[] = [];
  const live = () => handles.filter((h) => !h.cleared && !h.fired);
  const orchestrator = new TeamOrchestrator({
    teamStore: store,
    team: (id) => backing.team(id),
    adapters: { codex: worker, claude: planner },
    worktreeRoot: join(root, "trees"),
    now: () => now,
    ...(withWorkMap
      ? {
          teamWork: () => {
            onWorkRead?.();
            return items;
          },
        }
      : {}),
    timers: {
      set(fn, ms) {
        assert.ok(
          ms > 0 && ms <= 1_000,
          "hold polling must be bounded and avoid busy loops",
        );
        const handle = { fn, at: now + ms, cleared: false, fired: false };
        handles.push(handle);
        return handle;
      },
      clear(handle) {
        (handle as (typeof handles)[number]).cleared = true;
      },
    },
  });
  const stamp = new Date(now).toISOString();
  const run: TeamRun = {
    id: "run",
    teamId: team.id,
    goal: "Build locally",
    state: "running",
    plannerTurns: 1,
    planVersion: 1,
    briefVersion: 1,
    budget: { ...DEFAULT_BUDGET, maxParallel: 1, wallClockMs: HOLD_MS * 4 },
    policy: { ...DEFAULT_POLICY },
    baseBranch: "main",
    runBranch: "run",
    approvals: [],
    invalidPlannerReplies: 0,
    pendingNotes: [],
    wakeRequested: false,
    workspace: root,
    createdAt: stamp,
    updatedAt: stamp,
  };
  store.saveRun(run);
  function task(
    id = "T3",
    files: string[] | undefined = ["src/a.tsx"],
    patch: Partial<TeamTask> = {},
  ) {
    store.saveTask({
      id,
      runId: run.id,
      role: "researcher",
      agent: "codex",
      title: `Inspect ${id}`,
      instructions: "Inspect local source",
      acceptance: [],
      dependsOn: [],
      files,
      state: "queued",
      attempt: 0,
      createdAt: stamp,
      ...patch,
    });
  }
  // runIdle intentionally includes active workers. Flush only microtasks here;
  // adapters and scheduler prerequisites in this fixture perform no external IO.
  async function flush() {
    for (let i = 0; i < 100; i++) await Promise.resolve();
  }
  return {
    store,
    orchestrator,
    calls,
    plannerPrompts,
    handles,
    live,
    now: () => now,
    task,
    flush,
    state: (id = "T3") => store.tasks(run.id).find((t) => t.id === id)!.state,
    work: (next: WorkItem[]) => {
      items = next;
    },
    pebble: () =>
      store
        .chatMessages(run.id)
        .filter((m) => m.author === "cobble" && m.text.startsWith("Pebble:")),
    async start() {
      orchestrator.schedule(run.id);
      await flush();
    },
    async advance(ms: number) {
      now += ms;
      for (const h of [...live()])
        if (h.at <= now) {
          h.fired = true;
          h.fn();
        }
      await flush();
    },
    async close() {
      await orchestrator.close();
      backing.db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("runningFileClashes returns all foreign running matches in order with normalized unique files", () => {
  const first = blocker({ files: ["src\\a.tsx", "src/a.tsx", "src/b.ts"] });
  const second = blocker({ taskId: "T4", files: ["src/b.ts"] });
  const excluded = [
    blocker({ runId: "run" }),
    ...["queued", "done", "paused", "failed"].map((state) =>
      blocker({ state }),
    ),
  ];
  assert.deepEqual(
    runningFileClashes(
      { files: ["src/a.tsx", "src\\b.ts", "src/b.ts"] },
      [first, ...excluded, second],
      "run",
    ),
    [
      { item: first, files: ["src/a.tsx", "src/b.ts"] },
      { item: second, files: ["src/b.ts"] },
    ],
  );
  assert.deepEqual(runningFileClashes({}, [first], "run"), []);
  assert.deepEqual(runningFileClashes({ files: [] }, [first], "run"), []);
  assert.deepEqual(
    runningFileClashes({ files: ["src/else.ts"] }, [first], "run"),
    [],
  );
});

test("clashing task stays queued and launches automatically when the blocker finishes", async () => {
  const f = fixture();
  try {
    f.task("T3", ["src\\a.tsx"]);
    await f.start();
    assert.equal(f.state(), "queued");
    assert.equal(f.calls.length, 0);
    assert.equal(f.live().length, 1);
    assert.equal(f.pebble().length, 1);
    assert.match(f.pebble()[0].text, /T3.*wait.*Rahul.*T2.*src\/a\.tsx/i);
    await f.orchestrator.runIdle("run"); // polling delay must not count as work
    for (let i = 0; i < 3; i++) {
      await f.advance(1_000);
      assert.equal(f.state(), "queued");
      assert.equal(f.live().length, 1);
    }
    assert.equal(f.pebble().length, 1, "polls must not repeat the hold chat");
    assert.equal(
      f.plannerPrompts.length,
      1,
      "planner receives the hold only once",
    );
    assert.match(f.plannerPrompts[0], /T3.*wait.*Rahul.*T2.*src\/a\.tsx/i);
    assert.equal(
      f.store.run("run")!.pendingNotes.length,
      0,
      "hold note was consumed",
    );
    f.work([blocker({ state: "done" })]);
    await f.advance(1_000);
    assert.equal(f.state(), "running");
    assert.deepEqual(
      f.calls.map((c) => c.task?.taskId),
      ["T3"],
    );
    assert.equal(
      f.live().length,
      0,
      "no timer remains after the last hold releases",
    );
    assert.equal(f.pebble().length, 1, "normal release needs no timeout chat");
  } finally {
    await f.close();
  }
});

test("a clash appearing during asynchronous prerequisites prevents launch", async () => {
  let reads = 0;
  const f = fixture(true, () => {
    if (++reads === 1) queueMicrotask(() => f.work([blocker()]));
  });
  try {
    f.work([]);
    f.task();
    await f.start();
    assert.ok(reads >= 2, "work map is rechecked after prerequisites");
    assert.equal(f.state(), "queued");
    assert.equal(f.calls.length, 0);
    assert.equal(f.pebble().length, 1);
    assert.equal(f.live().length, 1);
    f.work([]);
    await f.advance(1_000);
    assert.equal(f.state(), "running");
    assert.equal(f.calls.length, 1);
    assert.equal(f.live().length, 0);
  } finally {
    await f.close();
  }
});

for (const action of ["pause", "close"] as const) {
  test(`${action} during asynchronous prerequisites prevents launch`, async () => {
    let reads = 0;
    let closing: Promise<void> | undefined;
    const f = fixture(true, () => {
      if (++reads === 1)
        queueMicrotask(() => {
          if (action === "pause") f.orchestrator.pause("run");
          else closing = f.orchestrator.close();
        });
    });
    try {
      f.work([]);
      f.task();
      await f.start();
      await closing;
      assert.equal(f.state(), "queued");
      assert.equal(f.calls.length, 0);
      assert.equal(f.live().length, 0);
    } finally {
      await f.close();
    }
  });
}

test("fixed first-hold deadline permits launch at exactly 30 minutes despite changing blockers", async () => {
  const f = fixture();
  try {
    f.task();
    await f.start();
    assert.equal(f.state(), "queued");
    await f.advance(HOLD_MS - 1);
    assert.equal(
      f.state(),
      "queued",
      "one millisecond before deadline is still held",
    );
    assert.equal(f.calls.length, 0);
    assert.equal(f.pebble().length, 1);
    assert.equal(
      f.live()[0].at,
      f.now() + 1,
      "last recheck is capped at the deadline",
    );
    f.work([blocker({ who: "Sam", taskId: "T9" })]);
    await f.advance(1);
    assert.equal(f.state(), "running");
    assert.equal(f.calls.length, 1);
    const timeout = f.pebble().filter((m) => /30\s*minutes/i.test(m.text));
    assert.equal(timeout.length, 1);
    assert.match(timeout[0].text, /T3/i);
    assert.match(timeout[0].text, /start/i);
    assert.equal(f.live().length, 0);
    await f.start();
    await f.advance(HOLD_MS);
    assert.equal(f.calls.length, 1);
    assert.equal(
      f.pebble().filter((m) => /30\s*minutes/i.test(m.text)).length,
      1,
    );
  } finally {
    await f.close();
  }
});

test("held work consumes no parallel slot and planner gets its note while unrelated work remains active", async () => {
  const f = fixture();
  try {
    f.task();
    f.task("T4", ["src/unrelated.ts"]);
    await f.start();
    assert.equal(f.state(), "queued");
    assert.equal(f.state("T4"), "running");
    assert.deepEqual(
      f.calls.map((c) => c.task?.taskId),
      ["T4"],
    );
    assert.equal(
      f.plannerPrompts.length,
      1,
      "active worker must not starve hold notification",
    );
    assert.match(f.plannerPrompts[0], /T3.*wait.*Rahul.*T2/i);
    await f.advance(1_000);
    await f.start();
    assert.equal(f.plannerPrompts.length, 1);
    assert.equal(f.pebble().length, 1);
  } finally {
    await f.close();
  }
});

test("hold deadline starts only once dependencies make a task eligible", async () => {
  const f = fixture();
  try {
    f.task("T1", [], { dependsOn: ["not-ready"] });
    f.task("T3", ["src/a.tsx"], { dependsOn: ["T1"] });
    await f.start();
    assert.equal(f.state(), "queued");
    assert.equal(f.handles.length, 0);
    assert.equal(f.pebble().length, 0);
    await f.advance(HOLD_MS);
    const dependency = f.store.tasks("run").find((task) => task.id === "T1")!;
    f.store.saveTask({ ...dependency, state: "done", delivered: true });
    await f.start();
    assert.equal(
      f.state(),
      "queued",
      "dependency waiting is not clash waiting",
    );
    assert.equal(f.live().length, 1);
    await f.advance(1_000);
    assert.equal(f.state(), "queued");
    assert.equal(f.calls.length, 0);
    assert.equal(f.pebble().length, 1);
  } finally {
    await f.close();
  }
});

for (const scenario of [
  "missing files",
  "empty files",
  "same run",
  "non-running blockers",
  "no teamWork",
] as const) {
  test(`${scenario} starts without hold notifications or timers`, async () => {
    const f = fixture(scenario !== "no teamWork");
    try {
      f.task("T3", scenario === "empty files" ? [] : ["src/a.tsx"]);
      if (scenario === "missing files") {
        const task = f.store.tasks("run")[0];
        delete task.files;
        f.store.saveTask(task);
      }
      if (scenario === "same run") f.work([blocker({ runId: "run" })]);
      if (scenario === "non-running blockers")
        f.work(
          ["queued", "done", "failed", "paused"].map((state) =>
            blocker({ state }),
          ),
        );
      await f.start();
      assert.equal(f.state(), "running");
      assert.equal(f.calls.length, 1);
      assert.equal(f.pebble().length, 0);
      assert.equal(f.handles.length, 0);
      assert.equal(f.plannerPrompts.length, 0);
    } finally {
      await f.close();
    }
  });
}

for (const action of ["pause", "close"] as const) {
  test(`${action} clears hold polling and stale callbacks cannot launch work`, async () => {
    const f = fixture();
    try {
      f.task();
      await f.start();
      assert.equal(f.state(), "queued");
      const callbacks = f.live().map((h) => h.fn);
      assert.equal(callbacks.length, 1);
      if (action === "pause") f.orchestrator.pause("run");
      else await f.orchestrator.close();
      await f.flush();
      assert.equal(f.live().length, 0);
      f.work([]);
      for (const fn of callbacks) fn();
      await f.advance(HOLD_MS);
      assert.equal(f.state(), "queued");
      assert.equal(f.calls.length, 0);
      assert.equal(f.live().length, 0);
    } finally {
      await f.close();
    }
  });
}
