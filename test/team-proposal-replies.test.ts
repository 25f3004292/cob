import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterRunInput } from "../src/core/team/adapters";
import { CobbleService } from "../src/core/service";
import {
  parseProposalReply,
  type ProposalReplyAction,
} from "../src/core/team/control-commands";
import type { ChatProposal } from "../src/core/team/types";

test(
  "sendTeamChat routes proposal replies through real control and project chat",
  { timeout: 60_000 },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "cobble-typed-proposals-"));
    const work = join(root, "work");
    mkdirSync(work);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", work, ...args], { encoding: "utf8" });
    git("init", "-q", "-b", "main");
    mkdirSync(join(work, "docs"));
    writeFileSync(join(work, "docs/BACKLOG.md"), "# Backlog\n");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    const calls: AdapterRunInput[] = [];
    const service = new CobbleService(join(root, "service.sqlite"), undefined, {
      teamWorktreeRoot: join(root, "trees"),
      teamAdapters: {
        codex: {
          id: "codex",
          detect: async () => ({ agent: "codex", installed: true }),
          run: async (input) => {
            calls.push(input);
            return {
              exitCode: 0,
              durationMs: 1,
              finalText: "Planner fallback",
            };
          },
        },
      },
    });
    try {
      service.store.saveProfile("Owner", "");
      const team = service.store.createTeam("Team", "Build app", work);
      service.store.set("activeTeamId", team.id);
      service.teamStore.setRole(team.id, "planner", "codex");
      const post = (proposal: ChatProposal) =>
        service.teamStore.projectChat(team.id, {
          author: "cobble",
          kind: "proposal",
          text: proposal.goal,
          proposal,
        });
      const live = {
        id: "live",
        teamId: team.id,
        goal: "Existing work",
        state: "running",
        updatedAt: new Date().toISOString(),
      } as const;
      // Keep run launching deterministic; use real proposal/card persistence and routing.
      const starts: string[] = [];
      (service as any).startTeamRun = async (goal: string) => {
        starts.push(goal);
        return { ...live, id: `started-${starts.length}`, goal };
      };
      for (const runId of [null, live.id]) {
        if (runId) service.teamStore.saveRun(live as any);
        for (const text of ["yes", "add it", "no"]) {
          const before = calls.length;
          const answer = await service.sendTeamChat(runId, text);
          assert.equal(answer.reply?.text, "Planner fallback");
          assert.equal(answer.control, undefined);
          assert.equal(calls.length, before + 1);
          assert.ok(calls.at(-1)?.prompt.includes(text));
        }
        const single = post({ goal: "Build search", status: "open" });
        const started = await service.sendTeamChat(runId, "yes");
        assert.equal(started.control?.text, "Started: Build search");
        assert.equal(started.control?.kind, "message");
        assert.equal(started.needsConfirm, false);
        assert.equal(
          service.teamProjectChat().find((m) => m.id === single.id)?.proposal
            ?.status,
          "started",
        );
        const dismissed = post({
          goal: "Plan",
          status: "open",
          items: ["First"],
        });
        const result = await service.sendTeamChat(runId, "no");
        assert.equal(result.control?.text, "Dismissed: Plan");
        await assert.rejects(
          async () => service.startTeamProposal(dismissed.id),
          /already|dismissed/,
        );
        await assert.rejects(
          service.startTeamProposalItem(dismissed.id, "First"),
          /dismissed/,
        );
        await assert.rejects(
          service.addTeamProposalToBacklog(dismissed.id),
          /already/,
        );
        const rejected = post({ goal: "Build search", status: "open" });
        const added = await service.sendTeamChat(runId, "add it");
        assert.match(
          added.control!.text,
          /without "done when"/,
        );
        assert.equal(
          service.teamProjectChat().find((m) => m.id === rejected.id)?.proposal
            ?.status,
          "open",
        );
        await service.sendTeamChat(runId, "no");
        if (runId) service.teamStore.saveRun({ ...live, state: "done" } as any);
      }
      const item =
        "- [ ] Search \u2014 done when: search results appear in the page";
      const saved = post({ goal: item, status: "open" });
      const answer = await service.sendTeamChat(null, "add it");
      assert.match(answer.control?.text ?? "", /^Added 1 item to the build plan/);
      assert.equal(
        service.teamProjectChat().find((m) => m.id === saved.id)?.proposal
          ?.status,
        "added",
      );
      const backlog = join(
        root,
        "trees",
        `autopilot-${team.id.slice(0, 8)}`,
        "docs/BACKLOG.md",
      );
      assert.ok(readFileSync(backlog, "utf8").includes(item));
      assert.deepEqual(starts, ["Build search", "Build search"]);
    } finally {
      await service.close();
    }
  },
);

test("proposal replies accept only the complete declared phrases", () => {
  const phrases: Record<ProposalReplyAction, string[]> = {
    start: ["yes", "go ahead", "start it", "do it", "build it"],
    add: ["add it", "add it to the backlog", "save it for later"],
    dismiss: ["no", "skip it", "not now"],
  };
  for (const [action, words] of Object.entries(phrases))
    for (const word of words) {
      assert.equal(parseProposalReply(word), action);
      assert.equal(
        parseProposalReply("  " + word.toUpperCase() + "!?  "),
        action,
      );
    }
  for (const text of [
    "",
    "yes please explain",
    "no thanks",
    "please start it",
    "add it tomorrow",
    "I say yes",
    "do it and build that",
    "start",
    "yes\nno",
    "yes,",
  ])
    assert.equal(parseProposalReply(text), null, text);
});

function fixture(proposal: ChatProposal) {
  // Exercise service orchestration and real card methods without constructing CLI adapters.
  const service = Object.create(CobbleService.prototype) as any;
  const message = { id: "p", author: "cobble", kind: "proposal", proposal };
  const calls: unknown[][] = [];
  let selected = "team";
  service.teamId = () => selected;
  service.proposalActions = new Set();
  service.proposalsAdding = new Set();
  service.proposalItemsStarting = new Set();
  service.emit = (...args: unknown[]) => calls.push(args);
  service.teamStore = {
    projectChatMessages: (id: string) => (id === "team" ? [message] : []),
    updateProjectChatProposal: (
      id: string,
      messageId: string,
      next: ChatProposal,
    ) => {
      assert.equal(id, "team");
      assert.equal(messageId, "p");
      message.proposal = next;
      return message;
    },
    projectChat: (...args: unknown[]) => calls.push(args),
  };
  service.addRoadmap = async (...args: unknown[]) => {
    calls.push(args);
    return { added: args[1] };
  };
  service.startTeamRun = async (goal: string) => {
    calls.push(["run", goal]);
    return { id: "run" };
  };
  service.projectChat = {
    startProposal: async (
      id: string,
      mid: string,
      goal: string | undefined,
      start: (goal: string) => Promise<unknown>,
    ) => {
      calls.push(["single", id, mid, goal]);
      const run = await start(message.proposal.goal);
      message.proposal = { ...message.proposal, status: "started" };
      return run;
    },
  };
  return {
    service,
    message,
    calls,
    switchProject: () => {
      selected = "other";
    },
  };
}

test("service shares single and roadmap card start paths", async () => {
  const single = fixture({ goal: "Build search", status: "open" });
  assert.equal(
    await single.service.actOnProposal("team", "p", "start"),
    "Started: Build search",
  );
  assert.deepEqual(single.calls[0], ["single", "team", "p", undefined]);
  await assert.rejects(
    single.service.actOnProposal("team", "p", "start"),
    /already/,
  );
  const roadmap = fixture({
    goal: "Plan",
    status: "open",
    items: ["First", "Second"],
    itemRunIds: { First: "old" },
  });
  assert.equal(
    await roadmap.service.actOnProposal("team", "p", "start"),
    "Started: Second",
  );
  assert.deepEqual(roadmap.message.proposal.itemRunIds, {
    First: "old",
    Second: "run",
  });
  assert.ok(roadmap.calls.some((call) => call[0] === "team"));
});

test("service shares backlog writes, persists dismissal and checks ownership", async () => {
  for (const items of [undefined, ["First", "Second", "Third"]]) {
    const f = fixture({ goal: "Plan", status: "open", items });
    assert.match(
      await f.service.actOnProposal("team", "p", "add"),
      items ? /^Added 3 items to the build plan/ : /^Added 1 item to the build plan/,
    );
    assert.deepEqual(f.calls[0], ["Plan", items ?? ["Plan"]]);
    assert.equal(f.message.proposal.status, "added");
    await assert.rejects(f.service.addTeamProposalToBacklog("p"), /already/);
  }
  const f = fixture({ goal: "Plan", status: "open" });
  await assert.rejects(
    f.service.actOnProposal("other", "p", "dismiss"),
    /Switch back/,
  );
  assert.equal(
    await f.service.actOnProposal("team", "p", "dismiss"),
    "Dismissed: Plan",
  );
  assert.equal(f.message.proposal.status, "dismissed");
  await assert.rejects(
    f.service.actOnProposal("team", "p", "start"),
    /already/,
  );
});

test("concurrent actions cannot duplicate work and failures release locks", async () => {
  const f = fixture({ goal: "Plan", status: "open" });
  let release!: () => void;
  f.service.addRoadmap = () =>
    new Promise<{ added: string[] }>((resolve) => {
      release = () => resolve({ added: ["Plan"] });
    });
  const first = f.service.actOnProposal("team", "p", "add");
  await assert.rejects(f.service.actOnProposal("team", "p", "add"), /already/);
  release();
  await first;
  const retry = fixture({ goal: "Plan", status: "open" });
  retry.service.addRoadmap = async () => {
    throw new Error("busy");
  };
  await assert.rejects(retry.service.actOnProposal("team", "p", "add"), /busy/);
  assert.equal(retry.message.proposal.status, "open");
  retry.service.addRoadmap = async () => ({ added: ["Plan"] });
  assert.match(
    await retry.service.actOnProposal("team", "p", "add"),
    /^Added 1 item to the build plan/,
  );
});
test("single start checks selection again when the card path invokes its starter", async () => {
  const f = fixture({ goal: "Plan", status: "open" });
  f.service.projectChat.startProposal = async (
    _id: string,
    _mid: string,
    _goal: string,
    start: (goal: string) => Promise<unknown>,
  ) => {
    f.switchProject();
    return start("Plan");
  };
  await assert.rejects(
    f.service.actOnProposal("team", "p", "start"),
    /Switch back/,
  );
  assert.equal(f.message.proposal.status, "open");
  assert.equal(f.calls.length, 0);
});

test("asynchronous backlog completion updates the original project only", async () => {
  const f = fixture({ goal: "Plan", status: "open" });
  f.service.addRoadmap = async () => {
    f.switchProject();
    return { added: ["Plan"] };
  };
  assert.match(
    await f.service.actOnProposal("team", "p", "add"),
    /^Added 1 item to the build plan/,
  );
  assert.equal(f.message.proposal.status, "added");
});
test("unknown and exhausted proposals do not launch work", async () => {
  const f = fixture({
    goal: "Plan",
    status: "open",
    items: ["First"],
    itemRunIds: { First: "old" },
  });
  await assert.rejects(
    f.service.actOnProposal("team", "missing", "start"),
    /Unknown/,
  );
  await assert.rejects(
    f.service.actOnProposal("team", "p", "start"),
    /All proposal items/,
  );
  assert.equal(f.calls.length, 0);
});
