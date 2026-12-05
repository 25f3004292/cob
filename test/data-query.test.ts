import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { answerDataQuestion, isDataQuestion, rowsText, safeDataQuery } from "../src/core/data-query";
import { ProjectChat } from "../src/core/team/project-chat";
import type { TeamRun, TeamTask } from "../src/core/team/types";

test("only one read-only query over the readable views is ever run", () => {
  assert.deepEqual(safeDataQuery("SELECT count(*) AS n FROM v_tasks;"), { sql: "SELECT * FROM (SELECT count(*) AS n FROM v_tasks) LIMIT 50" });
  assert.ok("sql" in safeDataQuery("WITH done AS (SELECT * FROM v_tasks WHERE state='done') SELECT agent, count(*) FROM done GROUP BY agent"));
  for (const bad of [
    "DELETE FROM team_tasks",
    "SELECT * FROM team_tasks",
    "SELECT 1; DROP TABLE team_runs",
    "SELECT * FROM v_runs -- sneaky",
    "PRAGMA table_info(team_runs)",
    "SELECT * FROM v_runs JOIN settings ON 1=1",
    "UPDATE v_runs SET state='done'",
  ])
    assert.ok("error" in safeDataQuery(bad), bad);
  assert.equal(rowsText([{ n: 7 }]), "7");
  assert.equal(rowsText([]), "No matching records.");
  assert.equal(rowsText([{ agent: "codex", n: 5 }, { agent: "claude", n: 2 }]), "| agent | n |\n| --- | --- |\n| codex | 5 |\n| claude | 2 |");
  assert.ok(isDataQuestion("how many tasks did codex finish this week?"));
  assert.ok(isDataQuestion("which runs failed yesterday?"));
  assert.ok(!isDataQuestion("how do I write a for loop?"));
  assert.ok(!isDataQuestion("what is the build plan?"));
});

function fixture() {
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", "");
  const ts = new TeamStore(store);
  const now = new Date().toISOString();
  ts.saveRun({ id: "r1", teamId: team.id, state: "done", goal: "Backlog item: Export", pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun);
  for (const [id, agent, state] of [["T1", "codex", "done"], ["T2", "codex", "done"], ["T3", "claude", "failed"]] as const)
    ts.saveTask({ id, runId: "r1", agent, state, role: "coder", title: id, createdAt: now } as unknown as TeamTask);
  return { store, ts, team };
}

test("a data question is answered from the records with the query shown", async () => {
  const f = fixture();
  try {
    const prompts: string[] = [];
    const answer = await answerDataQuestion(f.store.db, f.team.id, "how many tasks did codex finish?", async (prompt) => {
      prompts.push(prompt);
      return "```sql\nSELECT count(*) AS n FROM v_tasks WHERE agent='codex' AND state='done'\n```";
    });
    assert.equal(answer.text, "2");
    assert.match(prompts[0]!, /Write ONE SQLite SELECT query/);
    assert.match(prompts[0]!, /v_tasks/);
    const refused = await answerDataQuestion(f.store.db, f.team.id, "x", async () => "DELETE FROM team_tasks");
    assert.match(refused.text, /could not answer that from the records safely \(only SELECT queries are allowed\)/);
    assert.equal(f.ts.tasks("r1").length, 3, "nothing was changed");

    const chat = new ProjectChat({
      teamStore: f.ts,
      team: (id) => f.store.team(id),
      backlog: async () => "",
      dataQuestion: async (id, text) =>
        answerDataQuestion(f.store.db, id, text, async () => "```sql\nSELECT agent, count(*) AS tasks FROM v_tasks WHERE state='done' GROUP BY agent\n```"),
      plannerAdapter: () => undefined,
    });
    const { reply } = await chat.ask(f.team.id, "how many tasks did each agent finish?");
    assert.match(reply.text, /^\| agent \| tasks \|\n\| --- \| --- \|\n\| codex \| 2 \|\n\nFrom the records: `SELECT agent, count\(\*\) AS tasks FROM v_tasks/);
  } finally {
    f.store.db.close();
  }
});
