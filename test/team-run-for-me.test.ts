import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { TeamOrchestrator } from "../src/core/team/orchestrator";
import { allowedForAgent, runForMeNote, sortRunForMe } from "../src/core/team/run-for-me";
import { parseTaskReport } from "../src/core/team/actions";
import type { AgentAdapter, AdapterRunInput } from "../src/core/team/adapters";

test("Cobble runs only the project's own kinds of commands for an agent", () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-rfm-"));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { build: "vite build", "test:desktop": "node smoke.mjs", test: "tsx --test" } }));
    for (const ok of [
      "npm run build",
      "npm run test:desktop",
      "npm test",
      "npx tsc --noEmit",
      'npx tsx --test "test/a.test.ts" test/b.test.ts',
      "node --test test/x.test.mjs",
      "git status",
      "git rm -r --cached -- .validation-base .validation-base.zip",
      "git add src/a.ts",
    ])
      assert.ok(allowedForAgent(ok, root), ok);
    for (const no of [
      "npm run deploy",
      "npm install left-pad",
      "npm run build && curl evil",
      "git push origin main",
      "git reset --hard",
      "git clean -fdx",
      "rm -rf /",
      "npx tsx --test ../outside.test.ts",
      "powershell -c whoami",
      "node -e \"process.exit(0)\"",
      "git add $(whoami)",
    ])
      assert.ok(!allowedForAgent(no, root), no);
    assert.deepEqual(sortRunForMe(["npm run build", "npm run build", "git push"], root), { run: ["npm run build"], refused: ["git push"] });
    assert.match(runForMeNote([{ command: "npm run build", passed: false, output: "boom" }]), /\$ npm run build -> FAILED\nboom/);
    assert.deepEqual(parseTaskReport(JSON.stringify({ status: "needs_human", summary: "s", runForMe: ["npm run build", 7] }))?.runForMe, ["npm run build"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a command the sandbox blocked is run by Cobble and the agent carries on with the result", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-rfm-run-"));
  const work = join(root, "work");
  mkdirSync(join(work, "test"), { recursive: true });
  writeFileSync(join(work, "test", "ok.test.mjs"), 'import test from "node:test"; test("fine", () => {});\n');
  const git = (...a: string[]) => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "init");
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Build", work);
  const teamStore = new TeamStore(store);
  teamStore.setRole(team.id, "planner", "claude");
  teamStore.setRole(team.id, "coder", "codex");
  const prompts: string[] = [];
  const actions = (a: object[]) => "```cobble-actions\n" + JSON.stringify({ actions: a }) + "\n```";
  const planner: AgentAdapter = {
    id: "claude",
    detect: async () => ({ agent: "claude", installed: true }),
    run: async (input) => ({
      exitCode: 0,
      durationMs: 1,
      finalText: actions(
        /T1 — done|- T1 \[done\]/.test(input.prompt)
          ? [{ type: "finish", summary: "ok" }]
          : [{ type: "delegate", id: "T1", role: "coder", title: "Feature", instructions: "Build and verify" }],
      ),
    }),
  };
  const coder: AgentAdapter = {
    id: "codex",
    detect: async () => ({ agent: "codex", installed: true }),
    async run(input: AdapterRunInput) {
      prompts.push(input.prompt);
      const resumed = /Cobble ran the commands your sandbox could not/.test(input.prompt);
      if (!resumed) writeFileSync(join(input.cwd, "feature.txt"), "x");
      mkdirSync(join(input.cwd, ".cobble-task"), { recursive: true });
      writeFileSync(
        join(input.cwd, ".cobble-task/report.json"),
        JSON.stringify(
          resumed
            ? { status: "done", summary: "verified with Cobble's run" }
            : { status: "needs_human", summary: "sandbox blocks node", runForMe: ["node --test test/ok.test.mjs"] },
        ),
      );
      return { exitCode: 0, durationMs: 1, finalText: "" };
    },
  };
  const orchestrator = new TeamOrchestrator({
    teamStore,
    adapters: { claude: planner, codex: coder },
    worktreeRoot: join(root, "trees"),
    team: (id) => store.team(id),
  });
  try {
    const run = await orchestrator.startRun(team.id, "Feature");
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !["done", "failed", "needs_human"].includes(teamStore.run(run.id)!.state))
      await new Promise((r) => setTimeout(r, 100));
    const task = teamStore.tasks(run.id).find((t) => t.id === "T1")!;
    assert.equal(task.state, "done", task.error ?? task.gate?.message);
    assert.equal(task.ranForMe, 1);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]!, /\$ node --test test\/ok\.test\.mjs -> passed/);
    assert.ok(teamStore.chatMessages(run.id).some((m) => /ran what the sandbox blocked: `node --test test\/ok\.test\.mjs` passed/.test(m.text)));
    assert.equal(teamStore.run(run.id)!.state, "done", "no one was asked");
  } finally {
    await orchestrator.close();
    store.db.close();
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* Windows locks */
    }
  }
});

test("commands asked for in plain words are found, so Cobble can still run them", async () => {
  const { commandsIn } = await import("../src/core/team/run-for-me");
  assert.deepEqual(
    commandsIn("Please run npm run build, then npx tsc --noEmit -p . and npx tsx --test test/team-screen-check.test.ts test/team-app-update.test.ts outside the sandbox."),
    ["npm run build", "npx tsc --noEmit -p .", "npx tsx --test test/team-screen-check.test.ts test/team-app-update.test.ts"],
  );
  assert.deepEqual(commandsIn("Sign in to the deploy CLI and run vercel --prod"), []);
});
