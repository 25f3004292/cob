/**
 * CobbleService methods: team. Attached to CobbleService's
 * prototype in service.ts, so callers use them as before.
 */
import { addManualData, parseManualDataMessage, type ManualDataInput } from "./data-sources/manual";
import { linkRequest, requestByCard } from "./team/work-ledger";
import type { ReviewPolicy } from "./team/review-policy";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { appHubCheckout, type AppHubAction, buildAppHubSnapshot, type AppHubInput, type AppHubSnapshot } from "./team/app-hub";
import { researchRoute } from "./team/research-chat";
import { type ProposalReplyAction, parseControlCommand, parseProposalReply } from "./team/control-commands";
import { parseStartCommand } from "./team/chat-command";
import { createHelperRunner, DEFAULT_HELPER_MODEL, readHelperConfig, writeHelperConfig, type HelperRunner } from "./team/helpers";
import type { TeamDaemonStatusView } from "../shared/types";
import { parseSessionBrief } from "./team/session-brief";
import { Autopilot } from "./team/autopilot";
import { APPROVE_REFUSED, type GateAnswer } from "./team/orchestrator";
import { daemonStatus, DAEMON_STALE_MS } from "./team/daemon";
import { TEAM_AGENTS, TEAM_ROLES, type BridgeResult, type BridgeAnswer, type ApprovalPolicy, type SessionBrief, type SessionBriefInput, type TeamAgentId, type TeamBudget, type TeamChatMessage, type TeamRole, type TeamRun } from "./team/types";
import type { Team } from "../shared/types";
import type { CobbleService } from "./service";
import { DEFAULT_BACKLOG, pausedReplyText, sanitizeBudget, sanitizePolicy } from "./service";
import type { RunSnapshot } from "./team/types";
import type { TeamTask } from "./team/types";
import type { TeamDecision } from "./team/types";
import type { TeamEvent } from "./team/types";
import type { TeamUsage } from "./team/types";
import type { UsageBreakdown } from "./team/types";
import type { ControlOutcome } from "./team/control-center";
import type { UserAnswer } from "./team/types";

export interface TeamMethods {
  startTeamRun(this: CobbleService, goal: string, budget?: Partial<TeamBudget>, policy?: Partial<ApprovalPolicy>, options?: {
      detach?: boolean;
      checkCommand?: string;
      baseRef?: string;
      shareDependencies?: boolean;
      retryAfterMinutes?: number;
    }): Promise<TeamRun>;
  handOffTeamRun(this: CobbleService, runId: string): TeamRun;
  teamDaemonStatus(this: CobbleService): TeamDaemonStatusView;
  ensureTeamDaemon(this: CobbleService): void;
  teamSay(this: CobbleService, runId: string | null | undefined, text: string, opts?: { schedule?: boolean }): BridgeResult;
  teamAnswer(this: CobbleService, runId: string | null | undefined, answer: string, taskId?: string, note?: string, opts?: { schedule?: boolean }): BridgeResult;
  teamRuns(this: CobbleService): TeamRun[];
  teamRun(this: CobbleService, runId: string): RunSnapshot | { recovery: string; run: TeamRun; tasks: TeamTask[]; decisions: TeamDecision[]; events: TeamEvent[]; usage?: TeamUsage; usageBreakdown?: UsageBreakdown; };
  /** The run's Team Chat, oldest first. */
  teamChat(this: CobbleService, runId: string): TeamChatMessage[];
  /**
   * Sends to a live run or asks the project planner; explicit start commands start runs.
   */
  teamAddManualData(this: CobbleService, input: ManualDataInput): { sourceId: string; name: string; added: number; receivedAt: string; message: string; };
  sendTeamChat(this: CobbleService, runId: string | null, message: string): Promise<{
    runId: string | null;
    started: boolean;
    reply?: TeamChatMessage;
    proposal?: TeamChatMessage;
    control?: TeamChatMessage;
    needsConfirm?: boolean;
  }>;
  teamControl(this: CobbleService, text: string): Promise<ControlOutcome>;
  confirmTeamControl(this: CobbleService, messageId: string, yes: boolean): Promise<TeamChatMessage>;
  actOnProposal(this: CobbleService, teamId: string, messageId: string, action: ProposalReplyAction): Promise<string>;
  addTeamProposalToBacklog(this: CobbleService, messageId: string): Promise<TeamChatMessage>;
  addTeamProposal(this: CobbleService, messageId: string): Promise<{ message: TeamChatMessage; count: number }>;
  startTeamProposalItem(this: CobbleService, messageId: string, item: string): Promise<TeamRun>;
  teamAppHub(this: CobbleService, probes?: Partial<
      Pick<AppHubInput, "now" | "processAlive" | "ownerAlive" | "checkout">
    >): Promise<AppHubSnapshot>;
  teamAppHubAction(this: CobbleService, action: AppHubAction, answer?: string, restart?: () => void): Promise<void>;
  teamAppHubInput(this: CobbleService, probes?: Partial<
      Pick<AppHubInput, "now" | "processAlive" | "ownerAlive" | "checkout">
    >): Promise<AppHubInput>;
  appHubCheckout(this: CobbleService, id: string): Promise<AppHubInput["checkout"]>;
  teamProjectChat(this: CobbleService): TeamChatMessage[];
  startTeamProposal(this: CobbleService, messageId: string, goal?: string, budget?: Partial<TeamBudget>, policy?: Partial<ApprovalPolicy>, options?: Parameters<CobbleService["startTeamRun"]>[3]): Promise<TeamRun>;
  setTeamMaxCost(this: CobbleService, runId: string, usd: number | null): RunSnapshot | { recovery: string; run: TeamRun; tasks: TeamTask[]; decisions: TeamDecision[]; events: TeamEvent[]; usage?: TeamUsage; usageBreakdown?: UsageBreakdown; };
  teamRunCommand(this: CobbleService, runId: string, command: "pause" | "resume" | "stop" | "cleanup" | GateAnswer, taskId?: string, note?: string, answers?: unknown): Promise<RunSnapshot | { recovery: string; run: TeamRun; tasks: TeamTask[]; decisions: TeamDecision[]; events: TeamEvent[]; usage?: TeamUsage; usageBreakdown?: UsageBreakdown; }>;
  /** Backup agent per role for the active team (used on usage limits). */
  teamBackupAgents(this: CobbleService): Partial<Record<TeamRole, TeamAgentId>>;
  setTeamBackupAgent(this: CobbleService, role: string, agent: string | null): Partial<Record<TeamRole, TeamAgentId>>;
  /** The optional small local helper model (Ollama), or null when off (the default). */
  teamHelpers(this: CobbleService): { model: string | null; default: string };
  /** Turns the local helper on with a model ("on" uses the default) or off. */
  setTeamHelpers(this: CobbleService, value: unknown): { model: string | null; default: string };
  helperSettings(this: CobbleService): { get: (key: string) => unknown; set: (key: string, value: unknown) => void; };
  /** A runner for the helper when it is on; undefined when off. */
  teamHelper(this: CobbleService): HelperRunner | undefined;
  /** When finished tasks get an LLM review: always, risky (default) or never. */
  teamReviewPolicy(this: CobbleService): ReviewPolicy;
  setTeamReviewPolicy(this: CobbleService, value: unknown): ReviewPolicy;
  /** Worker roles the user opted into full access for the active team. */
  teamFullAccess(this: CobbleService): TeamRole[];
  setTeamFullAccess(this: CobbleService, roles: unknown): TeamRole[];
  teamSessionBrief(this: CobbleService): { brief: SessionBrief | null; askNow: boolean };
  saveTeamSessionBrief(this: CobbleService, input: unknown): SessionBrief;
  skipTeamSessionBrief(this: CobbleService): { brief: SessionBrief | null; askNow: false };
  clearTeamSessionBrief(this: CobbleService): null;
  sessionBriefDefaults(this: CobbleService): Promise<{ agents: TeamAgentId[] }>;
  /** Saved answers from intake interviews (project decisions). */
  teamUserDecisions(this: CobbleService): UserAnswer[];
  forgetTeamUserDecisions(this: CobbleService): never[];
  /** The folder a waiting task works in, for "Open terminal here". */
  teamTaskFolder(this: CobbleService, runId: string, taskId?: string): string;
}

export const teamMethods: TeamMethods = {

  async startTeamRun(this: CobbleService, 
    goal: string,
    budget?: Partial<TeamBudget>,
    policy?: Partial<ApprovalPolicy>,
    options?: {
      detach?: boolean;
      checkCommand?: string;
      baseRef?: string;
      shareDependencies?: boolean;
      retryAfterMinutes?: number;
    },
  ): Promise<TeamRun> {
    const teamId = this.teamId();
    if (this.autopilotSessions.get(teamId)?.status.active)
      throw new Error("Stop Autopilot before starting a separate run");
    this.rolesByAvailability(teamId);
    if (this.startingTeamRuns.has(teamId))
      throw new Error("An Agent Team run is already starting");
    const o = options && typeof options === "object" ? options : {};
    this.startingTeamRuns.add(teamId);
    try {
      return await this.agentTeam.startRun(
        teamId,
        String(goal ?? ""),
        sanitizeBudget(budget),
        sanitizePolicy(policy),
        {
          detach: o.detach === true || !!this.launchTeamDaemon,
          checkCommand: o.checkCommand as string | undefined,
          ...(typeof o.retryAfterMinutes === "number"
            ? { retryAfterMinutes: o.retryAfterMinutes }
            : {}),
          ...(typeof o.baseRef === "string" && o.baseRef
            ? { baseRef: o.baseRef }
            : {}),
          ...(o.shareDependencies === true ? { shareDependencies: true } : {}),
        },
      );
    } finally {
      this.startingTeamRuns.delete(teamId);
    }
  },

  handOffTeamRun(this: CobbleService, runId: string): TeamRun {
    this.teamRun(runId);
    const lock = this.teamStore.daemonLock();
    return this.agentTeam.handOff(
      runId,
      lock && Date.now() - lock.heartbeat < DAEMON_STALE_MS
        ? lock.id
        : undefined,
    );
  },

  teamDaemonStatus(this: CobbleService): TeamDaemonStatusView {
    const status = daemonStatus(this.teamStore);
    return {
      running: status.running,
      stopping: status.stopping,
      pid: status.lock?.pid ?? null,
      startedAt: status.lock?.startedAt ?? null,
      heartbeatAgeMs: status.heartbeatAgeMs ?? null,
      runs: status.lock
        ? this.teamStore
            .runsInState(["running", "needs_human", "paused"])
            .filter((run) => run.ownerId === status.lock!.id)
            .map((run) => run.id)
        : [],
    };
  },

  ensureTeamDaemon(this: CobbleService): void {
    this.teamStore.setDaemonUserStopped(null);
    const status = this.teamDaemonStatus();
    if (status.running) return;
    if (status.stopping)
      throw new Error(
        "The background daemon is stopping. Try again in a moment.",
      );
    if (!this.launchTeamDaemon)
      throw new Error(
        "Keep running when Cobble is closed is not available here",
      );
    this.launchTeamDaemon();
  },

  teamSay(this: CobbleService, 
    runId: string | null | undefined,
    text: string,
    opts?: { schedule?: boolean },
  ): BridgeResult {
    const id = runId ?? this.teamRuns()[0]?.id;
    if (!id) throw new Error("No team runs yet");
    this.teamRun(id);
    const result = this.agentTeam.bridge(id, { kind: "say", text }, opts);
    this.emit("team", id);
    return result;
  },

  teamAnswer(this: CobbleService, 
    runId: string | null | undefined,
    answer: string,
    taskId?: string,
    note?: string,
    opts?: { schedule?: boolean },
  ): BridgeResult {
    answer = answer.trim().toLowerCase();
    if (answer === "approve") throw new Error(APPROVE_REFUSED);
    const id = runId ?? this.teamRuns()[0]?.id;
    if (!id) throw new Error("No team runs yet");
    this.teamRun(id);
    const result = this.agentTeam.bridge(
      id,
      { kind: "answer", answer: answer as BridgeAnswer, taskId, note },
      opts,
    );
    this.emit("team", id);
    return result;
  },

  teamRuns(this: CobbleService): TeamRun[] {
    return this.teamStore.runs(this.teamId());
  },

  teamRun(this: CobbleService, runId: string): RunSnapshot | { recovery: string; run: TeamRun; tasks: TeamTask[]; decisions: TeamDecision[]; events: TeamEvent[]; usage?: TeamUsage; usageBreakdown?: UsageBreakdown; } {
    const snapshot = this.agentTeam.snapshot(String(runId));
    if (!snapshot || snapshot.run.teamId !== this.teamId())
      throw new Error("Unknown team run");
    const recovery = this.recoveryStatusText().trim();
    return recovery ? { ...snapshot, recovery } : snapshot;
  },

  /** The run's Team Chat, oldest first. */
  teamChat(this: CobbleService, runId: string): TeamChatMessage[] {
    const run = this.teamRun(runId).run;
    return this.teamStore.chatMessages(run.id);
  },

  /**
   * Sends to a live run or asks the project planner; explicit start commands start runs.
   */
  teamAddManualData(this: CobbleService, input: ManualDataInput): { sourceId: string; name: string; added: number; receivedAt: string; message: string; } {
    const teamId = this.teamId();
    this.store.db.exec("SAVEPOINT manual_chat");
    let result: ReturnType<typeof addManualData>;
    try {
      result = addManualData(this.store.db, teamId, input);
      this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text: result.message });
      this.store.db.exec("RELEASE manual_chat");
    } catch (error) {
      this.store.db.exec("ROLLBACK TO manual_chat; RELEASE manual_chat");
      throw error;
    }
    this.emit("team", null);
    return result;
  },

  async sendTeamChat(this: CobbleService, 
    runId: string | null,
    message: string,
  ): Promise<{
    runId: string | null;
    started: boolean;
    reply?: TeamChatMessage;
    proposal?: TeamChatMessage;
    control?: TeamChatMessage;
    needsConfirm?: boolean;
  }> {
    const text = String(message ?? "").trim();
    if (!text) throw new Error("Type a message first");
    const manual = parseManualDataMessage(String(message ?? ""));
    if (manual) {
      this.teamAddManualData(manual);
      return { runId: null, started: false, reply: this.teamStore.projectChatMessages(this.teamId()).at(-1)! };
    }
    if (text.length > 4_000) throw new Error("Please keep chat messages under 4,000 characters.");
    const run = runId ? this.teamRun(runId).run : null;
    if (researchRoute(text, this.teamStore.members(this.teamId()))) {
      if (run && !["done", "failed", "stopped"].includes(run.state)) {
        this.agentTeam.userMessage(run.id, text);
        return { runId: run.id, started: false };
      }
      return { runId: null, started: false, ...await this.projectChat.ask(this.teamId(), text) };
    }
    const command = parseControlCommand(text);
    const live = run && !["done", "failed", "stopped"].includes(run.state);
    const runContinue =
      command?.kind === "continue" &&
      live &&
      !this.store.setting(`teamControlStopped:${this.teamId()}`, null) &&
      !this.teamRuns().some((r) => r.state === "paused");
    if (parseProposalReply(text) || (command && !runContinue)) {
      const outcome = await this.teamControl(text);
      if (outcome.type === "planner")
        return {
          runId: null,
          started: false,
          reply: outcome.reply,
          proposal: outcome.proposal,
        };
      return {
        runId: null,
        started: false,
        control: outcome.message,
        needsConfirm: outcome.type === "confirm",
      };
    }

    if (!run || ["done", "failed", "stopped"].includes(run.state)) {
      const goal = parseStartCommand(text);
      if (goal) {
        const started = await this.startTeamRun(goal);
        return { runId: started.id, started: true };
      }
      const answer = await this.projectChat.ask(this.teamId(), text);
      return { runId: null, started: false, ...answer };
    }
    // Plain messages are a conversation with Cobble, which always replies and
    // passes instructions on to the planner. "@coder1 …" or "@T2 …" still go
    // straight to that agent's task.
    if (!/^(?:(?:hey|hi|hello|ok|okay)[,!\s]+)?@(?!planner\b)[\w-]+/i.test(text)) {
      const answer = await this.projectChat.ask(this.teamId(), text);
      return { runId: run.id, started: false, ...answer };
    }
    this.agentTeam.userMessage(run.id, text);
    // A paused run has no agent reading the chat: say so instead of silence.
    if (run.state === "paused")
      this.agentTeam.cobbleNote(
        run.id,
        pausedReplyText(
          run,
          ({ claude: "Claude", codex: "Codex", gemini: "Gemini" } as Record<string, string>)[
            this.teamStore.members(run.teamId).find((m) => m.role === "planner")
              ?.agent ?? ""
          ],
        ),
      );
    return { runId: run.id, started: false };
  },

  teamControl(this: CobbleService, text: string): Promise<ControlOutcome> {
    return this.controlCenter.handle(this.teamId(), text);
  },

  confirmTeamControl(this: CobbleService, messageId: string, yes: boolean): Promise<TeamChatMessage> {
    return this.controlCenter.confirm(this.teamId(), messageId, yes);
  },

  async actOnProposal(this: CobbleService, 
    teamId: string,
    messageId: string,
    action: ProposalReplyAction,
  ): Promise<string> {
    if (this.teamId() !== teamId)
      throw new Error("Switch back to the proposal's project first");
    const message = this.teamStore
      .projectChatMessages(teamId)
      .find((m) => m.id === messageId);
    if (
      message?.author !== "cobble" ||
      message.kind !== "proposal" ||
      !message.proposal
    )
      throw new Error("Unknown proposal");
    const proposal = message.proposal;
    if (proposal.status !== "open")
      throw new Error("This proposal has already been handled");
    const key = teamId + ":" + messageId;
    if (this.proposalActions.has(key))
      throw new Error("This proposal is already being handled");
    this.proposalActions.add(key);
    try {
      if (action === "dismiss") {
        this.teamStore.updateProjectChatProposal(teamId, messageId, {
          ...proposal,
          status: "dismissed",
        });
        this.recordRequest(() => {
          const request = requestByCard(this.store.db, messageId);
          if (request) linkRequest(this.store.db, request.id, { dismissed: true });
        });
        this.emit("team", null);
        return "Dismissed: " + proposal.goal;
      }
      if (action === "add") {
        const { count } = await this.addTeamProposal(messageId);
        return (
          "Added " +
          count +
          (count === 1 ? " item" : " items") +
          " to the build plan" +
          this.whenPickedUp(teamId)
        );
      }
      const item = proposal.items?.find((item) => !proposal.itemRunIds?.[item]);
      if (proposal.items?.length) {
        if (!item) throw new Error("All proposal items already started runs");
        await this.startTeamProposalItem(messageId, item);
      } else await this.startTeamProposal(messageId);
      return "Started: " + (item ?? proposal.goal);
    } finally {
      this.proposalActions.delete(key);
    }
  },

  async addTeamProposalToBacklog(this: CobbleService, messageId: string): Promise<TeamChatMessage> {
    return (await this.addTeamProposal(messageId)).message;
  },

  async addTeamProposal(this: CobbleService, 
    messageId: string,
  ): Promise<{ message: TeamChatMessage; count: number }> {
    const teamId = this.teamId();
    const message = this.teamStore
      .projectChatMessages(teamId)
      .find((m) => m.id === messageId);
    if (!message?.proposal) throw new Error("Unknown proposal");
    if (message.role === "researcher") this.checkUpgradeProposalRules(teamId, message.proposal.goal, message.proposal.items);
    if (
      message.proposal.status === "added" ||
      message.proposal.status === "dismissed"
    )
      throw new Error("This proposal has already been handled");
    const key = teamId + ":" + messageId;
    if (this.proposalsAdding.has(key))
      throw new Error("This proposal is already being added");
    this.proposalsAdding.add(key);
    try {
      const priority = message.proposal.priority === true;
      const items = (message.proposal.items?.length
        ? message.proposal.items
        : [message.proposal.goal]
      ).map((item) =>
        priority && !/Reported by the user:/i.test(item)
          ? item.replace(/^(\s*[-*] \[ \] )?/, (lead) => `${lead || ""}Reported by the user: `)
          : item,
      );
      const goal = (message.role === "researcher" ? "Proposed by research: " : "") + message.proposal.goal.slice(0, 2000);
      const result = priority
        ? await this.addRoadmap(goal, items, DEFAULT_BACKLOG, { front: true })
        : await this.addRoadmap(goal, items);
      await this.recordResearchAdoption(teamId, items, result.added, message.proposal.researchFindingIds).catch(() => {});
      const updated = this.teamStore.updateProjectChatProposal(
        teamId,
        messageId,
        { ...message.proposal, status: "added" },
      )!;
      this.emit("team", null);
      this.recordRequest(() => {
        const request = requestByCard(this.store.db, messageId);
        if (request && result.added[0])
          linkRequest(this.store.db, request.id, { teamId, itemText: result.added[0] });
      });
      return { message: updated, count: result.added.length };
    } catch (error) {
      this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        text: error instanceof Error ? error.message : String(error),
      });
      this.emit("team", null);
      throw error;
    } finally {
      this.proposalsAdding.delete(key);
    }
  },

  async startTeamProposalItem(this: CobbleService, 
    messageId: string,
    item: string,
  ): Promise<TeamRun> {
    const teamId = this.teamId();
    const message = this.teamStore
      .projectChatMessages(teamId)
      .find((m) => m.id === messageId);
    if (!message?.proposal?.items?.includes(item))
      throw new Error("Unknown proposal item");
    if (message.role === "researcher") this.checkUpgradeProposalRules(teamId, item);
    if (message.proposal.status === "dismissed")
      throw new Error("This proposal was dismissed");
    const key = `${messageId}:${item}`;
    if (
      message.proposal.itemRunIds?.[item] ||
      this.proposalItemsStarting.has(key)
    )
      throw new Error("This item already started a run");
    this.proposalItemsStarting.add(key);
    try {
      const run = await this.startTeamRun(message.role === "researcher" ? "Proposed by research: " + item : item);
      const latest = this.teamStore
        .projectChatMessages(teamId)
        .find((m) => m.id === messageId)!.proposal!;
      this.teamStore.updateProjectChatProposal(teamId, messageId, {
        ...latest,
        status: "started",
        itemRunIds: { ...latest.itemRunIds, [item]: run.id },
      });
      this.emit("team", run.id);
      return run;
    } finally {
      this.proposalItemsStarting.delete(key);
    }
  },

  async teamAppHub(this: CobbleService, 
    probes: Partial<
      Pick<AppHubInput, "now" | "processAlive" | "ownerAlive" | "checkout">
    > = {},
  ): Promise<AppHubSnapshot> {
    return buildAppHubSnapshot(await this.teamAppHubInput(probes));
  },

  async teamAppHubAction(this: CobbleService, 
    action: AppHubAction,
    answer?: string,
    restart?: () => void,
  ): Promise<void> {
    const id = this.teamId();
    if (
      !action ||
      typeof action.id !== "string" ||
      (answer !== undefined && typeof answer !== "string")
    ) {
      this.teamStore.projectChat(id, {
        author: "cobble",
        kind: "message",
        text: "Action failed: invalid hub action",
      });
      this.emit("team", null);
      throw new Error("Invalid hub action");
    }
    this.hubRestart = restart;
    try {
      await this.hub.act(id, action, answer);
      if (action.kind === "restart") restart?.();
    } finally {
      this.hubRestart = undefined;
    }
  },

  async teamAppHubInput(this: CobbleService, 
    probes: Partial<
      Pick<AppHubInput, "now" | "processAlive" | "ownerAlive" | "checkout">
    > = {},
  ): Promise<AppHubInput> {
    const id = this.teamId();
    const checkout = probes.checkout ?? (await this.appHubCheckout(id));
    return {
      checkout,
      ...probes,
      now: probes.now ?? Date.now(),
      runs: this.teamStore
        .runs(id)
        .map((run) => ({ run, tasks: this.teamStore.tasks(run.id) })),
      daemon: this.teamStore.daemonLock(),
      automation: this.teamStore.automation(id),
      processAlive:
        probes.processAlive ??
        ((pid) => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        }),
      ownerAlive:
        probes.ownerAlive ??
        ((owner) => {
          const lock = this.teamStore.daemonLock();
          if (lock?.id !== owner) return undefined;
          try {
            process.kill(lock.pid, 0);
            return true;
          } catch {
            return false;
          }
        }),
      reviewItems: (
        await this.autopilot
          .readBacklog(
            id,
            this.autopilotStatus(id).backlogPath ?? DEFAULT_BACKLOG,
          )
          .catch(() => "")
      )
        .split(/\r?\n/)
        .filter((line) => /^\s*[-*] \[r\]/.test(line))
        .map((title, index) => ({ id: String(index), title })),
    };
  },

  async appHubCheckout(this: CobbleService, id: string): Promise<AppHubInput["checkout"]> {
    const promotion = this.teamPromotions(id).findLast(
      (p) => p.status === "promoted",
    );
    const workspace = this.store.team(id).workspace;
    if (!promotion?.to || !workspace) return undefined;
    const git = async (...args: string[]) =>
      (
        await promisify(execFile)(this.gitBinary, ["-C", workspace, ...args], {
          windowsHide: true,
          timeout: 5000,
        })
      ).stdout.trim();
    return appHubCheckout(promotion.target, git);
  },

  teamProjectChat(this: CobbleService): TeamChatMessage[] {
    return this.projectChat.messages(this.teamId());
  },

  startTeamProposal(this: CobbleService, 
    messageId: string,
    goal?: string,
    budget?: Partial<TeamBudget>,
    policy?: Partial<ApprovalPolicy>,
    options?: Parameters<CobbleService["startTeamRun"]>[3],
  ): Promise<TeamRun> {
    const teamId = this.teamId();
    const proposal = this.teamStore
      .projectChatMessages(teamId)
      .find((m) => m.id === messageId);
    const upgrade = proposal?.role === "researcher";
    const proposalData = proposal?.proposal;
    if (upgrade && proposalData) this.checkUpgradeProposalRules(teamId, goal ?? proposalData.goal, proposalData.items);
    if (proposalData?.status === "dismissed")
      throw new Error("This proposal was dismissed");
    return this.projectChat.startProposal(teamId, messageId, goal, (g) => {
      if (this.teamId() !== teamId)
        throw new Error("Switch back to the proposal's project first");
      if (upgrade) this.checkUpgradeProposalRules(teamId, g, proposalData?.items);
      return this.startTeamRun(upgrade ? "Proposed by research: " + g : g, budget, policy, options);
    });
  },

  setTeamMaxCost(this: CobbleService, runId: string, usd: number | null): RunSnapshot | { recovery: string; run: TeamRun; tasks: TeamTask[]; decisions: TeamDecision[]; events: TeamEvent[]; usage?: TeamUsage; usageBreakdown?: UsageBreakdown; } {
    this.teamRun(runId); // ownership check
    this.agentTeam.setMaxCost(runId, usd);
    return this.teamRun(runId);
  },

  async teamRunCommand(this: CobbleService, 
    runId: string,
    command: "pause" | "resume" | "stop" | "cleanup" | GateAnswer,
    taskId?: string,
    note?: string,
    answers?: unknown,
  ): Promise<RunSnapshot | { recovery: string; run: TeamRun; tasks: TeamTask[]; decisions: TeamDecision[]; events: TeamEvent[]; usage?: TeamUsage; usageBreakdown?: UsageBreakdown; }> {
    // This is the existing human path (desktop run view, CLI): human-only
    // gates are guarded where chat and the app hub enter, not here.
    this.teamRun(runId); // ownership check
    const answerList = Array.isArray(answers)
      ? answers.slice(0, 12).map((a) => String(a ?? "").slice(0, 1_000))
      : [];
    switch (command) {
      case "pause":
        this.agentTeam.pause(runId);
        break;
      case "resume": {
        const run = this.teamStore.run(runId)!;
        const daemon = daemonStatus(this.teamStore);
        if (daemon.running && run.ownerId === daemon.lock?.id) {
          run.retryAt = undefined;
          this.teamStore.saveRun(run);
          this.agentTeam.handOff(runId, daemon.lock!.id);
        } else this.agentTeam.resume(runId);
        break;
      }
      case "stop":
        this.agentTeam.stop(runId);
        break;
      case "cleanup":
        await this.agentTeam.cleanup(runId);
        break;
      case "done":
      case "approve":
      case "skip":
      case "deny":
        this.agentTeam.resolveGate(
          runId,
          command,
          taskId ? String(taskId) : undefined,
          typeof note === "string" ? note : "",
          answerList,
        );
        break;
      default:
        throw new Error("Unknown team command");
    }
    return this.teamRun(runId);
  },

  /** Backup agent per role for the active team (used on usage limits). */
  teamBackupAgents(this: CobbleService): Partial<Record<TeamRole, TeamAgentId>> {
    return this.teamStore.backupAgents(this.teamId());
  },

  setTeamBackupAgent(this: CobbleService, role: string, agent: string | null): Partial<Record<TeamRole, TeamAgentId>> {
    if (!TEAM_ROLES.includes(role as TeamRole)) throw new Error("Unknown role");
    if (agent !== null && !TEAM_AGENTS.includes(agent as TeamAgentId))
      throw new Error("Unsupported agent");
    const next = this.teamStore.setBackupAgent(
      this.teamId(),
      role as TeamRole,
      agent as TeamAgentId | null,
    );
    this.emit("team", null);
    return next;
  },

  /** The optional small local helper model (Ollama), or null when off (the default). */
  teamHelpers(this: CobbleService): { model: string | null; default: string } {
    return {
      model: readHelperConfig(this.helperSettings()).model,
      default: DEFAULT_HELPER_MODEL,
    };
  },

  /** Turns the local helper on with a model ("on" uses the default) or off. */
  setTeamHelpers(this: CobbleService, value: unknown): { model: string | null; default: string } {
    const text = String(value ?? "").trim();
    const model =
      text === "off" || text === "none"
        ? null
        : text === "" || text === "on"
          ? DEFAULT_HELPER_MODEL
          : text;
    if (model && (model.length > 200 || /\s|[\x00-\x1f\x7f]/.test(model)))
      throw new Error("A helper model name has no spaces, e.g. qwen2.5-coder:1.5b");
    writeHelperConfig(this.helperSettings(), model);
    this.emit("team", null);
    return this.teamHelpers();
  },

  helperSettings(this: CobbleService): { get: (key: string) => unknown; set: (key: string, value: unknown) => void; } {
    return {
      get: (key: string) => this.store.setting<unknown>(key, null),
      set: (key: string, value: unknown) => this.store.set(key, value),
    };
  },

  /** A runner for the helper when it is on; undefined when off. */
  teamHelper(this: CobbleService): HelperRunner | undefined {
    const config = readHelperConfig(this.helperSettings());
    if (!config.model) return undefined;
    return createHelperRunner(config, {
      baseUrl: process.env.COBBLE_HELPER_URL || "http://127.0.0.1:11434",
      timeoutMs: 20_000,
    });
  },

  /** When finished tasks get an LLM review: always, risky (default) or never. */
  teamReviewPolicy(this: CobbleService): ReviewPolicy {
    return this.teamStore.reviewPolicy(this.teamId());
  },

  setTeamReviewPolicy(this: CobbleService, value: unknown): ReviewPolicy {
    const policy = this.teamStore.setReviewPolicy(this.teamId(), String(value ?? ""));
    this.emit("team", null);
    return policy;
  },

  /** Worker roles the user opted into full access for the active team. */
  teamFullAccess(this: CobbleService): TeamRole[] {
    return this.teamStore.fullAccessRoles(this.teamId());
  },

  setTeamFullAccess(this: CobbleService, roles: unknown): TeamRole[] {
    if (!Array.isArray(roles) || roles.some((r) => typeof r !== "string"))
      throw new Error("Full access roles must be a list of role names");
    const clean = this.teamStore.setFullAccessRoles(this.teamId(), roles);
    this.emit("team", null);
    return clean;
  },

  teamSessionBrief(this: CobbleService): { brief: SessionBrief | null; askNow: boolean } {
    const teamId = this.teamId();
    return {
      brief: this.teamStore.sessionBrief(teamId),
      askNow: !this.sessionBriefAsked.has(teamId),
    };
  },

  saveTeamSessionBrief(this: CobbleService, input: unknown): SessionBrief {
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new Error("Session brief must be an object");
    const teamId = this.teamId();
    const brief = parseSessionBrief(
      input as SessionBriefInput,
      this.teamStore.sessionBrief(teamId),
    );
    this.teamStore.setSessionBrief(teamId, brief);
    this.sessionBriefAsked.add(teamId);
    this.emit("team", null);
    return brief;
  },

  skipTeamSessionBrief(this: CobbleService): { brief: SessionBrief | null; askNow: false } {
    const teamId = this.teamId();
    this.sessionBriefAsked.add(teamId);
    this.emit("team", null);
    return { brief: this.teamStore.sessionBrief(teamId), askNow: false };
  },

  clearTeamSessionBrief(this: CobbleService): null {
    this.teamStore.clearSessionBrief(this.teamId());
    this.emit("team", null);
    return null;
  },

  async sessionBriefDefaults(this: CobbleService): Promise<{ agents: TeamAgentId[] }> {
    const installed = (await this.detectTeamAgents())
      .filter((agent) => agent.installed)
      .map((agent) => agent.agent);
    return {
      agents: installed.length
        ? installed
        : [...new Set(this.teamMembers().map((m) => m.agent))],
    };
  },

  /** Saved answers from intake interviews (project decisions). */
  teamUserDecisions(this: CobbleService): UserAnswer[] {
    return this.teamStore.decisionsFromUser(this.teamId());
  },

  forgetTeamUserDecisions(this: CobbleService): never[] {
    this.teamStore.forgetUserAnswers(this.teamId());
    this.emit("team", null);
    return [];
  },

  /** The folder a waiting task works in, for "Open terminal here". */
  teamTaskFolder(this: CobbleService, runId: string, taskId?: string): string {
    const snapshot = this.teamRun(runId);
    const task = snapshot.tasks.find((t) => t.id === taskId);
    return task?.worktree ?? snapshot.run.workspace;
  },
};
