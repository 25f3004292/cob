import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { TeamOrchestrator } from "../src/core/team/orchestrator";
import type { AgentAdapter } from "../src/core/team/adapters";

const actions = (list: object[]) => "```cobble-actions\n" + JSON.stringify({ actions: list }) + "\n```";

async function scenario(reviewerReply: string) {
  const root = mkdtempSync(join(tmpdir(), "cobble-peer-"));
  const work = join(root, "work");
  mkdirSync(work);
  writeFileSync(join(work, "README.md"), "x\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", work, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Build the page", work);
  const ts = new TeamStore(store);
  ts.setRole(team.id, "planner", "claude");
  ts.setRole(team.id, "coder", "codex");
  ts.setRole(team.id, "reviewer", "gemini");
  ts.setReviewPolicy(team.id, "never");
  const plannerPrompts: string[] = [];
  const coderPrompts: string[] = [];
  const reviewerPrompts: string[] = [];
  const exchanges: object[] = [];
  let plannerTurns = 0;
  const planner: AgentAdapter = {
    id: "claude",
    detect: async () => ({ agent: "claude", installed: true }),
    async run(input) {
      plannerPrompts.push(input.prompt);
      plannerTurns++;
      const asked = /T1 \(coder\/codex\) asks:/.test(input.prompt);
      return {
        exitCode: 0,
        durationMs: 1,
        finalText: actions(
          plannerTurns === 1
            ? [{ type: "delegate", id: "T1", role: "coder", title: "Footer", instructions: "Add a footer" }]
            : asked
              ? [{ type: "answer", taskId: "T1", answer: "Use semantic <footer>." }]
              : [{ type: "finish", summary: "ok" }],
        ),
      };
    },
  };
  const coder: AgentAdapter = {
    id: "codex",
    detect: async () => ({ agent: "codex", installed: true }),
    async run(input) {
      coderPrompts.push(input.prompt);
      mkdirSync(join(input.cwd, ".cobble-task"), { recursive: true });
      const first = coderPrompts.length === 1;
      if (!first) writeFileSync(join(input.cwd, "footer.html"), "<footer></footer>\n");
      writeFileSync(
        join(input.cwd, ".cobble-task/report.json"),
        JSON.stringify(
          first
            ? { status: "needs_decision", summary: "question", files: [], question: "Should the footer be a <footer> or a <div>?", options: ["footer", "div"], to: "reviewer1" }
            : { status: "done", summary: "footer added", files: ["footer.html"] },
        ),
      );
      return { exitCode: 0, durationMs: 1, finalText: "ok" };
    },
  };
  const reviewer: AgentAdapter = {
    id: "gemini",
    detect: async () => ({ agent: "gemini", installed: true }),
    async run(input) {
      reviewerPrompts.push(input.prompt);
      return { exitCode: 0, durationMs: 1, finalText: reviewerReply };
    },
  };
  const orchestrator = new TeamOrchestrator({
    teamStore: ts,
    adapters: { claude: planner, codex: coder, gemini: reviewer },
    worktreeRoot: join(root, "trees"),
    team: (id) => store.team(id),
    onPeerExchange: (_teamId, x) => void exchanges.push(x),
  });
  try {
    const run = await orchestrator.startRun(team.id, "Add a footer", {}, {}, { checkCommand: 'node -e ""' });
    await orchestrator.idle(run.id);
    const snap = orchestrator.snapshot(run.id)!;
    return { snap, plannerPrompts, coderPrompts, reviewerPrompts, exchanges, chat: ts.chatMessages(run.id) };
  } finally {
    await orchestrator.close();
    store.db.close();
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* Windows locks */
    }
  }
}

test("a worker asks a teammate directly; the planner is not involved", async () => {
  const r = await scenario("Use a semantic <footer> element; it helps accessibility.");
  const t1 = r.snap.tasks.find((t) => t.id === "T1")!;
  assert.equal(t1.state, "done", JSON.stringify(r.snap.events.slice(-5)));
  assert.equal(r.reviewerPrompts.length, 1);
  assert.match(r.reviewerPrompts[0]!, /You are reviewer1, the reviewer/);
  assert.match(r.reviewerPrompts[0]!, /Should the footer be a <footer> or a <div>\?/);
  assert.match(r.coderPrompts[0]!, /also set "to" to their name \(reviewer1: reviewer\)/, "workers learn who they can ask");
  assert.match(r.coderPrompts[1]!, /reviewer1 \(reviewer\) answered your question .*semantic <footer> element/);
  assert.ok(!r.plannerPrompts.some((p) => /T1 \(coder\/codex\) asks:/.test(p)), "the planner was not asked");
  assert.deepEqual(
    r.exchanges.map((x: any) => [x.from.name, x.to.name, x.taskId]),
    [["coder1", "reviewer1", "T1"]],
  );
  assert.ok(r.chat.some((m) => m.kind === "answer" && m.member === "reviewer1" && /@coder1 Use a semantic/.test(m.text)));
});

test("if the teammate cannot answer, the planner does", async () => {
  const r = await scenario("PASS");
  const t1 = r.snap.tasks.find((t) => t.id === "T1")!;
  assert.equal(t1.state, "done");
  assert.ok(r.plannerPrompts.some((p) => /T1 \(coder\/codex\) asks:/.test(p)), "the planner got the question");
  assert.match(r.coderPrompts[1]!, /The planner answered your question/);
  assert.equal(r.exchanges.length, 0);
});
