import test from "node:test";
import assert from "node:assert/strict";
import { Autopilot, type BacklogItem } from "../src/core/team/autopilot";
import type { TeamRun } from "../src/core/team/types";

test("Autopilot adopts runs already building backlog items: they fill a slot and are never started twice", async () => {
  const items: BacklogItem[] = [
    { line: 0, text: "A — done when: a" },
    { line: 1, text: "B — done when: b" },
    { line: 2, text: "C — done when: c" },
  ];
  const pilot = new Autopilot({ orchestrator: {} as never, team: () => null, worktreeRoot: "x" });
  const started: string[] = [];
  const completed: string[] = [];
  let resolveAdopted!: (run: TeamRun) => void;
  const adoptedRun = { id: "resumed", goal: "Backlog item: B — done when: b\n\nThis item comes from docs/BACKLOG.md.", state: "running" } as TeamRun;
  const p = pilot as unknown as Record<string, unknown>;
  p.serial = (fn: () => unknown) => fn();
  p.open = async () => items.filter((i) => !completed.includes(i.text));
  p.start = async (_team: string, item: BacklogItem) => {
    started.push(item.text);
    return { id: `run-${item.line}`, goal: `Backlog item: ${item.text}`, state: "running" } as TeamRun;
  };
  p.complete = async (_team: string, run: TeamRun, item: BacklogItem) => {
    completed.push(item.text);
    return { status: "merged", message: run.id };
  };
  const events: string[] = [];
  const result = await pilot.runParallel("team", "docs/BACKLOG.md", {
    parallel: 2,
    maxRuns: 5,
    adopt: [adoptedRun, { id: "other", goal: "A manual run", state: "running" } as TeamRun],
    onEvent: (e) => void events.push(`${e.kind}:${e.run.id}`),
    waitForRun: (id) =>
      id === "resumed"
        ? new Promise<TeamRun>((resolve) => {
            resolveAdopted = resolve;
          })
        : Promise.resolve({ id, state: "done" } as TeamRun).then((run) => {
            // Once Autopilot's own first run is done, the adopted one finishes too.
            setTimeout(() => resolveAdopted({ ...adoptedRun, state: "done" }), 5);
            return run;
          }),
  });
  assert.deepEqual(started, ["A — done when: a", "C — done when: c"], "B was already being built, so only A and C start");
  assert.equal(events[0], "started:resumed", "the adopted run fills a slot first");
  assert.deepEqual(completed.sort(), ["A — done when: a", "B — done when: b", "C — done when: c"], "the adopted run is finished like Autopilot's own");
  assert.equal(result.outcomes.length, 3);
  assert.equal(result.stoppedReason, "empty");
});
