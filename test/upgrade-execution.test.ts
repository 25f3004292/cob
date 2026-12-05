import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CobbleService } from "../src/core/service";
import { roadmapWhat } from "../src/core/team/roadmap";
import { isUpgradeRun } from "../src/core/team/upgrade-execution";
import { buildAppHubSnapshot } from "../src/core/team/app-hub";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { TeamOrchestrator } from "../src/core/team/orchestrator";
import { runTask } from "../src/core/team/task-runner";
import type { OrchestratorContext } from "../src/core/team/orchestrator-context";
import type { AgentAdapter } from "../src/core/team/adapters";
import type { TeamTask } from "../src/core/team/types";

async function executionFixture(
  instructions: string,
  files: string[],
  change: (cwd: string) => void,
) {
  const root = mkdtempSync(join(tmpdir(), "cobble-upgrade-worker-"));
  const work = join(root, "work");
  mkdirSync(work);
  writeFileSync(join(work, "labels.ts"), "export const label = 'before';\n");
  writeFileSync(
    join(work, "package.json"),
    '{"name":"fixture","version":"1.0.0"}\n',
  );
  mkdirSync(join(work, "docs"));
  writeFileSync(join(work, "docs", "BACKLOG.md"), "# Plan\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", work, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "Initial",
  );
  const store = new Store(join(root, "c.sqlite"));
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Improve labels", work);
  const teamStore = new TeamStore(store);
  teamStore.setRole(team.id, "planner", "claude");
  teamStore.setRole(team.id, "coder", "codex");
  let calls = 0;
  const adapter: AgentAdapter = {
    id: "codex",
    detect: async () => ({ agent: "codex", installed: true }),
    run: async (input) => {
      calls++;
      change(input.cwd);
      mkdirSync(join(input.cwd, ".cobble-task"), { recursive: true });
      writeFileSync(
        join(input.cwd, ".cobble-task", "report.json"),
        JSON.stringify({ status: "done", summary: "Updated", files }),
      );
      return { exitCode: 0, finalText: "", durationMs: 1 };
    },
  };
  const orchestrator = new TeamOrchestrator({
    teamStore,
    adapters: {
      codex: adapter,
      claude: {
        ...adapter,
        id: "claude",
        detect: async () => ({ agent: "claude", installed: true }),
      },
    },
    worktreeRoot: join(root, "trees"),
    team: (id) => store.team(id),
  });
  const run = await orchestrator.startRun(
    team.id,
    "Proposed by research: Improve labels -- done when: labels are clearer",
    {},
    {},
    { detach: true },
  );
  const task: TeamTask = {
    id: "T1",
    runId: run.id,
    role: "coder",
    agent: "codex",
    title: "Improve labels",
    instructions,
    files,
    acceptance: [],
    dependsOn: [],
    state: "running",
    attempt: 0,
    createdAt: new Date().toISOString(),
  };
  teamStore.saveTask(task);
  const ctx = (orchestrator as unknown as { ctx: OrchestratorContext }).ctx;
  const perform = async () => {
    const current = teamStore.tasks(run.id)[0]!;
    current.state = "running";
    teamStore.saveTask(current);
    await runTask(ctx, run.id, current.id);
    return teamStore.tasks(run.id)[0]!;
  };
  return {
    root,
    work,
    store,
    teamStore,
    team,
    orchestrator,
    run,
    ctx,
    perform,
    calls: () => calls,
    cleanup: async () => {
      await orchestrator.close();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("actual worker admission asks before risky scope; automatic bridge replies cannot approve; explicit approval is scoped", async () => {
  const f = await executionFixture(
    "Upgrade dependencies in package.json",
    ["package.json"],
    (cwd) => {
      writeFileSync(
        join(cwd, "package.json"),
        '{"dependencies":{"example":"2.0.0"}}\n',
      );
    },
  );
  try {
    let task = await f.perform();
    assert.equal(task.state, "needs_human");
    assert.equal(f.calls(), 0, "the worker has not run");
    const hub = buildAppHubSnapshot({
      now: Date.now(),
      runs: [{ run: f.run, tasks: [task] }],
      daemon: null,
      processAlive: () => true,
      ownerAlive: () => false,
    });
    assert.equal(
      hub.needsYou.find((need) => need.taskId === task.id)?.actions.length,
      0,
      "automatic hub actions cannot approve upgrade gates",
    );
    assert.throws(
      () =>
        f.orchestrator.bridge(f.run.id, {
          kind: "answer",
          taskId: task.id,
          answer: "done",
        }),
      /Approve or Deny/,
    );
    f.orchestrator.resolveGate(f.run.id, "approve", task.id);
    task = await f.perform();
    assert.equal(
      f.calls(),
      1,
      "explicit approval permits the requested worker scope",
    );
    assert.equal(
      task.state,
      "needs_human",
      "the actual changed content needs its own exact approval",
    );
    f.orchestrator.resolveGate(f.run.id, "approve", task.id);
    task = await f.perform();
    assert.equal(task.state, "done");
    assert.equal(
      (await f.ctx.worktrees(f.run).merge(f.run.id, task.id)).ok,
      true,
    );
  } finally {
    await f.cleanup();
  }
});

test("harmless wording cannot merge hidden dependency changes and a new protection cannot be approved away", async () => {
  const f = await executionFixture(
    "Improve labels in labels.ts",
    ["labels.ts"],
    (cwd) => {
      writeFileSync(
        join(cwd, "package.json"),
        '{"dependencies":{"example":"2.0.0"}}\n',
      );
    },
  );
  try {
    const task = await f.perform();
    assert.equal(f.calls(), 1);
    assert.equal(
      task.state,
      "needs_human",
      "actual changed paths reveal the hidden dependency change",
    );
    assert.equal(
      (await f.ctx.worktrees(f.run).merge(f.run.id, task.id)).ok,
      false,
    );
    f.teamStore.addRule(f.team.id, "Never change `package.json`.");
    f.orchestrator.resolveGate(f.run.id, "approve", task.id);
    assert.equal(
      (await f.ctx.worktrees(f.run).merge(f.run.id, task.id)).ok,
      false,
      "human approval cannot override a current protected path",
    );
    assert.ok(f.teamStore.tasks(f.run.id)[0]!.upgradeGuard?.refusal);
  } finally {
    await f.cleanup();
  }
});

test("a protected task never invokes its worker", async () => {
  const f = await executionFixture(
    "Refactor labels.ts",
    ["labels.ts"],
    () => {},
  );
  try {
    f.teamStore.addRule(f.team.id, "Never change `labels.ts`.");
    const task = await f.perform();
    assert.equal(task.state, "failed");
    assert.equal(f.calls(), 0);
    assert.ok(task.upgradeGuard?.refusal);
  } finally {
    await f.cleanup();
  }
});

test("approval expires when task scope or committed content changes", async () => {
  const f = await executionFixture(
    "Upgrade dependencies in package.json",
    ["package.json"],
    (cwd) => {
      writeFileSync(
        join(cwd, "package.json"),
        '{"dependencies":{"example":"2.0.0"}}\n',
      );
    },
  );
  try {
    let task = await f.perform();
    f.orchestrator.resolveGate(f.run.id, "approve", task.id);
    task.instructions += " and change security settings";
    f.teamStore.saveTask(task);
    task = await f.perform();
    assert.equal(task.state, "needs_human");
    assert.equal(
      f.calls(),
      0,
      "old approval does not authorize expanded scope",
    );
    f.orchestrator.resolveGate(f.run.id, "approve", task.id);
    task = await f.perform();
    f.orchestrator.resolveGate(f.run.id, "approve", task.id);
    const cwd = task.worktree!;
    writeFileSync(
      join(cwd, "package.json"),
      '{"dependencies":{"example":"3.0.0"}}\n',
    );
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "Changed after approval",
    );
    assert.equal(
      (await f.ctx.worktrees(f.run).merge(f.run.id, task.id)).ok,
      false,
    );
    assert.ok(f.teamStore.tasks(f.run.id)[0]!.upgradeGuard?.pending);
  } finally {
    await f.cleanup();
  }
});

for (const source of ["Proposed by research", "Code scan"]) {
  test(`${source} plan adoption preserves upgrade identity and actual protected-file checks`, async () => {
    const f = await executionFixture(
      "Improve labels in labels.ts",
      ["labels.ts"],
      (cwd) => {
        writeFileSync(
          join(cwd, "package.json"),
          '{"dependencies":{"example":"2.0.0"}}\n',
        );
      },
    );
    const service = new CobbleService(
      join(f.root, "service.sqlite"),
      undefined,
      { teamWorktreeRoot: join(f.root, "service-trees"), teamAdapters: {} },
    );
    try {
      service.store.saveProfile("Owner", "");
      const team = service.store.createTeam("Plan", "Improve", f.work);
      service.store.set("activeTeamId", team.id);
      service.store.set(`teamAutoMode:${team.id}`, true);
      let added: string[] = [];
      const addRoadmap = service.addRoadmap.bind(service);
      service.addRoadmap = async (...args) => {
        const result = await addRoadmap(...args);
        added.push(...result.added);
        return result;
      };
      if (source === "Code scan") {
        mkdirSync(join(f.work, "src"));
        writeFileSync(
          join(f.work, "src", "large.ts"),
          "export const value = 1;\n".repeat(1601),
        );
        assert.match(await service.scanCodeNow(team.id), /Auto mode put/);
      } else {
        const message = service.teamStore.projectChat(team.id, {
          author: "agent",
          role: "researcher",
          kind: "proposal",
          text: "Improve labels",
          proposal: {
            goal: "Improve labels",
            items: [
              "- [ ] Improve labels in labels.ts -- done when: labels are clearer",
            ],
            status: "open",
          },
        });
        await service.addTeamProposalToBacklog(message.id);
      }
      const result = { added };
      assert.match(
        result.added[0]!,
        /^(?:- \[ \] )?(?:Proposed by research|Code scan):/,
      );
      f.run.goal = `Backlog item: ${result.added[0]!.replace(/^- \[ \] /, "")}\n\nThis item comes from the plan.`;
      assert.equal(isUpgradeRun(f.run), true);
      f.teamStore.saveRun(f.run);
      const task = await f.perform();
      assert.equal(task.state, "needs_human");
      f.teamStore.addRule(f.team.id, "Never change `package.json`.");
      f.orchestrator.resolveGate(f.run.id, "approve", task.id);
      assert.equal(
        (await f.ctx.worktrees(f.run).merge(f.run.id, task.id)).ok,
        false,
      );
    } finally {
      await service.close();
      await f.cleanup();
    }
  });
}

test("unrelated manual runs retain existing admission behavior", async () => {
  const f = await executionFixture(
    "Upgrade dependencies in package.json",
    ["package.json"],
    () => {},
  );
  try {
    f.run.goal = "Manually requested work";
    f.teamStore.saveRun(f.run);
    f.teamStore.addRule(f.team.id, "Never change `package.json`.");
    await f.perform();
    assert.equal(f.calls(), 1);
    assert.equal(f.teamStore.tasks(f.run.id)[0]!.upgradeGuard, undefined);
  } finally {
    await f.cleanup();
  }
});

test("upgrade source labels preserve duplicate matching", () => {
  const item = "- [ ] Improve labels -- done when: labels are clearer";
  for (const source of ["Proposed by research", "Code scan"]) {
    assert.equal(
      roadmapWhat(item.replace("- [ ] ", `- [ ] ${source}: `)),
      roadmapWhat(item),
    );
  }
});

for (const instructions of [
  "Disable authentication security settings",
  "Delete production data",
  "Deploy the application to production",
]) {
  test(`worker admission asks first: ${instructions}`, async () => {
    const f = await executionFixture(instructions, ["labels.ts"], () => {});
    try {
      const task = await f.perform();
      assert.equal(task.state, "needs_human");
      assert.equal(task.gate?.kind, "approval");
      assert.equal(f.calls(), 0);
      assert.throws(
        () =>
          f.orchestrator.bridge(f.run.id, {
            kind: "answer",
            taskId: task.id,
            answer: "approve",
          } as never),
        /approv/i,
      );
    } finally {
      await f.cleanup();
    }
  });
}

test("actual files override a worker's safe declared files", async () => {
  const f = await executionFixture(
    "Improve labels in labels.ts",
    ["labels.ts"],
    (cwd) => {
      writeFileSync(join(cwd, "protected.ts"), "export const value = 1;\n");
    },
  );
  try {
    f.teamStore.addRule(f.team.id, "Never change `protected.ts`.");
    const task = await f.perform();
    assert.equal(f.calls(), 1);
    assert.equal(task.state, "failed");
    assert.ok(task.upgradeGuard?.refusal);
    assert.equal(
      (await f.ctx.worktrees(f.run).merge(f.run.id, task.id)).ok,
      false,
    );
  } finally {
    await f.cleanup();
  }
});
