import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { statesRule } from "../src/core/team/user-rules";
import { parseControlCommand } from "../src/core/team/control-commands";
import { ProjectChat } from "../src/core/team/project-chat";
import { knowledgeSections } from "../src/core/team/project-knowledge";

test("a lasting preference is recognised; questions and one-off requests are not", () => {
  for (const yes of [
    "From now on, always run the tests before saying done",
    "always write the commit message in plain English",
    "never touch the payments code without asking me",
    "bugs before features please",
  ])
    assert.ok(statesRule(yes), yes);
  for (const no of ["always?", "add dark mode", "will you always run the tests?", "never mind"]) assert.ok(!statesRule(no), no);
});

test("rules are added, not repeated, forgotten, and typed as chat commands", () => {
  assert.deepEqual(parseControlCommand("rules"), { kind: "rules" });
  assert.deepEqual(parseControlCommand("rules: keep every file under 400 lines"), { kind: "add-rule", text: "keep every file under 400 lines" });
  assert.deepEqual(parseControlCommand("forget rule 2"), { kind: "forget-rule", number: 2 });
  const store = new Store(":memory:");
  const ts = new TeamStore(store);
  try {
    assert.ok(ts.addRule("t", "Always run the tests before saying done"));
    assert.equal(ts.addRule("t", "always run the tests before saying it is done"), null, "a repeat is not saved twice");
    assert.ok(ts.addRule("t", "Never touch the payments code"));
    assert.equal(ts.rulesText("t"), "1. Always run the tests before saying done\n2. Never touch the payments code");
    assert.ok(ts.forgetRule("t", ts.rules("t")[0]!.id));
    assert.equal(ts.rulesText("t"), "1. Never touch the payments code");
    assert.equal(ts.rulesText("other"), "");
    assert.match(knowledgeSections({ notes: "", lessons: "", rules: ts.rulesText("t") }), /^## The user's standing rules \(always follow them\)\n1\. Never touch/);
  } finally {
    store.db.close();
  }
});

test("a rule said in Your chat is saved, confirmed, and every answer follows it", async () => {
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", "");
  const ts = new TeamStore(store);
  const prompts: string[] = [];
  const chat = new ProjectChat({
    teamStore: ts,
    team: (id) => store.team(id),
    backlog: async () => "",
    rules: (id) => ts.rulesText(id),
    plannerAdapter: () => ({
      agent: "claude",
      adapter: {
        id: "claude",
        detect: async () => ({ agent: "claude", installed: true }),
        run: async (input) => {
          prompts.push(input.prompt);
          return { exitCode: 0, durationMs: 1, finalText: "Got it." };
        },
      },
    }),
  });
  try {
    await chat.ask(team.id, "From now on, always explain changes in simple words");
    assert.equal(ts.rulesText(team.id), "1. From now on, always explain changes in simple words");
    assert.ok(ts.projectChatMessages(team.id).some((m) => /^Saved as a standing rule: “From now on, always explain changes in simple words”/.test(m.text)));
    assert.match(prompts[0]!, /Your rules \(always follow them\)\n\n1\. From now on, always explain changes in simple words/);
  } finally {
    store.db.close();
  }
});
