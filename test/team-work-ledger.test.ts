import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Store } from "../src/core/store";
import { TeamStore } from "../src/core/team/team-store";
import { CobbleService } from "../src/core/service";
import {
  createRequest,
  linkRequest,
  planItemId,
  planItems,
  requestViews,
  syncPlanItems,
} from "../src/core/team/work-ledger";
import { findSameWork, triageByRules, triageMessage } from "../src/core/team/triage";
import { AnswerCache, matchWork, routeMessage } from "../src/core/team/chat-router";
import { ProjectChat, type TrackedWork } from "../src/core/team/project-chat";
import { RequestChip } from "../src/renderer/team-chat";
import type { TeamRun, TeamTask } from "../src/core/team/types";

const now = "2026-11-21T10:00:00.000Z";
function run(id: string, goal: string, state: TeamRun["state"]): TeamRun {
  return { id, teamId: "t", goal: `Backlog item: ${goal}\n\nThis item comes from docs/BACKLOG.md.`, state, pendingNotes: [], createdAt: now, updatedAt: now } as unknown as TeamRun;
}
function task(id: string, runId: string, title: string, state: string, agent = "codex"): TeamTask {
  return { id, runId, title, state, agent, role: "coder", createdAt: now, updatedAt: now } as unknown as TeamTask;
}
const PEBBLE = "Close floating Pebble — done when: test passes in test/pebble.test.ts";
const SCROLL = "Your chat keeps its place — done when: test passes in test/scroll.test.ts";
const EXPORT = "Clean data export — done when: test passes in test/export.test.ts";
const HEALTH = "Database health check — done when: test passes in test/health.test.ts";

test("the build plan is mirrored with stable ids, states, places, runs and merge commits", () => {
  const store = new Store(":memory:");
  new TeamStore(store);
  const db = store.db;
  const backlog = `# Plan\n- [x] ${EXPORT}\n- [ ] ${PEBBLE}\n- [ ] ${SCROLL}\n- [!] ${HEALTH}\n`;
  const runs = [run("aaaaaaaa-1", EXPORT, "done"), run("bbbbbbbb-2", PEBBLE, "running")];
  const rows = syncPlanItems(db, "t", backlog, runs, new Map([["aaaaaaaa", "c0ffee"]]));
  assert.deepEqual(rows.map((r) => [r.state, r.position]), [["done", 0], ["open", 1], ["open", 2], ["flagged", 3]]);
  assert.equal(rows[0]!.mergedCommit, "c0ffee");
  assert.equal(rows[1]!.runId, "bbbbbbbb-2");
  assert.equal(rows[1]!.id, planItemId("t", `- [ ] ${PEBBLE}`), "the same text always has the same id");
  // A line taken out of the file stays in the record as removed.
  syncPlanItems(db, "t", `- [x] ${EXPORT}\n- [ ] ${PEBBLE}\n`, runs);
  assert.equal(planItems(db, "t").length, 2);
  assert.equal(planItems(db, "t", true).find((i) => i.text === SCROLL)!.state, "removed");
  // Readable with plain SQL.
  const view = db.prepare("SELECT text, state, run_state FROM v_plan_items WHERE team_id='t' ORDER BY position").all();
  assert.equal(view.length, 4);
  store.db.close();
});

test("each request shows where it stands: queued, building, checking, done, in your app, attention", () => {
  const store = new Store(":memory:");
  new TeamStore(store);
  const db = store.db;
  const runs = new Map<string, TeamRun>([
    ["r-build", run("r-build", PEBBLE, "running")],
    ["r-check", run("r-check", SCROLL, "done")],
    ["r-done", run("r-done", EXPORT, "done")],
  ]);
  const tasks: Record<string, TeamTask[]> = {
    "r-build": [task("T1", "r-build", "Add the button", "done"), task("T2", "r-build", "Hide on click", "running", "claude")],
  };
  syncPlanItems(
    db,
    "t",
    `- [ ] Other — done when: x\n- [ ] ${PEBBLE}\n- [ ] ${SCROLL}\n- [x] ${EXPORT}\n- [!] ${HEALTH}\n- [ ] Dark mode — done when: y\n`,
    [...runs.values()],
    new Map([["r-done".slice(0, 8), "c0ffee"]]),
  );
  const ask = (text: string, item?: string, kind: "bug" | "feature" = "bug") => {
    const id = createRequest(db, { teamId: "t", messageId: `m:${text}`, kind, text });
    if (item) linkRequest(db, id, { teamId: "t", itemText: item });
    return id;
  };
  ask("pebble", PEBBLE);
  ask("scroll", SCROLL);
  ask("export", EXPORT);
  ask("health", HEALTH);
  ask("dark", "Dark mode — done when: y", "feature");
  const first = ask("again", PEBBLE);
  const repeat = createRequest(db, { teamId: "t", messageId: "m:repeat", kind: "bug", text: "pebble again" });
  linkRequest(db, repeat, { repeatOf: first });
  const dismissed = createRequest(db, { teamId: "t", messageId: "m:dismissed", kind: "feature", text: "x" });
  linkRequest(db, dismissed, { cardMessageId: "card", dismissed: true });
  createRequest(db, { teamId: "t", messageId: "m:loose", kind: "bug", text: "not linked" });
  const views = (inApp?: (c: string) => boolean) =>
    new Map(
      requestViews(db, "t", { run: (id) => runs.get(id), tasks: (id) => tasks[id] ?? [], ...(inApp ? { inApp } : {}) }).map((v) => [v.messageId, v]),
    );
  const v = views();
  assert.equal(v.get("m:pebble")!.label, "Building · Claude T2");
  assert.match(v.get("m:pebble")!.detail, /Claude is building “Close floating Pebble”: T2 Hide on click \(1 of 2 tasks done\)/);
  assert.equal(v.get("m:scroll")!.label, "Checking");
  assert.equal(v.get("m:export")!.label, "Done · restart to update");
  assert.equal(views((c) => c === "c0ffee").get("m:export")!.label, "In your app");
  assert.equal(v.get("m:health")!.label, "Needs attention");
  assert.equal(v.get("m:dark")!.label, "Queued · #2 in plan", "Other and Dark mode are open, Pebble and Scroll are being worked on");
  assert.equal(v.get("m:repeat")!.label, "Building · Claude T2", "a repeat follows the request it repeats");
  assert.equal(v.get("m:dismissed")!.status, "dismissed");
  assert.equal(v.get("m:loose")!.label, "", "nothing to show until it is suggested or planned");
  const events = db.prepare("SELECT status FROM team_request_events").all() as { status: string }[];
  assert.ok(events.some((e) => e.status === "received") && events.some((e) => e.status === "linked"));
  const html = renderToStaticMarkup(React.createElement(RequestChip, { request: v.get("m:pebble")! }));
  assert.match(html, /class="ui-request ui-request-building"/);
  assert.match(html, /Building · Claude T2/);
  store.db.close();
});

test("messages are sorted on arrival; the local model only helps when rules cannot tell", async () => {
  assert.equal(triageByRules("the chat input is not clearing after I send"), "bug");
  assert.equal(triageByRules("Pebble has no close option, fix it"), "bug");
  assert.equal(triageByRules("can you add a dark mode toggle"), "feature");
  assert.equal(triageByRules("what is the team building right now?"), "question");
  assert.equal(triageByRules("thanks!"), "chat");
  assert.equal(triageByRules("good night cobble"), "chat");
  assert.equal(triageByRules("make the header blue"), "feature");
  assert.equal(triageByRules("the sidebar colour"), null);
  let asked = 0;
  assert.deepEqual(await triageMessage("the sidebar colour", async () => (asked++, "change")), { kind: "change", by: "local model" });
  assert.deepEqual(await triageMessage("thanks", async () => (asked++, "bug")), { kind: "chat", by: "rules" });
  assert.equal(asked, 1, "rules first");
  assert.deepEqual(await triageMessage("the sidebar colour", async () => "nonsense"), { kind: "change", by: "rules" });
});

test("a message is matched to the work it is about, even two items at once", () => {
  const work = [
    { key: "a", text: PEBBLE, state: "open" },
    { key: "b", text: SCROLL, state: "open" },
    { key: "c", text: "Add a close button to the floating Pebble mascot", state: "done" },
    { key: "d", text: EXPORT, state: "done" },
  ];
  assert.equal(findSameWork("pebble floating thing has no close button", work)!.key, "c");
  assert.equal(findSameWork("what about dark mode", work), undefined);
  const both = matchWork("when are you going to fix the chat scroll place and floating pebble close", work).map((m) => m.key);
  assert.ok(both.includes("b") && (both.includes("a") || both.includes("c")), both.join());
});

test("the cheapest route: status from the record, light small talk, full answers, cached repeats", () => {
  const queued = [{ key: "a", text: PEBBLE, state: "open", score: 0.8 }];
  assert.equal(routeMessage("is the pebble close fix done?", "question", queued), "status");
  assert.equal(routeMessage("thanks!", "chat", []), "light");
  assert.equal(routeMessage("is the pebble close fix done? also what is the build plan for next week?", "question", queued), "full", "two questions need the full answer");
  assert.equal(routeMessage("how do I write a for loop in python?", "question", []), "full");
  let t = 0;
  const cache = new AnswerCache(1000, () => t);
  const key = AnswerCache.key("What is the plan?", "f1");
  assert.equal(AnswerCache.key("what is the plan", "f1"), key);
  cache.set(key, "The plan");
  assert.equal(cache.get(key), "The plan");
  assert.equal(cache.get(AnswerCache.key("what is the plan", "f2")), undefined, "a change in the project is a new answer");
  t = 2000;
  assert.equal(cache.get(key), undefined, "old answers expire");
});

function chatFixture(tracked: TrackedWork[], replies: string[]) {
  const store = new Store(":memory:");
  store.saveProfile("Owner", "");
  const team = store.createTeam("T", "Plan", "");
  const ts = new TeamStore(store);
  const prompts: string[] = [];
  const forwards: [string, string | undefined][] = [];
  const created: { kind: string; text: string }[] = [];
  const links: Record<string, unknown>[] = [];
  const priority: string[] = [];
  const chat = new ProjectChat({
    teamStore: ts,
    team: (id) => store.team(id),
    backlog: async () => "",
    trackedWork: async () => tracked,
    forward: (_id, instruction, _message, runId) => forwards.push([instruction, runId]),
    ledger: {
      create: (_id, _m, kind, text) => (created.push({ kind, text }), `req${created.length}`),
      link: (id, link) => links.push({ id, ...link }),
    },
    addPriority: async (_id, messageId) => (priority.push(messageId), "Added the fix to the front of the build plan."),
    plannerAdapter: () => ({
      agent: "claude",
      adapter: {
        id: "claude",
        detect: async () => ({ agent: "claude", installed: true }),
        run: async (input) => {
          prompts.push(input.prompt);
          return { exitCode: 0, durationMs: 1, finalText: replies.shift() ?? "OK." };
        },
      },
    }),
  });
  return { store, ts, team, chat, prompts, forwards, created, links, priority };
}

const building: TrackedWork = {
  key: "task:r1:T10",
  text: "Add a close button to the floating Pebble mascot",
  state: "running",
  runId: "r1",
  status: "building",
  detail: "Codex is working on T10 “Add a close button to the floating Pebble mascot”.",
  itemText: EXPORT,
};

test("a short question about known work is answered from the record, with no AI call", async () => {
  const f = chatFixture([building], []);
  try {
    const { reply } = await f.chat.ask(f.team.id, "is the pebble close button done yet?");
    assert.equal(reply.text, building.detail);
    assert.equal(f.prompts.length, 0);
    assert.deepEqual(f.forwards, [], "a question is not a note for the team");
  } finally {
    f.store.db.close();
  }
});

test("a report about work in progress reaches that run, is recorded, and is not planned twice", async () => {
  const f = chatFixture([building], [
    "Codex is on it.\n```cobble-roadmap\n- [ ] Add a close button to the floating Pebble — done when: test passes in test/p.test.ts\n```",
  ]);
  try {
    const answer = await f.chat.ask(f.team.id, "the floating pebble close button should also hide it on the mini chat, it is broken there");
    assert.equal(f.forwards.length, 1);
    assert.equal(f.forwards[0]![1], "r1", "sent to the run building it");
    assert.match(f.prompts[0]!, /Already in the work — do not propose it again; tell the user where it stands: Codex is working on T10/);
    assert.equal(answer.proposal, undefined, "the same work is not proposed again");
    assert.deepEqual(f.created, [{ kind: "bug", text: "the floating pebble close button should also hide it on the mini chat, it is broken there" }]);
    assert.deepEqual(f.links[0], { id: "req1", teamId: f.team.id, itemText: EXPORT, note: "same as work already in the plan" });
    assert.match(f.ts.projectChatMessages(f.team.id).at(-1)!.text, /^Sent your note to the team building “Clean data export”/);
  } finally {
    f.store.db.close();
  }
});

test("a new bug becomes a priority fix linked to your message; a finished one reported again counts as new", async () => {
  const f = chatFixture(
    [{ ...building, status: "in_app", state: "done", detail: "“Close Pebble” is done and in the app you are running." }],
    [
      "I'll fix that.\n```cobble-roadmap\n- [ ] Settings page saves the theme — done when: test passes in test/theme.test.ts\n```",
      "Sorry, fixing again.\n```cobble-roadmap\npriority: now\n- [ ] Pebble close works on the mini chat — done when: test passes in test/pebble-mini.test.ts\n```",
    ],
  );
  try {
    const first = await f.chat.ask(f.team.id, "the settings page is broken, the theme does not save");
    assert.equal(first.proposal!.proposal!.priority, true, "a bug's fix goes first even when the model forgot to say so");
    assert.deepEqual(f.priority, [first.proposal!.id]);
    assert.ok(f.links.some((l) => l.cardMessageId === first.proposal!.id && l.priority === true));
    await f.chat.ask(f.team.id, "the floating pebble close button is still broken");
    assert.match(f.prompts[1]!, /This was finished: “Close Pebble” is done[\s\S]*If they say it is still a problem, treat it as a new bug/);
    assert.equal(f.forwards.length, 0);
  } finally {
    f.store.db.close();
  }
});

test("small talk gets a short prompt; a repeated question with nothing changed is answered once", async () => {
  const f = chatFixture([], ["You're welcome!", "We use SQLite.", "unused"]);
  try {
    await f.chat.ask(f.team.id, "thanks!");
    assert.ok(f.prompts[0]!.length < 1500, `light prompt is short (${f.prompts[0]!.length})`);
    assert.doesNotMatch(f.prompts[0]!, /Build plan/);
    const a = await f.chat.ask(f.team.id, "what database do we use?");
    const b = await f.chat.ask(f.team.id, "What database do we use");
    assert.equal(b.reply.text, a.reply.text);
    assert.equal(f.prompts.length, 2, "the repeat came from the cache");
  } finally {
    f.store.db.close();
  }
});

test("the service tracks plan items and tasks, and your request follows its card into the plan", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-ledger-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    let backlog = `- [ ] ${EXPORT}\n`;
    (service as unknown as { planBacklog: () => Promise<{ text: string }> }).planBacklog = async () => ({ text: backlog });
    service.teamStore.saveRun({ ...run("r1", EXPORT, "running"), teamId: team.id });
    service.teamStore.saveTask(task("T10", "r1", "Add a close button to the floating Pebble mascot", "running"));
    const work = await service.trackedWork(team.id);
    assert.ok(work.some((w) => w.key === "task:r1:T10" && w.runId === "r1" && w.itemText === EXPORT && /Codex is working on T10/.test(w.detail)));
    // A card added to the plan links the request; the chip then shows its place.
    const user = service.teamStore.projectChat(team.id, { author: "user", kind: "message", text: "dark mode please" });
    const card = service.teamStore.projectChat(team.id, { author: "agent", kind: "proposal", text: "x", proposal: { goal: "x", items: ["- [ ] Dark mode — done when: test passes in test/dark.test.ts"], status: "open" } });
    const requestId = createRequest(service.store.db, { teamId: team.id, messageId: user.id, kind: "feature", text: "dark mode please" });
    linkRequest(service.store.db, requestId, { cardMessageId: card.id });
    (service as unknown as { addRoadmap: (...a: unknown[]) => Promise<object> }).addRoadmap = async (_g, items) => {
      backlog += `${(items as string[])[0]}\n`;
      return { commit: "c", added: items };
    };
    await (service as unknown as { addTeamProposal: (id: string) => Promise<unknown> }).addTeamProposal(card.id);
    const chips = await service.teamRequests(team.id);
    const chip = chips.find((c) => c.messageId === user.id)!;
    assert.equal(chip.label, "Queued · #1 in plan", "the export is being built, so dark mode is next");
    assert.equal(
      (service.store.db.prepare("SELECT item_text FROM v_requests WHERE id=?").get(requestId) as { item_text: string }).item_text,
      "Dark mode — done when: test passes in test/dark.test.ts",
    );
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
