import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { addRule } from "../src/core/team/user-rules";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cobble-upgrade-guard-"));
  const db = join(root, "c.sqlite");
  const open = () => new CobbleService(db, undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  const service = open();
  service.store.saveProfile("Owner", "");
  const team = service.store.createTeam("T", "Plan", root);
  service.store.set("activeTeamId", team.id);
  service.store.set(`teamAutoMode:${team.id}`, true);
  const added: string[] = [];
  const wire = (target: CobbleService) => {
    (target as unknown as { planBacklog: () => Promise<{ text: string; source: string }> }).planBacklog = async () => ({ text: "", source: "x" });
    target.trackedWork = async () => [];
    target.addRoadmap = async (_goal, items) => {
      await Promise.resolve();
      const lines = items as string[];
      added.push(...lines);
      return { commit: "test", added: lines } as Awaited<ReturnType<CobbleService["addRoadmap"]>>;
    };
  };
  wire(service);
  const propose = (target: CobbleService, name: string, id = team.id) => target.researchUpgrades(id,
    [`- [ ] ${name} -- done when: tests pass`],
    { text: "Measured locally", sources: ["dataset:local"], confidence: 0.9, createdAt: new Date().toISOString() });
  return { root, service, team, added, open, wire, propose };
}

test("automatic research admissions persist across service restarts, roll over in UTC and isolate teams", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 10, 23, 23, 59) });
  const f = fixture();
  let service = f.service;
  try {
    for (const name of ["Improve labels", "Improve spacing", "Improve search"]) await f.propose(service, name);
    await service.close();
    service = f.open(); f.wire(service);
    await f.propose(service, "Improve navigation");
    assert.equal(f.added.length, 3, "the persisted quota survives restart");
    const other = service.store.createTeam("Other", "Plan", f.root);
    service.store.set("activeTeamId", other.id);
    service.store.set(`teamAutoMode:${other.id}`, true);
    await f.propose(service, "Improve tooltips", other.id);
    assert.equal(f.added.length, 4);
    service.store.set("activeTeamId", f.team.id);
    t.mock.timers.setTime(Date.UTC(2026, 10, 24));
    await f.propose(service, "Improve navigation");
    assert.equal(f.added.length, 5, "UTC midnight starts a new allowance");
  } finally { await service.close(); rmSync(f.root, { recursive: true, force: true }); }
});

test("concurrent admissions share three successful additions; failed and empty additions do not count", async () => {
  const f = fixture();
  try {
    const add = f.service.addRoadmap;
    f.service.addRoadmap = async () => { throw new Error("write failed"); };
    await assert.rejects(f.propose(f.service, "Improve labels"), /write failed/);
    f.service.addRoadmap = async () => ({ commit: "test", added: [] }) as Awaited<ReturnType<CobbleService["addRoadmap"]>>;
    await f.propose(f.service, "Improve labels");
    f.service.addRoadmap = add;
    await Promise.all(Array.from({ length: 8 }, (_, i) => f.propose(f.service, `Improve label ${i}`)));
    assert.equal(f.added.length, 3);
  } finally { await f.service.close(); rmSync(f.root, { recursive: true, force: true }); }
});

test("code scans and research consume the same allowance", async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, "src"));
    writeFileSync(join(f.root, "src", "large.ts"), "export const value = 1;\n".repeat(1601));
    await f.propose(f.service, "Improve labels");
    await f.propose(f.service, "Improve spacing");
    await f.service.scanCodeNow(f.team.id);
    assert.equal(f.added.length, 3);
    assert.match(f.added[2]!, /src\/large.ts/);
    assert.equal(await f.propose(f.service, "Improve navigation"), "");
    assert.equal(f.added.length, 3);
  } finally { await f.service.close(); rmSync(f.root, { recursive: true, force: true }); }
});

test("each risky kind asks without plan mutation even at quota; current protections also apply at manual approval", async () => {
  const f = fixture();
  try {
    for (const name of ["Improve labels", "Improve spacing", "Improve search"]) await f.propose(f.service, name);
    for (const name of ["Upgrade dependencies in package.json", "Disable authentication security settings", "Delete production data", "Deploy the application to production"]) {
      await f.propose(f.service, name);
    }
    const questions = f.service.teamStore.projectChatMessages(f.team.id).filter((m) => m.proposal);
    assert.equal(questions.length, 4);
    assert.ok(questions.every((m) => m.proposal?.status === "open" && /Would you like/.test(m.text)));
    assert.equal(f.added.length, 3);
    const automaticReply = f.service as unknown as {
      actOnProposal(teamId: string, messageId: string, action: "add"): Promise<string>;
    };
    await assert.rejects(automaticReply.actOnProposal(f.team.id, questions[0]!.id, "add"), /Unknown proposal/);
    assert.equal(f.added.length, 3, "automatic proposal replies cannot approve a risky research question");
    addRule(f.service.store.db, f.team.id, "Never change `package.json`.");
    await assert.rejects(f.service.addTeamProposalToBacklog(questions[0]!.id));
    assert.equal(f.added.length, 3);
    await f.propose(f.service, "Refactor package.json");
    assert.equal(f.service.teamStore.projectChatMessages(f.team.id).filter((m) => m.proposal).length, 4);
  } finally { await f.service.close(); rmSync(f.root, { recursive: true, force: true }); }
});

test("a newly active protected path prevents scan additions without consuming research capacity", async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, "src"));
    writeFileSync(join(f.root, "src", "large.ts"), "export const value = 1;\n".repeat(1601));
    const rule = addRule(f.service.store.db, f.team.id, "Never change `src/large.ts`.")!;
    assert.doesNotMatch(await f.service.scanCodeNow(f.team.id), /Auto mode put/);
    assert.equal(f.added.length, 0);
    f.service.store.db.prepare("UPDATE team_user_rules SET active=0 WHERE id=?").run(rule.id);
    await Promise.all([
      f.service.scanCodeNow(f.team.id),
      ...["Improve labels", "Improve spacing", "Improve navigation", "Improve search"].map((name) => f.propose(f.service, name)),
    ]);
    assert.equal(f.added.length, 3, "both sources serialize their additions against one limit");
  } finally { await f.service.close(); rmSync(f.root, { recursive: true, force: true }); }
});

test("explicit research approval adds a permitted risky question while unrelated manual proposals retain their behavior", async () => {
  const f = fixture();
  try {
    await f.propose(f.service, "Upgrade dependencies in package.json");
    const question = f.service.teamStore.projectChatMessages(f.team.id).find((m) => m.proposal)!;
    await f.service.addTeamProposalToBacklog(question.id);
    assert.equal(f.added.length, 1);
    assert.equal(f.service.store.setting(`teamAutomaticUpgrades:${f.team.id}:${new Date().toISOString().slice(0, 10)}`, 0), 0);
    addRule(f.service.store.db, f.team.id, "Never change `labels.ts`.");
    const manual = f.service.teamStore.projectChat(f.team.id, {
      author: "cobble", kind: "proposal", text: "Discuss labels.ts",
      proposal: { goal: "Discuss labels.ts", items: ["- [ ] Discuss labels.ts -- done when: discussion recorded"], status: "open" },
    });
    await f.service.addTeamProposalToBacklog(manual.id);
    assert.equal(f.added.length, 2, "the upgrade gate does not change unrelated manual proposals");
  } finally { await f.service.close(); rmSync(f.root, { recursive: true, force: true }); }
});

test("rules activated while admission reads the plan prevent the write", async () => {
  const f = fixture();
  try {
    let reads = 0;
    (f.service as unknown as { planBacklog: () => Promise<{ text: string; source: string }> }).planBacklog = async () => {
      if (++reads === 2) addRule(f.service.store.db, f.team.id, "Never change `labels.ts`.");
      return { text: "", source: "test" };
    };
    await f.propose(f.service, "Improve labels in labels.ts");
    assert.equal(f.added.length, 0);
    assert.equal(f.service.store.setting(`teamAutomaticUpgrades:${f.team.id}:${new Date().toISOString().slice(0, 10)}`, 0), 0);
  } finally { await f.service.close(); rmSync(f.root, { recursive: true, force: true }); }
});

test("research item start checks current protections and carries research origin to execution", async () => {
  const f = fixture();
  try {
    await f.propose(f.service, "Upgrade dependencies in package.json");
    const question = f.service.teamStore.projectChatMessages(f.team.id).find((m) => m.proposal)!;
    const item = question.proposal!.items![0]!;
    const starts: string[] = [];
    f.service.startTeamRun = async (goal) => {
      starts.push(goal);
      return { id: "test-run" } as Awaited<ReturnType<CobbleService["startTeamRun"]>>;
    };
    const rule = addRule(f.service.store.db, f.team.id, "Never change `package.json`.")!;
    await assert.rejects(f.service.startTeamProposalItem(question.id, item), /Your rules protect/);
    assert.deepEqual(starts, []);
    f.service.store.db.prepare("UPDATE team_user_rules SET active=0 WHERE id=?").run(rule.id);
    await f.service.startTeamProposalItem(question.id, item);
    assert.equal(starts.length, 1);
    assert.match(starts[0]!, /^Proposed by research: /);
  } finally { await f.service.close(); rmSync(f.root, { recursive: true, force: true }); }
});
