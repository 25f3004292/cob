import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { cleanText } from "../src/core/team/clean-data";
import { parseFactQuestion, factAnswer } from "../src/core/team/facts";
import { parseControlCommand } from "../src/core/team/control-commands";
import { ProjectChat } from "../src/core/team/project-chat";
import type { TeamRun, TeamTask } from "../src/core/team/types";

const KEY = `sk-ant-${"a".repeat(30)}`;
function fixture() {
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", process.cwd());
  const ts = new TeamStore(store);
  ts.saveRun({
    id: "r1",
    teamId: team.id,
    goal: "Build the billing page",
    state: "running",
    pendingNotes: [],
    createdAt: "2026-11-20T10:00:00Z",
    updatedAt: "",
  } as unknown as TeamRun);
  ts.saveTask({
    id: "T1",
    runId: "r1",
    role: "coder",
    agent: "codex",
    member: "coder1",
    title: "Stripe checkout form",
    instructions: "",
    acceptance: [],
    dependsOn: [],
    state: "done",
    attempt: 1,
    createdAt: "2026-11-20T10:01:00Z",
    report: { status: "done", summary: "Added the checkout form", files: [] },
  } as unknown as TeamTask);
  return { store, team, ts };
}

test("private data never reaches storage", () => {
  const where = join(homedir(), "projects", "app");
  assert.equal(
    cleanText(`key ${KEY} mail me@example.com at ${where}`),
    `key [redacted] mail [email] at ${join("~", "projects", "app")}`,
  );
  assert.equal(
    cleanText(`key ${KEY} mail me@example.com`, { personal: false }),
    "key [redacted] mail me@example.com",
    "your own message keeps its email",
  );
  const f = fixture();
  try {
    f.ts.event("r1", "check", `failed in ${where} with ${KEY}`);
    f.ts.chat({ runId: "r1", author: "agent", agent: "codex", role: "coder", kind: "report", text: "ping dev@corp.io, token=abc123" });
    f.ts.projectChat(f.team.id, { author: "user", kind: "message", text: `set git email to me@example.com, key ${KEY}` });
    f.ts.addDecision("r1", { question: "Which mail?", choice: "ops@corp.io", why: `uses ${KEY}` });
    const raw = (sql: string) => JSON.stringify(f.store.db.prepare(sql).all());
    const all =
      raw("SELECT data FROM team_events") +
      raw("SELECT data FROM team_chat") +
      raw("SELECT data FROM team_project_chat") +
      raw("SELECT data FROM team_decisions");
    assert.ok(!all.includes("sk-ant-"), "no keys");
    assert.ok(!all.includes("abc123"), "no tokens");
    assert.ok(!all.includes("dev@corp.io") && !all.includes("ops@corp.io"), "no emails in agents' logs");
    assert.ok(all.includes("me@example.com"), "your own instruction keeps its email");
    assert.ok(!all.includes(homedir()) && !all.includes(homedir().replace(/\\/g, "\\\\")), "no home folder");
  } finally {
    f.store.db.close();
  }
});

test("readable views over the team data", () => {
  const f = fixture();
  try {
    const runs = f.store.db.prepare("SELECT id, state, goal, tasks, tasks_done FROM v_runs").all();
    assert.deepEqual(JSON.parse(JSON.stringify(runs)), [
      { id: "r1", state: "running", goal: "Build the billing page", tasks: 1, tasks_done: 1 },
    ]);
    const tasks = f.store.db.prepare("SELECT id, role, agent, member, title, summary FROM v_tasks").all();
    assert.deepEqual(JSON.parse(JSON.stringify(tasks)), [
      { id: "T1", role: "coder", agent: "codex", member: "coder1", title: "Stripe checkout form", summary: "Added the checkout form" },
    ]);
    for (const view of ["v_members", "v_decisions", "v_team_chat", "v_your_chat", "v_events"])
      assert.doesNotThrow(() => f.store.db.prepare(`SELECT * FROM ${view}`).all(), view);
  } finally {
    f.store.db.close();
  }
});

test("one search index finds chats, decisions, tasks and runs, and stays current", () => {
  const f = fixture();
  try {
    f.ts.addDecision("r1", { question: "Which payment provider?", choice: "Stripe", why: "best docs" });
    const msg = f.ts.projectChat(f.team.id, { author: "user", kind: "message", text: "Remember the invoices need PDF export" });
    const kinds = (q: string) => f.ts.search(f.team.id, q).map((h) => h.kind).sort();
    assert.deepEqual(kinds("stripe"), ["decision", "task"]);
    assert.deepEqual(kinds("billing"), ["run"]);
    assert.deepEqual(kinds("invoices pdf"), ["your chat"]);
    assert.deepEqual(f.ts.search("another-team", "stripe"), [], "only this team's data");
    f.store.db.prepare("DELETE FROM team_project_chat WHERE json_extract(data,'$.id')=?").run(msg.id);
    assert.deepEqual(kinds("invoices"), [], "deleted messages leave the index");
    // An existing database gets its index filled once.
    f.store.db.exec("DELETE FROM team_search");
    new TeamStore(f.store);
    assert.deepEqual(kinds("stripe"), ["decision", "task"]);
  } finally {
    f.store.db.close();
  }
});

test("instant answers from Cobble's data: roles, team, finished work", () => {
  assert.deepEqual(parseFactQuestion("who is the planner?"), { topic: "role", roles: ["planner"], asked: "planner" });
  assert.deepEqual(parseFactQuestion("hey cobble, who's the builder"), { topic: "role", roles: ["coder", "generator"], asked: "builder" });
  assert.deepEqual(parseFactQuestion("who is on the team?"), { topic: "team" });
  assert.deepEqual(parseFactQuestion("what did we finish today?"), { topic: "done" });
  assert.equal(parseFactQuestion("who is the best football player?"), null);
  assert.deepEqual(parseControlCommand("Who is the planner?"), {
    kind: "facts",
    fact: { topic: "role", roles: ["planner"], asked: "planner" },
  });
  const data = {
    members: [
      { name: "planner1", role: "planner", agent: "codex", backup: "claude" },
      { name: "coder1", role: "coder", agent: "codex" },
      { name: "generator1", role: "generator", agent: "free" },
    ],
    doneItems: ["Mic in Your chat — done when: tests", "(done by Claude) Review policy — done when: tests"],
    doneRuns: [{ goal: "Backlog item: Mic in Your chat", updatedAt: "2026-11-20T10:00:00Z" }],
  };
  assert.equal(factAnswer({ topic: "role", roles: ["planner"], asked: "planner" }, data), "Planner: planner1, Codex (backup: Claude).");
  assert.equal(
    factAnswer({ topic: "role", roles: ["coder", "generator"], asked: "builder" }, data),
    "Coder: coder1, Codex.\nGenerator: generator1, the local model.",
  );
  assert.match(factAnswer({ topic: "role", roles: ["reviewer"], asked: "reviewer" }, data), /Nobody has the reviewer role yet/);
  assert.match(factAnswer({ topic: "team" }, data), /^3 agents on the team:\n- planner1: planner, Codex/);
  assert.match(
    factAnswer({ topic: "done" }, data),
    /^Finished \(newest first\): Review policy; Mic in Your chat\.\nRecent finished runs: Mic in Your chat \(2026-11-20\)\.\n2 items done in total\.$/,
  );
});

test("Cobble's answers include what was said or decided before", async () => {
  const f = fixture();
  const prompts: string[] = [];
  try {
    f.ts.addDecision("r1", { question: "Which payment provider?", choice: "Stripe", why: "best docs" });
    const chat = new ProjectChat({
      teamStore: f.ts,
      team: (id) => f.store.team(id),
      backlog: async () => "",
      plannerAdapter: () => ({
        agent: "claude",
        adapter: {
          id: "claude",
          detect: async () => ({ agent: "claude", installed: true }),
          run: async (input) => {
            prompts.push(input.prompt);
            return { exitCode: 0, durationMs: 1, finalText: "We picked Stripe." };
          },
        },
      }),
    });
    await chat.ask(f.team.id, "which payment provider did we decide on?");
    assert.match(prompts[0]!, /Decided \(\d{4}-\d{2}-\d{2}\): Which payment provider\? -> Stripe \(best docs\)/);
    assert.doesNotMatch(prompts[0]!, /Said in Your chat[^\n]*which payment provider did we decide on/i, "not the question itself");
  } finally {
    f.store.db.close();
  }
});
