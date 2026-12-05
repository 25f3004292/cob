/**
 * CobbleService methods: research. Attached to CobbleService's
 * prototype in service.ts, so callers use them as before.
 */
import { codeScanText, refactorItems, scanCode } from "./research/code-scan";
import { queueFindingRechecks, isCurrentFinding, isCurrentResearchRecord } from "./research/freshness";
import { pickResearchItems, researchItem, MAX_OPEN_RESEARCH_ITEMS, RESEARCH_ITEM_PREFIX } from "./research/proposals";
import { scoutDue, scoutPrompt, parseScoutReply } from "./research/scout";
import { gatherScoutContext, validScoutEnvelope } from "./research/scout-context";
import { cleanText } from "./team/clean-data";
import { researchPage, setResearchFindingPinned, dismissResearchFinding, linkResearchFindingPlanItem } from "./research/page";
import type { ResearchPageState } from "../shared/types";
import { evaluateUpgrade, DEFAULT_DAILY_UPGRADE_LIMIT } from "./research/upgrade-guardrails";
import { activeRules } from "./team/user-rules";
import { redactSecrets } from "./team/project-memory";
import { tryTwoWays, twoApproaches, type Approach, type BuildResult, type TwoWaysDeps, type TwoWaysOutcome, type TwoWaysRecord } from "./team/two-ways";
import { addTopic, findings, saveFinding, setTopicStatus, topics } from "./research/topics";
import { budgetLeft, researchRound, RESEARCH_DEFAULTS } from "./research/loop";
import { syncSource } from "./data-sources/intake";
import { startPushServer } from "./data-sources/push";
import { addRows } from "./data-sources/datasets";
import { setSourceStatus } from "./data-sources/registry";
import { addSource, listSources } from "./data-sources/registry";
import { datasets } from "./data-sources/datasets";
import { parseFactQuestion, type FactQuestion } from "./team/facts";
import { answerDataQuestion, type DataAnswer } from "./data-query";
import { AUTO_CHECK } from "./team/smart-check";
import { planItems, planItemId, planItemText } from "./team/work-ledger";
import { factAnswer } from "./team/facts";
import { openBacklogItems } from "./team/autopilot";
import { dirname } from "node:path";
import { requiredText } from "./plan";
import { AUTOPILOT_BRANCH } from "./team/autopilot";
import { type TeamAgentId } from "./team/types";
import type { Team } from "../shared/types";
import type { CobbleService } from "./service";
import { AGENT_NAMES } from "./service";

export interface ResearchMethods {
  researchTeamId(this: CobbleService, projectId: string): string;
  researchPage(this: CobbleService, projectId: string): ResearchPageState;
  setResearchFindingPinned(this: CobbleService, projectId: string, findingId: string, pinned: boolean): ResearchPageState;
  dismissResearchFinding(this: CobbleService, projectId: string, findingId: string): ResearchPageState;
  /** A question about the team's own records, answered with one safe query. */
  dataQuestion(this: CobbleService, text: string, teamId?: string): Promise<DataAnswer | null>;
  /** New data raises a research topic about what it shows. */
  dataTopic(this: CobbleService, teamId: string, dataset: string): void;
  /** Brings data in from one source (by its number) or from all of them. */
  syncData(this: CobbleService, teamId?: string, number?: number): Promise<string>;
  /** Sources set to refresh every N minutes are synced when they are due. */
  syncDueSources(this: CobbleService, teamId?: string, now?: number): Promise<number>;
  /** Rows a data collector pushed (or a file added from the command line) for a named source. */
  receiveData(this: CobbleService, teamId: string, sourceName: string, rows: Record<string, unknown>[], ref?: string): { added: number; duplicates: number };
  /** Starts the push endpoint for data collectors (needs COBBLE_PUSH_TOKEN). */
  startDataPush(this: CobbleService, opts?: { token?: string; port?: number }): Promise<number | null>;
  stopDataPush(this: CobbleService): void;
  researchMode(this: CobbleService, teamId?: string): boolean;
  /** "Keep researching on/off": the researcher works through the topics while the team builds. */
  setResearchMode(this: CobbleService, teamId: string, on: boolean): string;
  researchBudget(this: CobbleService, teamId?: string): number;
  /** Every project has a researcher: the cheapest capable agent installed. */
  ensureResearcher(this: CobbleService, teamId?: string): void;
  /** One research round when keep researching is on, the budget allows and nothing else is researching. */
  researchTick(this: CobbleService, teamId?: string): Promise<string | null>;
  /**
   * Findings become upgrades: in auto mode the suggestion goes into the plan
   * by itself; otherwise it is offered in Your chat. Returns a short note.
   */
  researchUpgrades(this: CobbleService, teamId: string, proposals: readonly string[], finding?: { id?: string; proposals?: string[]; text: string; sources: string[]; confidence: number; createdAt: string }): Promise<string>;
  checkUpgradeProposalRules(this: CobbleService, teamId: string, goal: string, items?: readonly string[]): void;
  /** Proposals tried two ways, newest first. */
  twoWaysRecords(this: CobbleService, teamId?: string): TwoWaysRecord[];
  /**
   * Try two ways: builds both approaches of a proposal as separate runs on
   * their own branches, with the same automatic checks, keeps the better by
   * its numbers and records the other. Only in auto mode, within the daily
   * upgrade limit, and while Pilot is not running (its runs come first).
   */
  tryTwoWays(this: CobbleService, teamId: string, item: string, overrides?: Partial<TwoWaysDeps>): Promise<TwoWaysOutcome>;
  /** Keep the quota check and successful plan write together for both sources. */
  admitAutomaticUpgrades(this: CobbleService, teamId: string, source: string, items: readonly string[], onAdded?: (item: string, added: string[]) => Promise<void> | void): Promise<number>;
  /** The plain code scan: its summary, topics for the worst findings, and refactor items in auto mode. */
  scanCodeNow(this: CobbleService, teamId?: string): Promise<string>;
  findingsText(this: CobbleService, teamId?: string): string;
  /** An instant answer (no AI) for questions like "who is the planner?". */
  answerFact(this: CobbleService, teamId: string, question: FactQuestion): Promise<string>;
  /** The instant answer to a plain question, or null when it is not one. */
  teamFact(this: CobbleService, text: string, teamId?: string): Promise<string | null>;
  /** Link only this adoption's accepted items, after the work record exists. */
  recordResearchAdoption(this: CobbleService, teamId: string, requested: readonly string[], added: readonly string[], sources?: Record<string, string>): Promise<void>;
}

export const researchMethods: ResearchMethods = {

  // ------------------------------------------------------------ Agent Team

  researchTeamId(this: CobbleService, projectId: string): string {
    return this.store.team(requiredText(projectId, "Project", 100)).id;
  },

  researchPage(this: CobbleService, projectId: string): ResearchPageState {
    return researchPage(this.store.db, this.researchTeamId(projectId));
  },

  setResearchFindingPinned(this: CobbleService, projectId: string, findingId: string, pinned: boolean): ResearchPageState {
    return setResearchFindingPinned(this.store.db, this.researchTeamId(projectId), findingId, pinned);
  },

  dismissResearchFinding(this: CobbleService, projectId: string, findingId: string): ResearchPageState {
    return dismissResearchFinding(this.store.db, this.researchTeamId(projectId), findingId);
  },

  /** A question about the team's own records, answered with one safe query. */
  async dataQuestion(this: CobbleService, text: string, teamId: string = this.teamId()): Promise<DataAnswer | null> {
    const planner = this.memberPlannerAdapter(teamId);
    if (!planner) return null;
    const team = this.store.team(teamId);
    return answerDataQuestion(this.store.db, teamId, String(text ?? "").slice(0, 500), async (prompt) => {
      const reply = await planner.run({ cwd: team?.workspace || dirname(this.databaseFile || "."), prompt, readOnly: true, network: false, timeoutMs: 120_000 });
      return reply.finalText;
    });
  },

  /** New data raises a research topic about what it shows. */
  dataTopic(this: CobbleService, teamId: string, dataset: string): void {
    try {
      addTopic(this.store.db, teamId, { question: `What does the ${dataset} data show that could improve this project?`, why: `New data arrived in ${dataset}`, origin: "data" });
    } catch {
      /* Research topics are optional. */
    }
  },

  /** Brings data in from one source (by its number) or from all of them. */
  async syncData(this: CobbleService, teamId: string = this.teamId(), number?: number): Promise<string> {
    const all = listSources(this.store.db, teamId);
    const chosen = number ? all.slice(number - 1, number) : all.filter((s) => s.kind !== "manual");
    if (!chosen.length) return number ? `There is no data source ${number}.` : "No data sources to sync yet.";
    const cwd = this.store.team(teamId)?.workspace || dirname(this.databaseFile || ".");
    const lines: string[] = [];
    for (const source of chosen) {
      try {
        const r = await syncSource(this.store.db, teamId, source, { cwd });
        lines.push(`${source.name}: ${r.added} new row${r.added === 1 ? "" : "s"}${r.duplicates ? `, ${r.duplicates} already there` : ""} (${r.note})`);
      } catch (error) {
        lines.push(`${source.name}: could not sync (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    this.emit("team", null);
    return lines.join("\n");
  },

  /** Sources set to refresh every N minutes are synced when they are due. */
  async syncDueSources(this: CobbleService, teamId: string = this.teamId(), now: number = Date.now()): Promise<number> {
    if (this.syncing) return 0;
    const due = listSources(this.store.db, teamId).filter(
      (s) => s.kind !== "manual" && s.settings.everyMinutes && s.status !== "syncing" && (!s.lastSyncAt || now - Date.parse(s.lastSyncAt) >= s.settings.everyMinutes * 60_000),
    );
    if (!due.length) return 0;
    this.syncing = true;
    try {
      const cwd = this.store.team(teamId)?.workspace || dirname(this.databaseFile || ".");
      for (const source of due) await syncSource(this.store.db, teamId, source, { cwd }).catch(() => undefined);
      this.emit("team", null);
      return due.length;
    } finally {
      this.syncing = false;
    }
  },

  /** Rows a data collector pushed (or a file added from the command line) for a named source. */
  receiveData(this: CobbleService, teamId: string, sourceName: string, rows: Record<string, unknown>[], ref: string = "push"): { added: number; duplicates: number } {
    const name = sourceName.trim().slice(0, 60);
    const source = listSources(this.store.db, teamId).find((s) => s.name.toLowerCase() === name.toLowerCase()) ?? addSource(this.store.db, teamId, name, "manual", {});
    const first = !datasets(this.store.db, teamId).some((d) => d.name === source.name);
    const r = addRows(this.store.db, teamId, { dataset: source.name, sourceId: source.id, rows, sourceRef: ref });
    setSourceStatus(this.store.db, source.id, "ok");
    if (first && r.added) this.dataTopic(teamId, source.name);
    this.emit("team", null);
    return { added: r.added, duplicates: r.duplicates };
  },

  /** Starts the push endpoint for data collectors (needs COBBLE_PUSH_TOKEN). */
  async startDataPush(this: CobbleService, opts: { token?: string; port?: number } = {}): Promise<number | null> {
    const token = opts.token ?? process.env.COBBLE_PUSH_TOKEN ?? "";
    if (!token || this.pushServer) return null;
    const { server, port } = await startPushServer(
      { receive: (name, rows) => this.receiveData(this.teamId(), name, rows, "push") },
      { token, port: opts.port ?? Number(process.env.COBBLE_PUSH_PORT || 7391) },
    );
    this.pushServer = server;
    return port;
  },

  stopDataPush(this: CobbleService): void {
    this.pushServer?.close();
    this.pushServer = undefined;
  },

  researchMode(this: CobbleService, teamId: string = this.teamId()): boolean {
    return this.store.setting<boolean>(`teamResearchMode:${teamId}`, false) === true;
  },

  /** "Keep researching on/off": the researcher works through the topics while the team builds. */
  setResearchMode(this: CobbleService, teamId: string, on: boolean): string {
    this.store.set(`teamResearchMode:${teamId}`, on);
    if (!on) return "Stopped researching. Topics and findings are kept.";
    this.ensureResearcher(teamId);
    const priority = this.teamStore.sessionBrief(teamId)?.priority;
    if (priority)
      try {
        addTopic(this.store.db, teamId, { question: `What would most help with this goal: ${priority.slice(0, 300)}`, why: "The session brief's priority", origin: "brief" });
      } catch {
        /* A brief that is too short adds no topic. */
      }
    this.emit("team", null);
    return `Keep researching is on. The researcher works through the research topics (${topics(this.store.db, teamId).length} now), up to ${this.researchBudget(teamId)} rounds a day, and pauses when its agent is at its limit.`;
  },

  researchBudget(this: CobbleService, teamId: string = this.teamId()): number {
    return this.store.setting<number>(`teamResearchBudget:${teamId}`, RESEARCH_DEFAULTS.roundsPerDay);
  },

  /** Every project has a researcher: the cheapest capable agent installed. */
  ensureResearcher(this: CobbleService, teamId: string = this.teamId()): void {
    if (this.teamStore.members(teamId).some((m) => m.role === "researcher")) return;
    const installed = new Set((this.lastDetection ?? []).filter((d) => d.installed).map((d) => d.agent));
    const used = new Set(this.teamStore.members(teamId).map((m) => m.agent));
    const agent = (["gemini", "codex", "claude", "free"] as TeamAgentId[]).find((a) => installed.has(a) || (!this.lastDetection && used.has(a)));
    if (!agent) return;
    try {
      this.teamStore.addMember(teamId, { name: "researcher1", role: "researcher", agent });
    } catch {
      /* A member with that name already exists. */
    }
  },

  /** One research round when keep researching is on, the budget allows and nothing else is researching. */
  async researchTick(this: CobbleService, teamId: string = this.teamId()): Promise<string | null> {
    if (!this.researchMode(teamId) || this.researching) return null;
    const key = `teamResearchRounds:${teamId}`;
    const budget = budgetLeft(this.store.setting<{ day: string; rounds: number } | null>(key, null), this.researchBudget(teamId));
    if (!budget.left) return null;
    this.ensureResearcher(teamId);
    const member = this.teamStore.members(teamId).find((m) => m.role === "researcher");
    const agent = member?.agent;
    if (!agent || this.limits.status(agent).stopped) return null;
    const adapter = this.teamAdapters[agent];
    queueFindingRechecks(this.store.db, teamId);
    const scoutKey = `teamInnovationScoutLastSuccess:${teamId}`;
    const open = topics(this.store.db, teamId).filter((t) => t.status === "open");
    const openTopics = open.length > 0;
    // Rechecks of stale findings come first, so old evidence is never left standing;
    // otherwise the weekly scout takes the round when it is due.
    const asked = new Set(findings(this.store.db, teamId).map((f) => f.topicId));
    const recheckWaiting = open.some((t) => asked.has(t.id));
    const due = scoutDue(this.store.setting<string | null>(scoutKey, null)) && !recheckWaiting;
    if (!adapter || (!due && !openTopics)) return null;
    this.researching = true;
    this.store.set(key, { day: budget.day, rounds: budget.rounds + 1 });
    try {
      const team = this.store.team(teamId);
      if (due) {
        const backlog = (await this.planBacklog(teamId)).text;
        const context = await gatherScoutContext(this.store, teamId, team?.workspace, backlog, await this.trackedWork(teamId));
        const reply = await adapter.run({
          cwd: team?.workspace || dirname(this.databaseFile || "."),
          prompt: scoutPrompt(context),
          readOnly: true,
          network: true,
          timeoutMs: RESEARCH_DEFAULTS.timeoutMs,
        });
        if (reply.exitCode !== 0 || reply.rateLimited || reply.authRequired || reply.timedOut) {
          const why = reply.rateLimited
            ? `${AGENT_NAMES[agent] ?? agent} is at its usage limit`
            : reply.authRequired
              ? `${AGENT_NAMES[agent] ?? agent} needs you to sign in`
              : reply.timedOut
                ? `${AGENT_NAMES[agent] ?? agent} took too long`
                : `${AGENT_NAMES[agent] ?? agent} stopped with code ${reply.exitCode}${reply.finalText?.trim() ? ` (${reply.finalText.trim().split(/\r?\n/).pop()!.slice(0, 160)})` : ""}`;
          throw new Error(`The project comparison could not finish: ${why}. It will be tried again`);
        }
        if (!validScoutEnvelope(reply.finalText))
          throw new Error("The project comparison did not return a valid result. It will be tried again.");
        const proposals = parseScoutReply(reply.finalText, context);
        const room = Math.max(0, MAX_OPEN_RESEARCH_ITEMS - openBacklogItems(backlog).filter((i) => i.text.startsWith(RESEARCH_ITEM_PREFIX)).length);
        const auto = this.store.setting<boolean>(`teamAutoMode:${teamId}`, false) === true;
        const topic = proposals.length ? addTopic(this.store.db, teamId, {
          question: "Which improvements from similar open-source projects would help this project?",
          origin: "research",
        }).topic : null;
        for (const [index, proposal] of proposals.entries()) {
          const finding = saveFinding(this.store.db, teamId, { topicId: topic!.id, ...proposal, proposals: [proposal.text] });
          if (index < Math.min(room, auto ? 1 : room))
            await this.researchUpgrades(teamId, [proposal.text.replace(/\s+\u2014\s+done when:/i, " -- done when:")], finding);
        }
        if (topic) setTopicStatus(this.store.db, topic.id, "done");
        const text = `Research: project comparison finished with ${proposals.length} suggested improvement${proposals.length === 1 ? "" : "s"}.`;
        this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text });
        this.store.set(scoutKey, new Date().toISOString());
        this.emit("team", null);
        return text;
      }
      const result = await researchRound(this.store.db, teamId, {
        researcher: { agent, adapter },
        cwd: team?.workspace || dirname(this.databaseFile || "."),
        context: async (topic) =>
          [
            `Build plan:\n${await this.buildPlanText(teamId).catch(() => "")}`,
            this.teamStore.sessionBrief(teamId)?.priority ? `Priority: ${this.teamStore.sessionBrief(teamId)!.priority}` : "",
            this.teamStore.datasetsSummary(teamId) ? `Data:\n${this.teamStore.datasetsSummary(teamId)}` : "",
            `Related records:\n${this.teamStore
              .search(teamId, topic.question, 8)
              .filter((h) => isCurrentResearchRecord(this.store.db, teamId, h))
              .map((h) => `- ${h.kind === "doc" || h.kind === "code" ? h.ref : h.kind}: ${h.text.slice(0, 300)}`)
              .join("\n")}`,
          ]
            .filter(Boolean)
            .join("\n\n"),
      });
      if (!result) return null;
      // The round format attaches all suggestions to its first finding, even when
      // several findings exist. That is not a causal association.
      const first = result.findings[0];
      const source = result.findings.length === 1 ? first : first && { ...first, id: undefined };
      const upgrades = await this.researchUpgrades(teamId, result.proposals, source).catch(() => "");
      const text = result.nothingNew
        ? `Research: nothing new on \u201c${result.topic.question.slice(0, 100)}\u201d.`
        : `Research on \u201c${result.topic.question.slice(0, 100)}\u201d: ${result.findings.length} finding${result.findings.length === 1 ? "" : "s"} (say \u201cfindings\u201d to read them)${result.proposals.length ? `, ${result.proposals.length} suggested improvement${result.proposals.length === 1 ? "" : "s"}` : ""}${result.newTopics ? `, ${result.newTopics} new topic${result.newTopics === 1 ? "" : "s"}` : ""}.`;
      this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text: upgrades ? `${text} ${upgrades}` : text });
      this.emit("team", null);
      return text;
    } catch (error) {
      // A failed round says why in Your chat (once in a row), never silently.
      const text = `Research round failed: ${cleanText(error instanceof Error ? error.message : String(error)).replace(/\.+$/, "")}. The topic stays queued.`;
      if (this.teamStore.projectChatMessages(teamId).at(-1)?.text !== text) {
        this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text });
        this.emit("team", null);
      }
      return null;
    } finally {
      this.researching = false;
    }
  },

  /**
   * Findings become upgrades: in auto mode the suggestion goes into the plan
   * by itself; otherwise it is offered in Your chat. Returns a short note.
   */
  async researchUpgrades(this: CobbleService, teamId: string, proposals: readonly string[], finding?: { id?: string; proposals?: string[]; text: string; sources: string[]; confidence: number; createdAt: string }): Promise<string> {
    if (!proposals.length || !finding || !isCurrentFinding(finding)) return "";
    const { text } = await this.planBacklog(teamId);
    let items = pickResearchItems(proposals, {
      openItems: openBacklogItems(text).map((i) => i.text),
      planned: (await this.trackedWork(teamId).catch(() => [])).filter((w) => w.status !== "dismissed"),
      ...(finding ? { finding } : {}),
    });
    if (!items.length) return "";
    // An idea tried before and undone (or failed) is not proposed again.
    items = items.filter((item) => !this.teamStore.upgrades.tried(teamId, item));
    if (!items.length) return "";
    for (const item of items) this.teamStore.upgrades.proposal(teamId, item, finding?.text ?? "Suggested by research", finding?.sources ?? []);
    const researchFindingIds: Record<string, string> = {};
    // Only the supplied persisted finding can establish provenance. Older callers
    // without an ID, and ambiguous multi-finding rounds, remain unlinked.
    const persistedFinding = finding.id ? findings(this.store.db, teamId, -1).find((row) => row.id === finding.id) : undefined;
    if (persistedFinding) for (const proposal of proposals) {
      if (!persistedFinding.proposals.includes(proposal)) continue;
      const item = researchItem(proposal, finding);
      if (item && items.includes(item)) researchFindingIds[item] = persistedFinding.id;
    }
    const auto = this.store.setting<boolean>(`teamAutoMode:${teamId}`, false) === true;
    if (auto) {
      const added = await this.admitAutomaticUpgrades(teamId, "Proposed by research", items.slice(0, 1), async (item, addedItems) => {
        this.teamStore.upgrades.planned(teamId, item);
        await this.recordResearchAdoption(teamId, [item], addedItems, researchFindingIds).catch(() => {});
      });
      this.emit("team", null);
      return added ? "Auto mode put its suggestion into the build plan." : "";
    }
    this.teamStore.projectChat(teamId, {
      author: "agent",
      role: "researcher",
      kind: "proposal",
      text: items.join("\n"),
      proposal: { goal: items.join("\n"), items, status: "open", researchFindingIds },
    });
    this.emit("team", null);
    return "Its suggestion is below: add it to the plan, or dismiss it.";
  },

  checkUpgradeProposalRules(this: CobbleService, teamId: string, goal: string, items: readonly string[] = []): void {
    for (const text of [goal, ...items]) {
      const decision = evaluateUpgrade({ text, rules: activeRules(this.store.db, teamId).map((rule) => rule.text), usedToday: 0 });
      if (decision.kind === "blocked") throw new Error(redactSecrets(decision.reason));
    }
  },

  /** Proposals tried two ways, newest first. */
  twoWaysRecords(this: CobbleService, teamId: string = this.teamId()): TwoWaysRecord[] {
    return this.store.setting<TwoWaysRecord[]>(`teamTwoWays:${teamId}`, []) ?? [];
  },

  /**
   * Try two ways: builds both approaches of a proposal as separate runs on
   * their own branches, with the same automatic checks, keeps the better by
   * its numbers and records the other. Only in auto mode, within the daily
   * upgrade limit, and while Pilot is not running (its runs come first).
   */
  async tryTwoWays(this: CobbleService, teamId: string, item: string, overrides: Partial<TwoWaysDeps> = {}): Promise<TwoWaysOutcome> {
    if (!twoApproaches(item)) return { status: "skipped" };
    if (!overrides.build && this.autopilotStatus(teamId).active) return { status: "skipped" };
    const day = new Date().toISOString().slice(0, 10);
    const key = `teamAutomaticUpgrades:${teamId}:${day}`;
    const goalFor = (a: Approach) => `${item}

Build it this way (approach ${a.label}): ${a.text}`;
    const deps: TwoWaysDeps = {
      autoMode: () => this.store.setting<boolean>(`teamAutoMode:${teamId}`, false) === true,
      allowance: () => Math.max(0, DEFAULT_DAILY_UPGRADE_LIMIT - (this.store.setting<number>(key, 0) ?? 0)),
      use: () => this.store.set(key, (this.store.setting<number>(key, 0) ?? 0) + 1),
      build: async (approach): Promise<BuildResult> => {
        const run = await this.startTeamRun(`Backlog item: ${goalFor(approach)}`, undefined, undefined, { baseRef: AUTOPILOT_BRANCH, checkCommand: AUTO_CHECK });
        const started = Date.now();
        let current = this.teamStore.run(run.id)!;
        while (!["done", "failed", "stopped"].includes(current.state) && Date.now() - started < 4 * 3_600_000) {
          await new Promise((r) => setTimeout(r, 15_000));
          current = this.teamStore.run(run.id)!;
        }
        const tasks = this.teamStore.tasks(run.id);
        const failing = tasks.filter((t) => t.check && !t.check.passed).length;
        return {
          approach,
          branch: current.runBranch ?? `team/${run.id.slice(0, 8)}`,
          passed: current.state === "done" && failing === 0,
          measurement: { metrics: [{ key: "tests.failing", value: failing, unit: "count" }], context: "Automatic checks of each task" },
          ...(current.state !== "done" ? { detail: `the run ${current.state}` } : {}),
        };
      },
      merge: async (result) => {
        const added = await this.addRoadmap("Tried two ways", [item]).catch(() => ({ added: [] as string[] }));
        const runId = this.teamStore.runs(teamId).find((r) => r.runBranch === result.branch)?.id;
        if (!runId) throw new Error("The kept run is gone");
        const done = (await this.completeAutopilotRun(runId, { item: added.added[0] ?? item })) as { commit?: string };
        return done?.commit ?? result.branch;
      },
      record: (entry) => this.store.set(`teamTwoWays:${teamId}`, [entry, ...this.twoWaysRecords(teamId)].slice(0, 30)),
      announce: (text) => {
        this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text });
        this.emit("team", null);
      },
      ...overrides,
    };
    return tryTwoWays(item, deps);
  },

  /** Keep the quota check and successful plan write together for both sources. */
  async admitAutomaticUpgrades(this: CobbleService, teamId: string, source: string, items: readonly string[], onAdded?: (item: string, added: string[]) => Promise<void> | void): Promise<number> {
    const previous = this.upgradeAdmissions.get(teamId) ?? Promise.resolve();
    const admission = previous.catch(() => {}).then(async () => {
      let added = 0;
      for (const raw of items) {
        const item = redactSecrets(raw);
        const day = new Date().toISOString().slice(0, 10);
        const key = `teamAutomaticUpgrades:${teamId}:${day}`;
        const usedToday = this.store.setting<number>(key, 0);
        const decision = evaluateUpgrade({ text: item, rules: activeRules(this.store.db, teamId).map((rule) => rule.text), usedToday });
        if (decision.kind === "blocked") continue;
        if (decision.kind === "ask") {
          this.teamStore.projectChat(teamId, {
            author: "agent", role: "researcher", kind: "proposal",
            text: redactSecrets(`${decision.reason} Would you like to add this change to the plan?\n${item}`),
            proposal: { goal: item, items: [item], status: "open" },
          });
          continue;
        }
        const { text } = await this.planBacklog(teamId);
        const eligible = pickResearchItems([item], {
          openItems: openBacklogItems(text).map((entry) => entry.text),
          planned: (await this.trackedWork(teamId).catch(() => [])).filter((work) => work.status !== "dismissed"),
        });
        if (!eligible.length) continue;
        // addRoadmap writes to the selected project; never redirect another team's admission.
        if (this.teamId() !== teamId) continue;
        // Rules may change while the plan and tracked work are being read.
        const current = evaluateUpgrade({ text: item, rules: activeRules(this.store.db, teamId).map((rule) => rule.text), usedToday });
        if (current.kind !== "allow") continue;
        const result = await this.addRoadmap(source, [item]);
        if (result.added.length) {
          this.store.set(key, Math.min(DEFAULT_DAILY_UPGRADE_LIMIT, usedToday + 1));
          added++;
          await onAdded?.(item, result.added);
        }
      }
      return added;
    });
    this.upgradeAdmissions.set(teamId, admission);
    try { return await admission; }
    finally { if (this.upgradeAdmissions.get(teamId) === admission) this.upgradeAdmissions.delete(teamId); }
  },

  /** The plain code scan: its summary, topics for the worst findings, and refactor items in auto mode. */
  async scanCodeNow(this: CobbleService, teamId: string = this.teamId()): Promise<string> {
    const workspace = this.store.team(teamId)?.workspace;
    if (!workspace) return "Choose a project with a folder first.";
    const scan = await scanCode(workspace);
    const summary = codeScanText(scan);
    const big = scan.largestFiles[0];
    if (big && big.lines > 1_500)
      try {
        addTopic(this.store.db, teamId, { question: `How should ${big.file} (${big.lines} lines) be split into smaller modules without changing behaviour?`, why: "Found by the code scan", origin: "research" });
      } catch {
        /* Optional. */
      }
    let note = "";
    if (this.store.setting<boolean>(`teamAutoMode:${teamId}`, false) === true) {
      const { text } = await this.planBacklog(teamId);
      const items = pickResearchItems(refactorItems(scan), {
        openItems: openBacklogItems(text).map((i) => i.text),
        planned: await this.trackedWork(teamId).catch(() => []),
      });
      if (items.length) {
        const added = await this.admitAutomaticUpgrades(teamId, "Code scan", items);
        if (added) note = `\nAuto mode put ${added === 1 ? "a refactor item" : `${added} refactor items`} into the build plan.`;
      }
    }
    this.emit("team", null);
    return `${summary}${note}`;
  },

  findingsText(this: CobbleService, teamId: string = this.teamId()): string {
    queueFindingRechecks(this.store.db, teamId);
    const list = findings(this.store.db, teamId, 10);
    if (!list.length) return "No research findings yet.";
    const byId = new Map(topics(this.store.db, teamId, true).map((t) => [t.id, t.question]));
    return list
      .map((f) => `- ${isCurrentFinding(f) ? "Current evidence: " : "Historical finding (awaiting recheck; not current evidence): "}${f.text} (confidence ${Math.round(f.confidence * 100)}%; sources: ${f.sources.join(", ")})${byId.get(f.topicId) ? ` \u2014 on \u201c${byId.get(f.topicId)!.slice(0, 60)}\u201d` : ""}`)
      .join("\n");
  },

  /** An instant answer (no AI) for questions like "who is the planner?". */
  async answerFact(this: CobbleService, teamId: string, question: FactQuestion): Promise<string> {
    const backlog = (await this.planBacklog(teamId)).text;
    return factAnswer(question, {
      plan: await this.teamBuildPlan(teamId),
      members: this.teamStore.members(teamId),
      doneItems: backlog
        .split(/\r?\n/)
        .map((line) => /^\s*- \[[xX]\]\s+(.+)$/.exec(line)?.[1])
        .filter((line): line is string => !!line),
      doneRuns: this.teamStore
        .runs(teamId)
        .filter((run) => run.state === "done")
        .map((run) => ({ goal: run.goal, updatedAt: run.updatedAt })),
    });
  },

  /** The instant answer to a plain question, or null when it is not one. */
  async teamFact(this: CobbleService, text: string, teamId: string = this.teamId()): Promise<string | null> {
    const question = parseFactQuestion(String(text ?? ""));
    return question ? this.answerFact(teamId, question) : null;
  },

  /** Link only this adoption's accepted items, after the work record exists. */
  async recordResearchAdoption(this: CobbleService, teamId: string, requested: readonly string[], added: readonly string[], sources?: Record<string, string>): Promise<void> {
    if (!sources || !Object.keys(sources).length) return;
    await this.syncWork(teamId);
    const persisted = new Set(planItems(this.store.db, teamId).map((item) => item.id));
    for (const item of requested) {
      const findingId = sources[item];
      if (!findingId || !added.some((line) => planItemText(line) === planItemText(item))) continue;
      const id = planItemId(teamId, item);
      if (persisted.has(id)) linkResearchFindingPlanItem(this.store.db, teamId, findingId, id);
    }
  },
};
