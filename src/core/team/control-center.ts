import type { RoleAgent } from "./control-commands";
import type { FactQuestion } from "./facts";
import { type AppHubSnapshot } from "./app-hub";
import type { AutopilotOptions, AutopilotStatus } from "../../shared/types";
import type { TeamStore } from "./team-store";
import type { ProjectChat } from "./project-chat";
import type { TeamChatMessage, TeamRun } from "./types";
import {
  parseControlCommand,
  parseProposalReply,
  type ProposalReplyAction,
  needsConfirmation,
  describeControlCommand,
  CONTROL_HELP,
  controlQueueText,
  shortLabel,
  roleChangeText,
  type ControlCommand,
} from "./control-commands";

export interface StoppedSession {
  autopilot?: AutopilotOptions;
  runs: { runId: string; item?: string }[];
}
export type ControlOutcome =
  | { type: "result" | "confirm"; message: TeamChatMessage }
  | { type: "planner"; reply: TeamChatMessage; proposal?: TeamChatMessage };
export interface ControlCenterDeps {
  teamStore: TeamStore;
  projectChat: Pick<ProjectChat, "ask">;
  runs(teamId: string): TeamRun[];
  /** Plain short status, or the full report when `details` is true. */
  status(teamId: string, details?: boolean): Promise<string>;
  queue(teamId: string): Promise<string[]>;
  /** The plain usage-limits answer. */
  limits?(teamId: string): string;
  autopilotStatus(teamId: string): AutopilotStatus;
  autopilotOptions(teamId: string): AutopilotOptions | undefined;
  stopped(teamId: string): StoppedSession | null;
  saveStopped(teamId: string, session: StoppedSession | null): void;
  stopAutopilot(teamId: string): unknown;
  runCommand(
    teamId: string,
    runId: string,
    command: "pause" | "resume",
  ): Promise<unknown>;
  waitForRun(teamId: string, runId: string): Promise<unknown>;
  completeAutopilotRun(teamId: string, runId: string): Promise<unknown>;
  startAutopilot(teamId: string, options: AutopilotOptions): Promise<unknown>;
  saveSessionBrief(
    teamId: string,
    input: { endDate?: string; priority?: string },
  ): unknown;
  promoteTeam?(teamId: string): Promise<unknown>;
  /** The standing rule for usage limits. */
  setLimitFallback?(teamId: string, to: RoleAgent | null): string;
  /** Continuous research. */
  setResearchMode?(teamId: string, on: boolean): string;
  addTopic?(teamId: string, question: string): string;
  topicsText?(teamId: string): string;
  dropTopic?(teamId: string, number: number): string;
  findingsText?(teamId: string): string;
  scanCode?(teamId: string): Promise<string>;
  /** Data sources and datasets. */
  dataSourcesText?(teamId: string): string;
  addDataSource?(teamId: string, text: string): string;
  removeDataSource?(teamId: string, number: number): string;
  datasetsText?(teamId: string): string;
  syncData?(teamId: string, number?: number): Promise<string>;
  /** Your standing rules. */
  rules?(teamId: string): { id: string; text: string }[];
  addRule?(teamId: string, text: string): boolean;
  forgetRule?(teamId: string, id: string): boolean;
  /** The team's lessons about the project. */
  lessons?(teamId: string): { id: string; text: string; hits: number }[];
  flakyTests?(teamId: string): string;
  dataHealth?(): string;
  runStage?(): Promise<string>;
  agentHealth?(): Promise<string>;
  whatsNew?(): string;
  exportSettings?(): Promise<string>;
  importSettings?(path: string): Promise<string>;
  forgetLesson?(teamId: string, id: string): boolean;
  addLesson?(teamId: string, text: string): void;
  /** Git and GitHub, with the user's own tools. */
  gitInfo?(teamId: string): Promise<string>;
  pullRequests?(teamId: string): Promise<string>;
  openPullRequest?(teamId: string, head?: string, base?: string): Promise<string>;
  fixReviewComments?(teamId: string, number: number): Promise<string>;
  fixCi?(teamId: string, number?: number): Promise<string>;
  pushPrFix?(teamId: string, number: number): Promise<string>;
  /** Runs a failing command and puts a fix for its errors at the front of the plan. */
  fixFailing?(teamId: string, text: string): Promise<string>;
  /** Names of the custom agents in agents.json. */
  customAgents?(): string[];
  customAgentsFile?(): string | undefined;
  /** Which custom agent the custom roles use. */
  setCustomAgent?(name: string): void;
  setReviewPolicy?(teamId: string, policy: string): string;
  setHelpers?(teamId: string, model: string): { model: string | null };
  /** Gives a role to an agent. */
  setRole?(teamId: string, role: string, agent: string): void;
  /** False when the agent is known not to be installed. */
  agentInstalled?(agent: string): boolean | undefined;
  /** Pebble's work map as plain text, grouped by area. */
  workMap?(teamId: string): string;
  /** The Keep building switch; returns the plain reply. */
  setKeepBuilding?(teamId: string, on: boolean): Promise<string>;
  /** Auto mode on or off; returns the plain reply. */
  setAutoMode?(teamId: string, on: boolean): string;
  /** Instant answers from Cobble's data (roles, team, finished work). */
  facts?(teamId: string, question: FactQuestion): Promise<string>;
  /** Pushes the project's current branch to a repository; returns a plain result. */
  pushRepo?(teamId: string, url: string, branch?: string): Promise<string>;
  retry?(teamId: string, target: string): Promise<unknown>;
  reviewLater?(teamId: string, runId: string): Promise<unknown>;
  appHub?(teamId: string): Promise<AppHubSnapshot>;
  actOnProposal?(
    teamId: string,
    messageId: string,
    action: ProposalReplyAction,
  ): Promise<string>;
  detachAvailable: boolean;
  now?: () => number;
  onChange?(teamId: string): void;
}
export class ControlCenter {
  private readonly inFlight = new Set<string>();
  private readonly proposalInFlight = new Set<string>();
  private readonly promoting = new Set<string>();
  private readonly restoring = new Set<string>();
  private readonly stopVersions = new Map<string, number>();
  constructor(private readonly deps: ControlCenterDeps) {}
  private post(teamId: string, text: string) {
    const message = this.deps.teamStore.projectChat(teamId, {
      author: "cobble",
      kind: "message",
      text,
    });
    this.deps.onChange?.(teamId);
    return message;
  }
  /** The plain status and usage limits, for Cobble's chat replies. */
  async liveText(teamId: string): Promise<string> {
    const status = await this.deps.status(teamId, false).catch(() => "");
    const limits = this.deps.limits?.(teamId) ?? "";
    return [status, limits].filter(Boolean).join("\n");
  }
  /**
   * Cobble asks the user something it can do for them (for example a role
   * change when an agent reaches its limit): a card with Confirm and Cancel.
   */
  propose(teamId: string, command: ControlCommand, text: string): TeamChatMessage {
    const message = this.deps.teamStore.projectChat(teamId, {
      author: "cobble",
      kind: "control",
      text,
      control: { command, status: "pending" },
    });
    this.deps.onChange?.(teamId);
    return message;
  }
  async handle(teamId: string, text: string): Promise<ControlOutcome> {
    const action = parseProposalReply(text);
    if (action && this.deps.actOnProposal) {
      const now = (this.deps.now ?? Date.now)();
      const proposal = this.deps.teamStore
        .projectChatMessages(teamId)
        .map((message, order) => ({
          message,
          order,
          timestamp: Date.parse(message.createdAt),
        }))
        .filter(({ message, timestamp }) => {
          const proposal = message.proposal;
          return (
            message.author === "cobble" &&
            message.kind === "proposal" &&
            proposal?.status === "open" &&
            Number.isFinite(timestamp) &&
            now - timestamp >= 0 &&
            now - timestamp <= 30 * 60 * 1000 &&
            !(
              proposal.items?.length &&
              proposal.items.every((item) => proposal.itemRunIds?.[item])
            )
          );
        })
        .sort(
          (a, b) => b.timestamp - a.timestamp || b.order - a.order,
        )[0]?.message;
      if (proposal) {
        this.deps.teamStore.projectChat(teamId, {
          author: "user",
          kind: "message",
          text,
        });
        this.deps.onChange?.(teamId);
        const key = JSON.stringify([teamId, proposal.id]);
        if (this.proposalInFlight.has(key))
          return {
            type: "result",
            message: this.post(teamId, "This proposal is already in progress."),
          };
        this.proposalInFlight.add(key);
        try {
          return {
            type: "result",
            message: this.post(
              teamId,
              await this.deps.actOnProposal(teamId, proposal.id, action),
            ),
          };
        } catch (error) {
          return {
            type: "result",
            message: this.post(
              teamId,
              `Proposal action failed: ${error instanceof Error ? error.message : String(error)}`,
            ),
          };
        } finally {
          this.proposalInFlight.delete(key);
        }
      }
    }
    let command = action ? null : parseControlCommand(text);
    if (!command || command.kind === "add") {
      const before = new Set(
        this.deps.teamStore.projectChatMessages(teamId).map((m) => m.id),
      );
      try {
        return {
          type: "planner",
          ...(await this.deps.projectChat.ask(teamId, text)),
        };
      } catch (error) {
        if (
          !this.deps.teamStore
            .projectChatMessages(teamId)
            .some((m) => !before.has(m.id) && m.author === "user")
        )
          this.deps.teamStore.projectChat(teamId, {
            author: "user",
            kind: "message",
            text,
          });
        return {
          type: "result",
          message: this.post(
            teamId,
            `Planner failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        };
      }
    }
    if (
      command.kind === "pilot" &&
      command.until <
        new Date((this.deps.now ?? Date.now)()).toISOString().slice(0, 10)
    )
      command = {
        kind: "invalid",
        command: text,
        reason: "Pilot end date is in the past.",
      };
    this.deps.teamStore.projectChat(teamId, {
      author: "user",
      kind: "message",
      text,
    });
    const message = this.deps.teamStore.projectChat(teamId, {
      author: "cobble",
      kind: "control",
      text: describeControlCommand(command),
      control: { command, status: "pending" },
    });
    this.deps.onChange?.(teamId);
    if (
      needsConfirmation(command) &&
      ((command.kind === "promote" && this.promoting.has(teamId)) ||
        (command.kind === "continue" && this.restoring.has(teamId)))
    )
      return {
        type: "result",
        message: this.update(teamId, message, "failed", "Already in progress"),
      };
    if (needsConfirmation(command)) return { type: "confirm", message };
    return {
      type: "result",
      message: await this.confirm(teamId, message.id, true),
    };
  }
  private update(
    teamId: string,
    message: TeamChatMessage,
    status: "done" | "failed" | "cancelled",
    result: string,
  ) {
    const updated = this.deps.teamStore.updateProjectChatControl(
      teamId,
      message.id,
      { command: message.control!.command, status, result },
    )!;
    this.deps.onChange?.(teamId);
    return updated;
  }
  async confirm(
    teamId: string,
    messageId: string,
    yes: boolean,
  ): Promise<TeamChatMessage> {
    const message = this.deps.teamStore
      .projectChatMessages(teamId)
      .find((m) => m.id === messageId);
    if (!message?.control) throw new Error("Unknown control command");
    if (message.control.status !== "pending")
      throw new Error("This command was already handled");
    if (
      needsConfirmation(message.control.command) &&
      (this.inFlight.has(messageId) ||
        (message.control.command.kind === "promote" &&
          this.promoting.has(teamId)) ||
        (message.control.command.kind === "continue" &&
          this.restoring.has(teamId)))
    )
      throw new Error("Already in progress");
    if (!yes) return this.update(teamId, message, "cancelled", "Cancelled");
    if (!needsConfirmation(message.control.command)) {
      try {
        return this.update(
          teamId,
          message,
          "done",
          await this.execute(teamId, message.control.command),
        );
      } catch (error) {
        return this.update(
          teamId,
          message,
          "failed",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    this.inFlight.add(messageId);
    try {
      const command = message.control.command;
      if (command.kind === "promote" && this.deps.promoteTeam) {
        this.promoting.add(teamId);
        void Promise.resolve()
          .then(() => this.deps.promoteTeam!(teamId))
          .then(
            (result) => {
              this.post(
                teamId,
                typeof result === "string"
                  ? result
                  : result &&
                      typeof result === "object" &&
                      "message" in result &&
                      typeof result.message === "string"
                    ? result.message
                    : "Promotion finished.",
              );
            },
            (error) => {
              this.post(
                teamId,
                String(error instanceof Error ? error.message : error),
              );
            },
          )
          .finally(() => this.promoting.delete(teamId));
        return this.update(teamId, message, "done", "Promotion started");
      }
      const result = await this.execute(teamId, command);
      return this.update(teamId, message, "done", result);
    } catch (error) {
      return this.update(
        teamId,
        message,
        "failed",
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.inFlight.delete(messageId);
    }
  }
  private async execute(
    teamId: string,
    command: ControlCommand,
  ): Promise<string> {
    const d = this.deps;
    switch (command.kind) {
      case "add":
        throw new Error("Add must use proposal planning");
      case "review-policy": {
        if (!d.setReviewPolicy) throw new Error("Review policy is unavailable");
        const policy = d.setReviewPolicy(teamId, command.policy);
        return policy === "risky"
          ? "Review policy: risky. Small, safe changes whose check passed skip the AI review; the rest are reviewed."
          : policy === "always"
            ? "Review policy: always. Every finished coding task gets an AI review."
            : "Review policy: never. Finished work is not reviewed by an AI unless the planner asks.";
      }
      case "facts":
        return d.facts
          ? d.facts(teamId, command.fact)
          : "That answer is unavailable.";
      case "auto-mode":
        return d.setAutoMode
          ? d.setAutoMode(teamId, command.on)
          : "Auto mode is unavailable.";
      case "keep-building":
        return d.setKeepBuilding
          ? d.setKeepBuilding(teamId, command.on)
          : "Keep building is unavailable.";
      case "work":
        return d.workMap?.(teamId) ?? "The work map is unavailable.";
      case "limit-fallback":
        return d.setLimitFallback ? d.setLimitFallback(teamId, command.to) : "This is unavailable here.";
      case "research-mode":
        return d.setResearchMode ? d.setResearchMode(teamId, command.on) : "Research is unavailable here.";
      case "add-topic":
        return d.addTopic ? d.addTopic(teamId, command.question) : "Research is unavailable here.";
      case "topics":
        return d.topicsText ? d.topicsText(teamId) : "Research is unavailable here.";
      case "drop-topic":
        return d.dropTopic ? d.dropTopic(teamId, command.number) : "Research is unavailable here.";
      case "scan-code":
        return d.scanCode ? d.scanCode(teamId) : "The code scan is unavailable here.";
      case "findings":
        return d.findingsText ? d.findingsText(teamId) : "Research is unavailable here.";
      case "data-sources":
        return d.dataSourcesText ? d.dataSourcesText(teamId) : "Data sources are unavailable here.";
      case "add-data-source":
        return d.addDataSource ? d.addDataSource(teamId, command.text) : "Data sources are unavailable here.";
      case "remove-data-source":
        return d.removeDataSource ? d.removeDataSource(teamId, command.number) : "Data sources are unavailable here.";
      case "datasets":
        return d.datasetsText ? d.datasetsText(teamId) : "Data is unavailable here.";
      case "sync-data":
        return d.syncData ? d.syncData(teamId, command.number) : "Data sources are unavailable here.";
      case "rules": {
        const list = d.rules?.(teamId) ?? [];
        return list.length
          ? `Your standing rules (every run and answer follows them; say \u201cforget rule 2\u201d to drop one):\n${list.map((r, i) => `${i + 1}. ${r.text}`).join("\n")}`
          : "You have no standing rules yet. Say \u201crules: ...\u201d, or just tell me something like \u201calways run the tests before saying done\u201d.";
      }
      case "add-rule":
        return d.addRule?.(teamId, command.text)
          ? `Saved. Every run and answer will follow: ${command.text}`
          : "You already have that rule.";
      case "forget-rule": {
        const list = d.rules?.(teamId) ?? [];
        const rule = list[command.number - 1];
        if (!rule) return `There is no rule ${command.number}; say \u201crules\u201d to see them.`;
        d.forgetRule?.(teamId, rule.id);
        return `Forgot: ${rule.text}`;
      }
      case "export-settings":
        return d.exportSettings ? await d.exportSettings() : "Exporting settings is not available here.";
      case "import-settings":
        return d.importSettings ? await d.importSettings(command.path) : "Importing settings is not available here.";
      case "whats-new":
        return d.whatsNew?.() ?? "No release notes here.";
      case "agent-health":
        return d.agentHealth ? await d.agentHealth() : "Agent health is not available here.";
      case "run-stage":
        return d.runStage ? await d.runStage() : "The local stage is not available here.";
      case "data-health":
        return d.dataHealth?.() ?? "Data health is not available here.";
      case "flaky-tests":
        return d.flakyTests?.(teamId) ?? "No flaky tests seen in this project.";
      case "lessons": {
        const list = d.lessons?.(teamId) ?? [];
        return list.length
          ? `What the team has learned about this project (say \u201cforget lesson 2\u201d to drop one, or \u201cremember: ...\u201d to add one):\n${list.map((l, i) => `${i + 1}. ${l.text}${l.hits > 1 ? ` (seen ${l.hits} times)` : ""}`).join("\n")}`
          : "The team has not learned any lessons about this project yet. Say \u201cremember: ...\u201d to add one.";
      }
      case "forget-lesson": {
        const list = d.lessons?.(teamId) ?? [];
        const lesson = list[command.number - 1];
        if (!lesson) return `There is no lesson ${command.number}; say \u201clessons\u201d to see the list.`;
        d.forgetLesson?.(teamId, lesson.id);
        return `Forgot: ${lesson.text}`;
      }
      case "add-lesson":
        d.addLesson?.(teamId, command.text);
        return `Remembered. Every run in this project will know: ${command.text}`;
      case "git":
        return d.gitInfo ? d.gitInfo(teamId) : "Git is unavailable here.";
      case "prs":
        return d.pullRequests ? d.pullRequests(teamId) : "GitHub is unavailable here.";
      case "open-pr":
        return d.openPullRequest ? d.openPullRequest(teamId, command.head, command.base) : "GitHub is unavailable here.";
      case "pr-comments":
        return d.fixReviewComments ? d.fixReviewComments(teamId, command.number) : "GitHub is unavailable here.";
      case "push-pr-fix":
        return d.pushPrFix ? d.pushPrFix(teamId, command.number) : "GitHub is unavailable here.";
      case "fix-ci":
        return d.fixCi ? d.fixCi(teamId, command.number) : "GitHub is unavailable here.";
      case "fix":
        return d.fixFailing ? d.fixFailing(teamId, command.text) : "Fixing errors is unavailable here.";
      case "push": {
        if (!d.pushRepo) throw new Error("Pushing is unavailable");
        return d.pushRepo(teamId, command.url, command.branch);
      }
      case "roles": {
        if (!d.setRole) throw new Error("Changing roles is unavailable");
        if (command.agent === "custom") {
          const listed = d.customAgents?.() ?? [];
          const name = command.customName ?? (listed.length === 1 ? listed[0] : undefined);
          if (!name || !listed.includes(name))
            return listed.length
              ? `There is no agent called ${command.customName ?? "that"} in agents.json. Listed: ${listed.join(", ")}.`
              : `Add the agent to agents.json first (${d.customAgentsFile?.() ?? "next to Cobble's database"}); then say "make ${command.customName ?? "<name>"} the ${command.roles[0]}".`;
          d.setCustomAgent?.(name);
        }
        for (const role of command.roles) d.setRole(teamId, role, command.agent);
        // Runs waiting for a usage limit carry on with the new agent.
        for (const run of d.runs(teamId).filter((r) => r.state === "paused" && r.retryAt))
          await d.runCommand(teamId, run.id, "resume").catch(() => undefined);
        const missing = d.agentInstalled?.(command.agent) === false;
        return [
          `Done: ${roleChangeText(command.agent, command.roles, command.customName)}. New work and new chat replies use it.`,
          ...(missing
            ? [
                `${command.agent} doesn't look installed or signed in on this computer yet; set it up first or its turns will fail.`,
              ]
            : []),
        ].join("\n");
      }
      case "helpers": {
        if (!d.setHelpers) throw new Error("Local helper settings are unavailable");
        const { model } = d.setHelpers(teamId, command.model);
        return model
          ? `Local helper on: ${model}. Cobble never downloads it; if Ollama doesn't have it yet, run "ollama pull ${model}". Until then Cobble keeps its normal wording.`
          : "Local helper off.";
      }
      case "priority": {
        const brief = d.saveSessionBrief(teamId, { priority: command.text }) as
          | { endDate?: string }
          | undefined;
        const automation = d.autopilotStatus(teamId);
        return [
          `Saved. Pilot now plans toward: ${command.text}`,
          automation.pilot
            ? "Pilot is on and uses it from its next round."
            : brief?.endDate
              ? `Say “pilot until ${brief.endDate}” to start building.`
              : "Say “pilot until YYYY-MM-DD” to start building.",
        ].join("\n");
      }
      case "retry": {
        if (!d.retry) throw new Error("Retry service is unavailable");
        await d.retry(teamId, command.target);
        return `Retried ${command.target}.`;
      }
      case "review-later": {
        if (!d.reviewLater) throw new Error("Review service is unavailable");
        await d.reviewLater(teamId, command.runId);
        return `Marked ${command.runId} for review; branch kept.`;
      }
      case "logs": {
        // No id: the latest run. A short id prefix (from "status details") works too.
        const runs = d.runs(teamId);
        const run = command.runId
          ? (runs.find((r) => r.id === command.runId) ??
            (command.runId.length >= 4
              ? runs.find((r) => r.id.startsWith(command.runId))
              : undefined))
          : runs[0];
        if (!run) throw new Error("Unknown run");
        const time = (iso: string) =>
          new Date(iso).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          });
        const lines = d.teamStore
          .events(run.id, 200)
          .slice(-8)
          .map(
            (e) =>
              `${time(e.createdAt)}  ${e.message.replace(/\s+/g, " ").slice(0, 160)}`,
          );
        return lines.length
          ? `Latest activity in \u201c${shortLabel(run.goal, 60)}\u201d:\n${lines.join("\n")}`
          : "No activity yet.";
      }
      case "needs-you": {
        if (!d.appHub) throw new Error("App hub service is unavailable");
        const snapshot = await d.appHub(teamId);
        return (
          snapshot.needsYou
            .map((i) => `${i.title}${i.detail ? `: ${i.detail}` : ""}`)
            .join("\n") || "Nothing needs you."
        );
      }
      case "help":
        return CONTROL_HELP;
      case "invalid":
        return `${command.reason} Say help for commands.`;
      case "status":
        if (command.details && d.appHub)
          return (
            (await d.status(teamId, true)) +
            "\nPipeline health: " +
            (await d.appHub(teamId)).health
              .map((i) => `${i.severity}: ${i.title}`)
              .join("; ")
          );
        return d.status(teamId, command.details === true);
      case "queue":
        return controlQueueText(await d.queue(teamId));
      case "limits":
        return d.limits?.(teamId) ?? "Usage limits are not available here.";
      case "promote":
        return "Promotion is not available yet.";
      case "autopilot":
        await d.startAutopilot(teamId, {
          parallel: command.parallel,
          detach: d.detachAvailable,
        });
        return "Autopilot started.";
      case "pilot":
        d.saveSessionBrief(teamId, { endDate: command.until });
        await d.startAutopilot(teamId, {
          pilot: true,
          detach: d.detachAvailable,
        });
        return "Pilot started.";
      case "stop": {
        await d.setKeepBuilding?.(teamId, false).catch(() => undefined);
        this.stopVersions.set(teamId, (this.stopVersions.get(teamId) ?? 0) + 1);
        this.restoring.delete(teamId);
        const previous = d.stopped(teamId);
        const automation = d.teamStore.automation(teamId);
        const savedOptions = automation?.options ?? previous?.autopilot;
        const status = structuredClone(d.autopilotStatus(teamId));
        // Runs waiting to auto-resume after a usage limit count as running:
        // stop must cancel their retry too, and continue resumes them.
        const runs = d
          .runs(teamId)
          .filter(
            (r) => r.state === "running" || (r.state === "paused" && !!r.retryAt),
          );
        const saved: StoppedSession = {
          ...(status.active
            ? {
                autopilot: structuredClone({
                  ...d.autopilotOptions(teamId),
                  pilot: status.pilot ?? d.autopilotOptions(teamId)?.pilot,
                }),
              }
            : savedOptions
              ? { autopilot: structuredClone(savedOptions) }
              : {}),
          runs: runs.map((r) => ({
            runId: r.id,
            item:
              status.currentRuns?.find((i) => i.runId === r.id)?.item ??
              (status.runId === r.id ? status.currentItem : undefined),
          })),
        };
        saved.runs = [
          ...new Map(
            [...(previous?.runs ?? []), ...saved.runs].map((run) => [
              run.runId,
              run,
            ]),
          ).values(),
        ];
        d.stopAutopilot(teamId);
        // Save before pausing so a partial failure cannot lose the restoration record.
        if (status.active || automation || runs.length)
          d.saveStopped(teamId, saved);
        for (const run of runs) await d.runCommand(teamId, run.id, "pause");
        return status.active || automation || runs.length
          ? "Stopped automation and paused running runs."
          : "Nothing was running.";
      }
      case "continue": {
        const saved = d.stopped(teamId);
        if (!saved) {
          // Nothing was stopped with "stop": resume every paused run. A run
          // waiting for a usage limit tries again now; if the limit still
          // holds, the agent says so and the run waits again.
          const paused = d.runs(teamId).filter((r) => r.state === "paused");
          const waiting = paused.filter((r) => r.retryAt).length;
          for (const run of paused)
            await d.runCommand(teamId, run.id, "resume").catch(() => undefined);
          const parts: string[] = [];
          if (paused.length)
            parts.push(
              `Resumed ${paused.length === 1 ? "1 paused run" : `${paused.length} paused runs`}.`,
            );
          if (waiting)
            parts.push(
              `${waiting === 1 ? "It was" : `${waiting} were`} waiting for a usage limit, so ${waiting === 1 ? "it tries" : "they try"} again now; if the limit still holds, the agent says so and I'll ask what to do.`,
            );
          return parts.join(" ") || "Nothing is stopped or paused.";
        }
        if (d.autopilotStatus(teamId).active)
          return "Autopilot is still stopping: say continue again in a moment.";
        for (const run of saved.runs)
          await d.runCommand(teamId, run.runId, "resume");
        if (saved.autopilot) {
          this.restoring.add(teamId);
          const version = this.stopVersions.get(teamId);
          let waitingRun: string | undefined;
          void (async () => {
            for (const run of [...saved.runs]) {
              waitingRun = run.runId;
              const finished = (await d.waitForRun(teamId, run.runId)) as
                TeamRun | undefined;
              if (version !== this.stopVersions.get(teamId)) return;
              if (finished && finished.state !== "done")
                throw new Error(`Run ${run.runId} ended ${finished.state}.`);
              if (run.item) await d.completeAutopilotRun(teamId, run.runId);
              if (version !== this.stopVersions.get(teamId)) return;
              saved.runs = saved.runs.filter((r) => r.runId !== run.runId);
              d.saveStopped(teamId, saved);
            }
            waitingRun = undefined;
            await d.startAutopilot(teamId, saved.autopilot!);
            this.post(teamId, "Autopilot restored.");
          })()
            .catch((error) =>
              this.post(
                teamId,
                `Autopilot was not restarted${waitingRun ? ` after run ${waitingRun}` : ""}: ${error instanceof Error ? error.message : String(error)}`,
              ),
            )
            .finally(() => {
              if (version === this.stopVersions.get(teamId)) {
                d.saveStopped(teamId, null);
                this.restoring.delete(teamId);
              }
            });
        } else d.saveStopped(teamId, null);
        return "Saved runs resumed.";
      }
    }
  }
}
