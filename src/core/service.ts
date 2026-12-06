import { cleanText as cleanGitText } from "./team/clean-data";
import { setupProject as prepareProject, type ProjectGitRunner } from "./project-setup";
import type { ProjectSetupInput, ProjectSetupResult } from "../shared/types";
import { saveProjectMap } from "./team/work-ledger";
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
import { pilotItemMatches } from "./team/pilot";
import { needsWeb, webLookup, webQuery, webSection } from "./research/web-lookup";
import { tryTwoWays, twoApproaches, type Approach, type BuildResult, type TwoWaysDeps, type TwoWaysOutcome, type TwoWaysRecord } from "./team/two-ways";
import { rescueDecision, unusableReason, UNUSABLE_FOR_MS, type RunRescue } from "./team/agent-availability";
import { DEMO_PLAN_GOAL, DEMO_PLAN_ITEMS, onboardingView, type OnboardingView } from "./onboarding";
import { fileTree, fileView, findSymbols, type FileView, type SymbolHit, type TreeNode } from "./file-viewer";
import { isSecretPath } from "./team/worktrees";
import { recordPerf } from "./research/perf";
import { cleanUiState, crashChatText, crashLogText, previousCrash, writeRunning, type CrashInfo, type UiState } from "./crash-recovery";
import { GitBatch, TipCache } from "./git-batch";
import { addNotification, groupNotifications, listNotifications, markRead, notificationKind, unreadCount, type NotificationGroup, type NotificationKind } from "./notifications";
import { appendAppLog, appLogFile, filterLogs, parseLogText, readLogTail, runLogEntries, type LogEntry, type LogFilter } from "./logs";
import { daemonLogFile } from "./team/daemon-launch";
import { agentHealth, agentHealthText, HEALTH_AGENTS, type AgentHealthRow, type HealthAgent } from "./agent-health";
import { notesText, releaseNotes, whatsNewPageText, WHATS_NEW_KEEP, type WhatsNewVersion } from "./whats-new";
import { exportSettings, importSettings, importSummary, type ImportResult } from "./settings-move";
import { applyRetention, databaseSize, sizeLine, vacuumIfIdle } from "./data-size";
import { startSignIn, SIGN_IN_AGENTS, type SignInAgent, type SignInOptions, type SignInSession } from "./sign-in";
import { flakyFixCandidates, flakyFixItem, flakyTests } from "./team/flaky";
import { measureProcessTree, StageRunner, type ResourceUse } from "./stage/runner";
import { FetchDriver, type PageDriver } from "./stage/driver";
import { runStageChecks, type PageResult } from "./stage/checks";
import { loadScenarios, runScenario, scenarioFailure, type Scenario, type ScenarioResult } from "./stage/scenarios";
import { PageMemory } from "./stage/light";
export interface StageReport { commit: string; at: string; passed: boolean; failures: string[]; notes: string[]; pages: PageResult[]; scenarios: ScenarioResult[]; log: string; resources?: ResourceUse }
import { deployDecision, overrideStage, recordStageResult, type DeployDecision } from "./stage/gate";
import { addTopic, findings, saveFinding, setTopicStatus, topics, topicsText } from "./research/topics";
import { budgetLeft, researchRound, RESEARCH_DEFAULTS } from "./research/loop";
import { addManualData, parseManualDataMessage, type ManualDataInput } from "./data-sources/manual";
import { syncSource } from "./data-sources/intake";
import { startPushServer } from "./data-sources/push";
import { addRows } from "./data-sources/datasets";
import { setSourceStatus } from "./data-sources/registry";
import { addSource, listSources, parseAddSource, removeSource, sourcesText } from "./data-sources/registry";
import { datasets, datasetsText } from "./data-sources/datasets";
import { parseFactQuestion, type FactQuestion } from "./team/facts";
import { answerDataQuestion, type DataAnswer } from "./data-query";
import { requestEvent, requestEvents } from "./team/work-ledger";
import { findStuckWork, type StuckFinding } from "./team/stuck-work";
import { PR_FIX_PREFIX } from "./team/types";
import { detectProjectChecks, relatedTests } from "./team/smart-check";
import { existsSync } from "node:fs";
import { Worktrees } from "./team/worktrees";
import { resolveRunConflict } from "./team/conflict-fix";
import { autoCheckCommand } from "./team/smart-check";
import { commandRunner, failedCiLog, gitOverview, ghProblem, openPullRequest, overviewText, pullRequests, pullRequestsText, reviewComments, reviewFixItem, type CommandRunner } from "./git-hub";
import { errorFixItem, fixRequest, parseErrors, spotsText, type ErrorSpot } from "./team/error-fix";
import { CustomAgentsAdapter, loadCustomAgents, saveCustomAgentsFile, type CustomAgentConfig } from "./team/custom-agents";
import { AUTO_CHECK } from "./team/smart-check";
import { createRequest, itemStatus, linkRequest, planItems, planItemId, planItemText, queueOrder, requestByCard, requestViews, syncPlanItems } from "./team/work-ledger";
import type { TrackedWork } from "./team/project-chat";
import { indexWorkspaceDocs } from "./team/doc-index";
import { CHAT_ROLES, type ChatRole, type RoleAgent } from "./team/control-commands";
import { factAnswer } from "./team/facts";
import {
  activeWork,
  areaOf,
  workMapText,
  workSummary,
  type WorkArea,
  type WorkItem,
} from "./team/work-map";
import type { RoomWork } from "./team/room";
import { pushToRepo } from "./team/repo-push";
import { ollamaEmbedder } from "./team/project-memory";
import type { ReviewPolicy } from "./team/review-policy";
import { execFile, spawnSync } from "node:child_process";
import type { ScreenCheck } from "./team-screen-check";
import { buildPlanFromBacklog, type BuildPlanView } from "./team/build-plan";
import { promisify } from "node:util";
import {
  AppHub,
  appHubCheckout,
  timeoutOnlyCheck,
  type AppHubAction,
  buildAppHubSnapshot,
  retryAppHubTarget,
  type AppHubInput,
  type AppHubSnapshot,
} from "./team/app-hub";
import { researchRoute } from "./team/research-chat";
import { AutomationRestorer } from "./team/automation";
import { ControlCenter, type StoppedSession } from "./team/control-center";
import {
  type ProposalReplyAction,
  parseControlCommand,
  parseProposalReply,
  controlStatusText,
  controlStatusPlain,
  controlLimitsText,
} from "./team/control-commands";
import { openBacklogItems } from "./team/autopilot";
import { UsageLimits, type AgentLimitConfig } from "./team/usage-limits";
import type { UsageLimitsView } from "../shared/usage-view";
import { DEFAULT_PROMOTE_STEPS, promote, type PromoteResult, type PromoteSteps } from "./team/promote";
import { ProjectChat } from "./team/project-chat";
import { parseStartCommand } from "./team/chat-command";
import {
  runPilot as executePilot,
  pilotEndTime,
  pilotDigestKind,
  type PilotStopReason,
  type PilotDeps,
} from "./team/pilot";
import { planText } from "./team/prompts";
import { collectDigestInput, shortDigest } from "./team/digest";
import {
  createHelperRunner,
  DEFAULT_HELPER_MODEL,
  readHelperConfig,
  writeHelperConfig,
  type HelperRunner,
} from "./team/helpers";
import { summarizeDigest } from "./team/helper-presentations";
import { addUsage, emptyUsage, totalUsage, runCostUsd } from "./team/usage";
import type { TeamDaemonStatusView } from "../shared/types";
import { EventEmitter } from "node:events";
import { COVERAGE_NO_WORKSPACE_NOTE } from "../shared/monitoring";
import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import { Store } from "./store";
import { Observer, OBSERVER_LIMITS } from "./observer";
import { assess, parseManifest } from "./engine";
import { fingerprint, requiredText } from "./plan";
import { IdeBridge } from "./bridge";
import { TeamNetwork } from "./network";
import {
  emptyGraph,
  matchesPath,
  extractContracts,
  deriveDependencies,
  impact,
} from "./graph";
import { previewRevert, applyRevert } from "./revert";
import { Collaboration } from "./collaboration";
import { notificationAudience } from "./notification-policy";
import { gitFacts, integrateApproved } from "./git-main";
import { agentContext } from "./agents";
import { capacity } from "./host-capacity";
import { exceptionPolicyKey } from "./plan-policy";
import { analyzeSymbols } from "./analysis/symbols";
import { ReviewSupervisor, type ReviewOutcome } from "./review/supervisor";
import { buildReviewPacket } from "./review/packet";
import { AgentEvents, type AgentEnvelope } from "./agent-events";
import { createDatabaseBackup, restoreDatabaseCopy } from "./database-backup";
import {
  checkDataHealth,
  checkDataHealthDaily,
  formatDataHealthSummary,
  DATA_HEALTH_BACKUP_KEY,
} from "./data-health";
import { TeamStore } from "./team/team-store";
import { parseSessionBrief } from "./team/session-brief";
import { planGuardEntries } from "./team/plan-guard";
import { projectSummaries } from "./team/projects";
import {
  AUTOPILOT_BRANCH,
  Autopilot,
  validBacklogPath,
} from "./team/autopilot";
import { runCheck, validCheckCommand } from "./team/checks";
import {
  PhoneNotifier,
  type AttentionEvent,
  type PhoneNotifyView,
} from "./team/notify";
import {
  APPROVE_REFUSED,
  DAEMON_HANDOFF_REASON,
  TeamOrchestrator,
  type GateAnswer,
} from "./team/orchestrator";
import {
  daemonStatus,
  DAEMON_STALE_MS,
  DAEMON_HEARTBEAT_MS,
} from "./team/daemon";
import {
  defaultAdapters,
  withUnavailable,
  type AgentAdapter,
} from "./team/adapters";
import {
  LendingRunner,
  TeammateAdapter,
  type TeammateAssignment,
} from "./team/teammates";
import {
  LENDABLE_AGENTS,
  TEAMMATE_ROLES,
  type RoomResult,
  type RoomSay,
  type RoomTask,
} from "./team/room";
import {
  apiAdapters,
  FREE_PROVIDER_IDS,
  FREE_PROVIDERS,
  normalizeModelConfig,
  type ModelWorkerConfig,
} from "./team/api-agent";
import {
  type TeamMember,
  type TeamMemberInput,
  TEAM_AGENTS,
  TEAM_ROLES,
  type BridgeResult,
  type BridgeAnswer,
  type AgentDetection,
  type ApprovalPolicy,
  type SessionBrief,
  type SessionBriefInput,
  type TeamAgentId,
  type TeamBudget,
  type TeamChatMessage,
  type TeamRole,
  type TeamRun,
} from "./team/types";
import { tmpdir } from "node:os";
import { maintenanceStatus, pruneResolvedBatches } from "./maintenance";
import {
  ANALYZER_VERSION,
  AnalysisLedger,
  analysisContext,
  hash,
  type CaptureTrigger,
  type EvidenceBatch,
  type AnalysisJob,
} from "./analysis/ledger";
import type {
  AutopilotOptions,
  AutopilotStatus,
  ExtendedAction,
  AppState,
  Activity,
  AgentPayload,
  Team,
} from "../shared/types";

export const DEFAULT_BACKLOG = "docs/BACKLOG.md";

export interface AutopilotSession {
  options: AutopilotOptions;
  status: AutopilotStatus;
  shutdown: AbortController;
  work: Promise<void>;
}

export const AGENT_NAMES: Record<TeamAgentId, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  "claude-api": "Claude API",
  free: "free model",
  teammate: "agent",
  custom: "custom agent",
};

/**
 * What Cobble says when you write to a paused run: when it comes back and
 * whether you need to do anything. A run waiting for a usage limit resumes on
 * its own; only a run paused by you needs "continue".
 */
/**
 * Autopilot or Pilot started from a terminal runs in its own process; its
 * fresh heartbeat in the automation record means it is on.
 */
export function withOutsideAutomation(
  status: AutopilotStatus,
  record:
    | {
        options: { pilot?: boolean; parallel?: number };
        heartbeatAt: number;
        ownerPid: number;
      }
    | null
    | undefined,
  now: number = Date.now(),
  pidAlive: (pid: number) => boolean = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  },
): AutopilotStatus {
  // Pilot can wait a long time (usage limits) between heartbeats, so a live
  // owner process with a heartbeat from the last 30 minutes counts as on.
  if (
    status.active ||
    !record ||
    now - record.heartbeatAt > 30 * 60_000 ||
    !pidAlive(record.ownerPid)
  )
    return status;
  return {
    ...status,
    active: true,
    pilot: !!record.options.pilot,
    parallel: record.options.parallel ?? status.parallel,
  };
}

export function pausedReplyText(
  run: {
    retryAt?: string;
    pausedReason?: string;
  },
  planner?: string,
): string {
  const instant =
    "For an answer right now, ask `status`, `limits` or `what needs me`.";
  if (run.retryAt) {
    const at = new Date(run.retryAt);
    const time = Number.isFinite(at.getTime())
      ? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "soon";
    return `The planner${planner ? ` (${planner})` : ""} has hit its usage limit and can't reply until ${time}. Your message is saved; it answers when it resumes, with nothing for you to do. ${instant}`;
  }
  return `This run is paused${run.pausedReason ? ` (${run.pausedReason.replace(/\.$/, "")})` : ""}. The planner reads your message when it resumes; type **continue** to resume it now. ${instant}`;
}

export class CobbleService extends EventEmitter {
  settingUpProject = false;

  readonly screenCheck: ScreenCheck;
  readonly dataFolder: string;
  readonly store: Store;
  readonly bridge: IdeBridge;
  readonly network: TeamNetwork;
  readonly collaboration: Collaboration;
  readonly analysis: AnalysisLedger;
  readonly reviewWorker?: ReviewSupervisor;
  readonly agentEvents: AgentEvents;
  readonly teamStore: TeamStore;
  readonly agentTeam: TeamOrchestrator;
  readonly limits: UsageLimits;
  readonly phone: PhoneNotifier;
  readonly autopilot: Autopilot;
  readonly autopilotSessions = new Map<string, AutopilotSession>();
  phoneReplyTimer?: ReturnType<typeof setInterval>;
  phonePolling = false;
  /** How often to check for taps on phone answer buttons. */
  static PHONE_REPLY_POLL_MS = 10_000;
  sessionBriefAsked = new Set<string>();
  readonly startingTeamRuns = new Set<string>();
  readonly projectChat: ProjectChat;
  readonly controlCenter: ControlCenter;
  readonly proposalActions = new Set<string>();
  readonly proposalsAdding = new Set<string>();
  readonly proposalItemsStarting = new Set<string>();
  readonly teamAdapters: Record<TeamAgentId, AgentAdapter>;
  agentTask?: Promise<void>;
  agentTimer?: ReturnType<typeof setTimeout>;
  observer?: Observer;
  watcher?: FSWatcher;
  gitWatcher?: FSWatcher;
  reconciliationTimer?: ReturnType<typeof setInterval>;
  timer?: ReturnType<typeof setTimeout>;
  observing = false;
  closed = false;
  monitoredTeam?: string;
  monitorTask?: Promise<void>;
  monitoringError?: string;
  gitBinary = "git";
  integrating = false;
  integrationTask?: Promise<void>;
  agentMessages = new Map<string, string>();
  contextVersions = new Map<string, string>();
  backupTasks = new Set<Promise<unknown>>();
  closeTask?: Promise<void>;
  observationTask?: Promise<Activity | null>;
  analysisTask?: Promise<void>;
  analysisTimer?: ReturnType<typeof setTimeout>;
  reconciledRoot?: string;
  constructor(
    file: string,
    readonly secrets: {
      protect: (s: string) => string;
      unprotect: (s: string) => string;
    } = { protect: (s) => s, unprotect: (s) => s },
    options: {
      launchTeamDaemon?: () => void;
      screenCheck?: ScreenCheck;
      measureCapacity?: typeof capacity;
      reviewWorker?: { file: string; executable?: string; guard?: string };
      /** Agent Team CLI adapters; tests inject scripted fakes. */
      teamAdapters?: Partial<Record<TeamAgentId, AgentAdapter>>;
      /** Where run/task worktrees live (defaults beside the database). */
      teamWorktreeRoot?: string;
      /** HTTP client for phone alerts; tests inject a fake. */
      fetch?: typeof fetch;
    } = {},
  ) {
    super();
    this.dataFolder = file === ":memory:" ? tmpdir() : dirname(resolve(file));
    this.screenCheck = options.screenCheck ?? (async () => {
      throw new Error("Desktop screen check is unavailable");
    });
    this.launchTeamDaemon = options.launchTeamDaemon;
    this.store = new Store(file);
    this.databaseFile = file;
    this.analysis = new AnalysisLedger(this.store);
    if (options.reviewWorker)
      this.reviewWorker = new ReviewSupervisor(
        options.reviewWorker.file,
        options.reviewWorker.executable,
        {},
        options.reviewWorker.guard,
      );
    this.agentEvents = new AgentEvents(this.store);
    this.teamStore = new TeamStore(this.store);
    this.limits = new UsageLimits(this.store, Date.now);
    const worktreeRoot =
      options.teamWorktreeRoot ??
      join(
        file === ":memory:" ? tmpdir() : dirname(resolve(file)),
        "team-worktrees",
      );
    this.worktreeRoot = worktreeRoot;
    // Workers on teammates' lent agents (shared team room).
    const teammate = new TeammateAdapter({
      gitBinary: () => this.gitBinary,
      assignment: (teamId, role) => this.teammateRoles(teamId)[role],
      memberName: (teamId, memberId) =>
        this.store.members(teamId).find((m) => m.id === memberId)?.name ??
        "Your teammate",
      available: () => {
        const team = this.activeTeam();
        const me = this.store.profile()?.id;
        return (
          !!team &&
          this.network.sharedTeamId() === team.id &&
          this.network.room
            .roster(team.id)
            .some((r) => r.memberId !== me && (r.lends ?? []).length > 0)
        );
      },
      publish: (teamId, post) => this.network.publishRoom(teamId, post),
      waitResult: (teamId, requestId, signal) =>
        this.waitRoomResult(teamId, requestId, signal),
    });
    // Injected adapters (tests) replace all real ones; missing ids get a stub.
    this.teamAdapters = options.teamAdapters
      ? withUnavailable({ teammate, ...options.teamAdapters })
      : {
          ...defaultAdapters(),
          ...apiAdapters({
            sessionDir: join(dirname(worktreeRoot), "model-sessions"),
            config: () => this.modelWorkerConfig(),
            saveConfig: (patch) => this.setModelWorkerConfig(patch),
          }),
          teammate,
          // Any command-line agent listed in agents.json beside the database.
          custom: new CustomAgentsAdapter(
            () => this.customAgentsFile(),
            () => this.store.setting<string | null>("customAgentDefault", null) ?? undefined,
          ),
        };
    for (const [id, adapter] of Object.entries(this.teamAdapters) as [TeamAgentId, AgentAdapter][]) {
      const run = adapter.run.bind(adapter);
      adapter.run = async (input) => {
        const result = await run(input);
        const reason = result.exitCode !== 0 ? unusableReason(result.finalText ?? "") : undefined;
        if (reason) this.setAgentAside(id, reason);
        // An agent that asks for a sign-in gets its sign-in checked now, not at the
        // next 10-minute check; the check (its own CLI) decides, not one reply.
        if (result.authRequired && !this.signedOut.has(id)) {
          this.signInCheckedAt = 0;
          void this.refreshSignIns()
            .then(() => {
              const teamId = this.store.setting<string | null>("activeTeamId", null);
              if (this.signedOut.has(id) && teamId && this.hasTeam(teamId)) this.rolesByAvailability(teamId);
            })
            .catch(() => undefined);
        }
        return result;
      };
    }
    this.projectChat = new ProjectChat({
      research: { adapters: this.teamAdapters },
      limits: this.limits,
      teamStore: this.teamStore,
      team: (id) => this.store.team(id),
      promotions: (id) => this.teamPromotions(id),
      plannerAdapter: (id) => {
        const agent = this.teamStore.roles(id).planner;
        return agent
          ? { agent, adapter: this.memberPlannerAdapter(id)! }
          : undefined;
      },
      // Installed models that can answer when the planner's is at its limit.
      chatFallbacks: () =>
        (["claude", "gemini", "codex", "free", "claude-api"] as TeamAgentId[])
          .filter(
            (agent) =>
              this.teamAdapters[agent] &&
              (this.lastDetection?.some((d) => d.agent === agent && d.installed) ??
                agent !== "claude-api"),
          )
          .map((agent) => ({ agent, adapter: this.teamAdapters[agent] })),
      liveStatus: (id) => this.controlCenter.liveText(id),
      buildPlan: (id) => this.buildPlanText(id),
      teamWork: (id) => this.teamWorkText(id),
      rules: (id) => this.teamStore.rulesText(id),
      // Web answers: free, keyless sources; only the question's own words are searched.
      webContext: async (id, text) => {
        if (this.store.setting<boolean>("webAnswers", true) === false || !needsWeb(text)) return "";
        const team = this.hasTeam(id) ? this.store.team(id) : null;
        const people = [this.store.profile()?.name ?? "", ...this.teamStore.members(id).map((m) => m.name)].filter(Boolean);
        const query = webQuery(text, { projectNames: team ? [team.name] : [], peopleNames: people });
        return webSection(await webLookup(query, this.webFetch));
      },
      fixFeedback: (id, text) => this.fixFeedback(id, text),
      dataQuestion: (id, text) => this.dataQuestion(text, id),
      trackedWork: (id) => this.trackedWork(id),
      ledger: {
        create: (id, messageId, kind, text) =>
          createRequest(this.store.db, { teamId: id, messageId, kind, text }),
        link: (requestId, link) => linkRequest(this.store.db, requestId, link),
      },
      triageModel: async (text) => {
        const helper = this.teamHelper();
        return helper ? helper({ job: "triage", input: text, fallback: "" }) : "";
      },
      addPriority: async (id, messageId) => {
        const { count } = await this.addTeamProposal(messageId);
        return `Added ${count === 1 ? "the fix" : `${count} fixes`} to the front of the build plan${this.whenPickedUp(id).replace("picks it up after the work in progress", "starts on it next, as soon as a slot is free")}`;
      },
      refreshDocs: (id) => this.refreshDocs(id),
      onPartial: (id, text) => this.emit("team-partial", { teamId: id, text }),
      // Uses an embedding model already in Ollama, if any; never downloads one.
      embed: ollamaEmbedder(),
      forward: (id, instruction, message, runId) => {
        const live = this.teamStore
          .runs(id)
          .find((r) => (!runId || r.id === runId) && ["running", "paused", "needs_human"].includes(r.state));
        if (live) this.agentTeam.forwardFromChat(live.id, instruction, message);
      },
      backlog: async (id) => (await this.planBacklog(id).catch(() => ({ text: "" }))).text,
      onChange: () => this.emit("team", null),
    });
    const selected = (id: string) => {
      if (id !== this.teamId())
        throw new Error("Switch back to the command's project first");
    };
    const queue = async (id: string) =>
      openBacklogItems(
        await readFile(
          join(this.store.team(id).workspace, "docs/BACKLOG.md"),
          "utf8",
        ).catch(() => ""),
      ).map((i) => i.text);
    this.controlCenter = new ControlCenter({
      teamStore: this.teamStore,
      projectChat: this.projectChat,
      actOnProposal: (id: string, messageId: string, action: ProposalReplyAction) =>
        this.actOnProposal(id, messageId, action),
      retry: async (id, target) => {
        selected(id);
        return retryAppHubTarget(
          this.teamStore,
          id,
          target,
          (runId) => this.agentTeam.isLeasedElsewhere(runId),
          (runId) => this.teamRunCommand(runId, "resume"),
        );
      },
      reviewLater: async (id, runId) => {
        selected(id);
        const run = this.teamStore.runs(id).find((r) => r.id === runId);
        if (!run) throw new Error("Unknown run");
        return this.autopilot.reviewLater(
          id,
          run,
          this.autopilotStatus(id).backlogPath ?? DEFAULT_BACKLOG,
        );
      },
      appHub: async (id) => {
        selected(id);
        return this.teamAppHub();
      },
      runs: (id) => this.teamStore.runs(id),
      queue,
      limits: (id) =>
        controlLimitsText(
          this.teamUsageLimits(),
          [...new Set(this.teamStore.members(id).map((m) => m.agent))],
        ),
      status: async (id, details) => {
        const usage = emptyUsage();
        for (const run of this.teamStore.runs(id))
          addUsage(
            usage,
            totalUsage(run.plannerUsage, this.teamStore.tasks(run.id)),
          );
        const team = workSummary(this.teamWorkItems(id));
        const statusInput = {
            ...(team ? { team } : {}),
            runs: this.teamStore.runs(id).map((run) => ({
              ...run,
              tasks: this.agentTeam.snapshot(run.id)?.tasks ?? [],
            })),
            usage: usage.calls
              ? {
                  tokens:
                    (usage.unknownCalls ?? 0) < usage.calls
                      ? usage.inputTokens +
                        usage.outputTokens +
                        usage.cacheReadTokens +
                        usage.cacheWriteTokens
                      : undefined,
                  ...{ costParts: usage.costParts },
                  costUsd:
                    usage.unpriced || (usage.unknownCalls ?? 0) >= usage.calls
                      ? undefined
                      : usage.costUsd + (usage.cliCostUsd ?? 0),
                }
              : null,
            autopilot: withOutsideAutomation(
              this.autopilotStatus(id),
              this.teamStore.automation(id),
            ),
            daemon: this.teamDaemonStatus(),
            queue: await queue(id),
            lastMerges: this.teamPromotions(id)
              .slice(-3)
              .map((p) => p.message),
        };
        return details
          ? controlStatusText(statusInput) + this.recoveryStatusText()
          : controlStatusPlain(statusInput);
      },
      autopilotStatus: (id) => this.autopilotStatus(id),
      autopilotOptions: (id) => this.autopilotSessions.get(id)?.options,
      stopped: (id) =>
        this.store.setting<StoppedSession | null>(
          `teamControlStopped:${id}`,
          null,
        ),
      saveStopped: (id, value) =>
        this.store.set(`teamControlStopped:${id}`, value),
      stopAutopilot: (id) => {
        selected(id);
        return this.stopAutopilot();
      },
      runCommand: (id, run, command) => {
        selected(id);
        return this.teamRunCommand(run, command);
      },
      waitForRun: async (id, run) => {
        selected(id);
        const finished = await this.waitForAutopilotRun(
          run,
          this.autopilotSessions.get(id)?.shutdown.signal ??
            new AbortController().signal,
        );
        if (!finished) throw new Error(`Run ${run} did not finish.`);
        return finished;
      },
      completeAutopilotRun: (id, run) => {
        selected(id);
        return this.completeAutopilotRun(run);
      },
      startAutopilot: (id, options) => {
        selected(id);
        return this.startAutopilot(options);
      },
      saveSessionBrief: (id, input) => {
        selected(id);
        return this.saveTeamSessionBrief(input);
      },
      promoteTeam: (id) => this.promoteTeam({}, id),
      setReviewPolicy: (id, policy) => {
        selected(id);
        return this.setTeamReviewPolicy(policy);
      },
      setRole: (id, role, agent) => {
        selected(id);
        this.setTeamRole(role, agent);
      },
      setLimitFallback: (id, to) => {
        this.store.set(`teamLimitFallback:${id}`, to);
        return to
          ? `Done. When an agent runs out of usage, ${AGENT_NAMES[to as TeamAgentId] ?? to} takes over its roles by itself, and they switch back once the limit resets.`
          : "Done. When an agent runs out of usage, I'll ask you what to do.";
      },
      setResearchMode: (id, on) => this.setResearchMode(id, on),
      addTopic: (id, question) => {
        try {
          const { topic, added } = addTopic(this.store.db, id, { question, origin: "user" });
          this.emit("team", null);
          return added
            ? `Added to the research topics${this.researchMode(id) ? "; the researcher takes it next" : ". Say \u201ckeep researching on\u201d to have the researcher work through them"}.`
            : `That is already a research topic (\u201c${topic.question.slice(0, 80)}\u201d); it now comes first.`;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
      topicsText: (id) => topicsText(topics(this.store.db, id)),
      dropTopic: (id, n) => {
        const topic = topics(this.store.db, id)[n - 1];
        if (!topic) return `There is no topic ${n}; say \u201cresearch topics\u201d to see them.`;
        setTopicStatus(this.store.db, topic.id, "dropped");
        this.emit("team", null);
        return `Dropped: ${topic.question}`;
      },
      findingsText: (id) => this.findingsText(id),
      scanCode: (id) => this.scanCodeNow(id),
      dataSourcesText: (id) => sourcesText(listSources(this.store.db, id)),
      addDataSource: (id, text) => {
        const parsed = parseAddSource(text);
        if (!parsed) return "Say \u201cadd data source <name> api <url>\u201d, \u201c... mcp <command or url>\u201d or \u201c... folder <path>\u201d.";
        try {
          const source = addSource(this.store.db, id, parsed.name, parsed.kind, parsed.settings);
          this.emit("team", null);
          return `Added the data source ${source.name} (${source.kind}). Say \u201cdata sources\u201d to see them all.`;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
      removeDataSource: (id, n) => {
        const source = listSources(this.store.db, id)[n - 1];
        if (!source) return `There is no data source ${n}; say \u201cdata sources\u201d to see them.`;
        removeSource(this.store.db, id, source.id);
        this.emit("team", null);
        return `Removed the data source ${source.name}. The data it brought in is kept.`;
      },
      datasetsText: (id) => datasetsText(datasets(this.store.db, id)),
      syncData: (id, n) => this.syncData(id, n),
      rules: (id) => this.teamStore.rules(id),
      addRule: (id, text) => !!this.teamStore.addRule(id, text),
      forgetRule: (id, ruleId) => this.teamStore.forgetRule(id, ruleId),
      lessons: (id) => this.teamStore.lessonList(id),
      flakyTests: (id) => this.flakyTestsText(id),
      dataHealth: () => this.dataHealthText(),
      runStage: () => this.runStage().then((r) => (r.passed ? "The local stage passed; the details are in Your chat." : "The local stage found problems; they are listed in Your chat.")),
      agentHealth: () => this.agentHealthNow().then(agentHealthText),
      whatsNew: () => whatsNewPageText(this.whatsNewVersions()),
      exportSettings: () => this.exportSettingsTo().then((r) => `Saved your settings, rules, lessons, data sources and work record (no keys or sign-ins) to ${r.path}. Import it on the other PC with \u201cimport settings from <file>\u201d.`),
      importSettings: (path) => this.importSettingsFrom(path).then(importSummary),
      forgetLesson: (id, lessonId) => this.teamStore.forgetLesson(id, lessonId),
      addLesson: (id, text) => {
        this.teamStore.learn(id, [text], "you");
      },
      gitInfo: (id) => this.gitInfo(id),
      pullRequests: (id) => this.pullRequestsText(id),
      openPullRequest: (id, head, base) => this.openPullRequestFor(id, head, base),
      fixReviewComments: (id, n) => this.fixReviewComments(id, n),
      fixCi: (id, n) => this.fixCi(id, n),
      pushPrFix: (id, n) => this.pushPrFix(id, n),
      fixFailing: (id, text) => {
        selected(id);
        return this.fixFailing(text, id);
      },
      customAgents: () => this.customAgents().agents.map((a) => a.name),
      customAgentsFile: () => this.customAgentsFile(),
      setCustomAgent: (name) => this.store.set("customAgentDefault", name),
      workMap: (id) => workMapText(this.teamWorkItems(id)),
      setKeepBuilding: (id, on) => {
        selected(id);
        return this.setKeepBuilding(on, id);
      },
      setAutoMode: (id, on) => {
        this.store.set(`teamAutoMode:${id}`, on);
        this.emit("team", null);
        const end = this.teamStore.sessionBrief(id)?.endDate;
        return on
          ? `Auto mode on. When the plan is done, the team keeps improving the product${end ? ` until ${end}` : " until the session ends"}: new features that fit the plan, robustness, tests and cleaner data. It applies to Pilot from its next round; start Pilot with \u201cpilot until YYYY-MM-DD\u201d if it isn't running.`
          : "Auto mode off. When the plan is done, Pilot tells you and waits for new work.";
      },
      facts: (id, question) => this.answerFact(id, question),
      pushRepo: async (id, url, branch) => {
        const repo = this.store.team(id)?.workspace;
        if (!repo) return "Choose the project's folder first, then push.";
        const result = await pushToRepo({ repo, url, target: branch, git: this.gitBinary });
        return result.message;
      },
      agentInstalled: (agent) =>
        this.lastDetection?.find((d) => d.agent === agent)?.installed,
      setHelpers: (id, model) => {
        selected(id);
        return this.setTeamHelpers(model);
      },
      detachAvailable: !!this.launchTeamDaemon,
      onChange: () => this.emit("team", null),
    });
    this.lending = new LendingRunner({
      me: () => this.store.profile()?.id,
      gitBinary: () => this.gitBinary,
      workspace: (teamId) => {
        try {
          return this.store.team(teamId).workspace || undefined;
        } catch {
          return undefined;
        }
      },
      worktreeRoot,
      lends: (teamId) => this.lentAgents(teamId),
      adapter: (agent) => this.teamAdapters[agent],
      publish: (teamId, post) => this.network.publishRoom(teamId, post),
      log: (message) => this.emit("diagnostic", message),
    });
    const teamById = (id: string) => {
      try {
        return this.store.team(id);
      } catch {
        return null;
      }
    };
    this.agentTeam = new TeamOrchestrator({
      limits: this.limits,
      teamStore: this.teamStore,
      adapters: this.teamAdapters,
      worktreeRoot,
      gitBinary: () => this.gitBinary,
      team: teamById,
      helper: () => this.teamHelper(),
      teamWork: (id) => this.teamWorkItems(id),
      // A real usage limit: ask in Your chat whether another agent takes over.
      onAgentLimit: (teamId, agent, resetsAt) => this.askAboutLimit(teamId, agent, resetsAt),
      // Your own agents asking each other: Cobble tells you in Your chat.
      onPeerExchange: (teamId, x) => {
        const name = (who: { name: string; agent: string }) =>
          `${({ codex: "Codex", claude: "Claude", gemini: "Gemini", free: "the local model", "claude-api": "the Claude API" } as Record<string, string>)[who.agent] ?? who.agent} (${who.name})`;
        const clip = (text: string, n: number) =>
          text.length > n ? `${text.slice(0, n - 1)}…` : text;
        this.teamStore.projectChat(teamId, {
          author: "cobble",
          kind: "message",
          text: `${name(x.from)} asked ${name(x.to)} about ${x.taskId} “${clip(x.title, 60)}”: ${clip(x.question, 240)}
Answer: ${clip(x.answer, 400)}`,
        });
        this.emit("team", null);
      },
      agentLabel: (teamId, role, agent) => {
        if (agent !== "teammate") return undefined;
        const who = this.teammateRoles(teamId)[role];
        if (!who) return undefined;
        const name =
          this.store.members(teamId).find((m) => m.id === who.memberId)?.name ??
          "A teammate";
        return `${name}'s ${AGENT_NAMES[who.agent]}`;
      },
    });
    this.autopilot = new Autopilot({
      teamStore: this.teamStore,
      plannerAdapter: (teamId) => {
        const a = this.teamStore.roles(teamId).planner;
        return a ? this.memberPlannerAdapter(teamId) : null;
      },
      orchestrator: this.agentTeam,
      team: teamById,
      worktreeRoot,
      gitBinary: () => this.gitBinary,
      resolveConflict: (teamId, run) => this.resolveConflictFor(teamId, run),
      review: (teamId, run, item) => this.reviewDecision(teamId, run, item),
    });
    this.agentTeam.on("update", (runId: string) => this.emit("team", runId));
    this.phone = new PhoneNotifier(
      this.store,
      options.fetch ?? fetch,
      Date.now,
      (message) => this.emit("diagnostic", message),
    );
    // Notifications: what Cobble says in Your chat that needs you or finished.
    this.teamStore.onProjectChat = (teamId, message) => {
      if (message.author !== "cobble") return;
      const kind = notificationKind(message.text);
      if (!kind) return;
      const added = addNotification(this.store.db, { teamId, kind, text: message.text, ref: message.id, createdAt: message.createdAt });
      if (!added) return;
      this.emit("notifications", teamId);
      // Gates, questions, failures and finished runs already reach the phone
      // through the team's own alerts; these do not.
      if (["sign-in", "stage", "fix-in", "upgrade"].includes(kind))
        void this.phone.notify({ runId: "", kind: kind === "upgrade" || kind === "fix-in" ? "info" : "needs_you", message: added.text, multiline: true });
    };
    this.agentTeam.on("attention", (event: AttentionEvent) => {
      this.emit("team-attention", event);
      const teamId =
        this.teamStore.run(event.runId)?.teamId ?? this.activeTeam()?.id;
      const quiet = teamId
        ? this.store.setting<{ until: number; heartbeatAt: number } | null>(
            `teamPilotQuiet:${teamId}`,
            null,
          )
        : null;
      if (
        quiet &&
        quiet.until > Date.now() &&
        quiet.heartbeatAt > Date.now() - 12 * 3600000 &&
        !event.gate &&
        event.kind !== "needs_you"
      )
        return;
      void this.phone.notify(event).then(() => this.watchPhoneReplies());
    });
    // A gate answered on the PC makes its phone buttons stale.
    this.agentTeam.on("update", (runId: string) => {
      const snap = runId ? this.agentTeam.snapshot(runId) : null;
      if (!snap) return;
      if (!snap.run.gate) this.phone.forget(runId);
      for (const task of snap.tasks)
        if (task.state !== "needs_human") this.phone.forget(runId, task.id);
    });
    this.agentTeam.on("diagnostic", (message) =>
      this.emit("diagnostic", message),
    );
    this.collaboration = new Collaboration(this.store);
    this.bridge = new IdeBridge(
      () => this.activeTeam(),
      () => this.changed(),
      () => this.schedule(),
      async (body) => {
        const team = this.activeTeam();
        if (!team) return;
        if (body.protocolVersion !== undefined) {
          const record = this.agentEvents.receive(team, body);
          await this.drainAgentEvents();
          const current = this.activeTeam();
          if (
            !current ||
            current.id !== team.id ||
            current.workspace !== team.workspace
          )
            throw new Error("Selected agent workspace changed");
          const active = this.agentEvents.active(team.id);
          return {
            eventId: record.envelope.eventId,
            disposition: record.disposition,
            activeUntil: active.until,
            displayAgent: active.agent ?? null,
            context:
              ["session", "context"].includes(body.event) &&
              record.disposition === "accepted"
                ? agentContext(
                    current,
                    body.prompt ?? "",
                    this.store.planMemory.retrieve(current, {
                      query: body.prompt ?? "",
                    }),
                  )
                : undefined,
          };
        }
        const key = `${team.id}:${body.agent}:${body.sessionId}`;
        const contextVersion = analysisContext(
          team,
          false,
          this.store.setting(`membershipEpoch:${team.id}`, 0),
        );
        if (body.event === "output") {
          this.agentMessages.set(key, body.message ?? "");
          if (this.agentMessages.size > 32)
            this.agentMessages.delete(this.agentMessages.keys().next().value!);
        }
        if (body.event === "complete") {
          await this.ingest(body.message || this.agentMessages.get(key) || "", {
            kind: "agent_complete",
            agent: body.agent,
            sessionId: body.sessionId,
            attribution: "partial",
          });
          this.agentMessages.delete(key);
        }
        if (
          body.event === "context" ||
          (body.event === "write" &&
            this.contextVersions.get(key) !== contextVersion)
        ) {
          this.contextVersions.set(key, contextVersion);
          if (this.contextVersions.size > 64)
            this.contextVersions.delete(
              this.contextVersions.keys().next().value!,
            );
          return {
            activeUntil: this.agentEvents.active(team.id).until || undefined,
            context: agentContext(
              team,
              typeof body.prompt === "string" ? body.prompt : "",
              this.store.planMemory.retrieve(team, {
                query: typeof body.prompt === "string" ? body.prompt : "",
              }),
            ),
          };
        }
        const active = this.agentEvents.active(team.id);
        return active.until
          ? { activeUntil: active.until, displayAgent: active.agent }
          : undefined;
      },
    );
    this.network = new TeamNetwork(
      this.store,
      () => {
        if (this.closed) return;
        void this.monitor()
          .then(() => this.changed())
          .catch((error) => this.emit("diagnostic", String(error)));
      },
      secrets.protect,
      secrets.unprotect,
      options.measureCapacity,
    );
    // Shared agent room: teammates' messages, tasks for my lent agents, results.
    this.network.onRoomEvent = (teamId, kind, data) => {
      if (kind === "agent-say") {
        const say = data as RoomSay;
        const run = this.teamStore.run(say.runId);
        if (!run || run.teamId !== teamId) return; // not my run
        try {
          this.agentTeam.userMessage(run.id, say.text, { name: say.fromName });
        } catch (error) {
          this.emit(
            "diagnostic",
            `Teammate message not delivered: ${error instanceof Error ? error.message : error}`,
          );
        }
      } else if (kind === "agent-task") {
        void this.lending.receive(teamId, data as RoomTask);
      } else if (kind === "agent-result") {
        const result = data as RoomResult;
        this.roomWaiters.get(result.id)?.(result);
      }
    };
    this.agentTeam.on("chat", (message: TeamChatMessage) => {
      const run = this.teamStore.run(message.runId);
      if (!run) return;
      this.shareRoom(run.teamId, async () => {
        await this.shareRun(run.id);
        await this.network.publishRoom(run.teamId, {
          type: "chat",
          runId: run.id,
          message,
        });
      });
    });
    this.agentTeam.on("update", (runId: string) => {
      const run = runId ? this.teamStore.run(runId) : null;
      if (run) this.shareRoom(run.teamId, () => this.shareRun(run.id));
    });
  }
  readonly worktreeRoot: string;
  /** Runs tasks that teammates' planners hand to this member's lent agents. */
  readonly lending: LendingRunner;
  roomWaiters = new Map<string, (result: RoomResult) => void>();
  /** Room posts go out one at a time, in order. */
  roomQueue: Promise<unknown> = Promise.resolve();
  sharedRunStates = new Map<string, string>();
  docsRefreshedAt = new Map<string, number>();
  databaseFile = "";
  appCommit?: string;
  appCommits?: { head: string; set: Set<string> };
  gitBatches = new Map<string, GitBatch>();
  gitBatchesClosed: Promise<void> = Promise.resolve();
  mergedTips = new TipCache<Map<string, string>>();
  fixesAdded = new Set<string>();
  /** Runs the user's own git and GitHub CLI (tests replace these). */
  gitRunner: CommandRunner = (args, cwd) => commandRunner(this.gitBinary)(args, cwd);
  ghRunner: CommandRunner = commandRunner(process.env.COBBLE_GH || "gh");
  /** The local test stage: one at a time, stopped when Cobble closes. */
  stageRunner?: StageRunner;
  get stage(): StageRunner {
    return (this.stageRunner ??= new StageRunner(this.databaseFile ? join(dirname(this.databaseFile), "stage") : undefined));
  }

  /**
   * Hosts the project on this PC, checks that it answers, records the result
   * for the current commit and stops it. No AI is involved.
   */
  /** The desktop app supplies an offscreen browser for the stage; otherwise pages are read over HTTP. */
  stageDriverFactory?: () => PageDriver;
  syncing = false;
  pushServer?: import("node:http").Server;
  researching = false;

  readonly upgradeAdmissions = new Map<string, Promise<unknown>>();
  /** Agents whose CLI says it is not signed in (checked every 10 minutes). */
  /** The fetch used for web answers (tests swap it). */
  webFetch: typeof fetch = (...args) => (process.env.NODE_TEST_CONTEXT ? Promise.reject(new Error("No network in tests")) : fetch(...args));
  /** Talks to local and remote model servers (tests swap it). */
  llmFetch?: typeof fetch;
  /** Home folder to look for downloaded models in (tests swap it). */
  llmHome?: string;
  /** Runs deploy commands (tests swap it). */
  shipRunner?: import("./service-ship").ShipRunner;
  /** The desktop app saves a picture of the live preview here. */
  previewCapture?: (file: string) => Promise<void>;
  readonly signedOut = new Set<TeamAgentId>();
  /** Agents set aside because their account cannot do the work (until a time). */
  readonly unusable = new Map<TeamAgentId, { until: number; reason: string }>();

  asideLoaded = false;
  signIns = new Map<SignInAgent, SignInSession>();
  /** For tests: how sign-in commands are started. */
  signInOptions: SignInOptions = {};
  signInCheckedAt = 0;
  /**
   * The team never sits still on one problem. A paused run is tried again
   * (its roles may now be on an agent that can work); after three tries for
   * the same reason it is parked: the run is ended as failed, its plan item is
   * flagged with the reason, and Pilot moves on to other items. When no agent
   * can work at all, the team waits for the earliest usage-limit reset and
   * says when it carries on.
   */
  rescuedAt = new Map<string, number>();
  customAgentsSave: Promise<unknown> = Promise.resolve();

  crashTimer?: NodeJS.Timeout;
  runningSince = new Date().toISOString();
  /** What Cobble is doing, for the crash log. */
  doing = "starting";

  /** Only the desktop app waits for a first screen; the daemon and CLI start work at once. */
  firstScreenShown = true;
  firstScreenWork: (() => void)[] = [];
  firstScreenFallback?: NodeJS.Timeout;
  appUpdating = new Set<string>();
  appUpdateTried = new Map<string, string>();
  keepBuildingLast = new Map<string, number>();
  lastDetection?: AgentDetection[];

  readonly launchTeamDaemon?: () => void;
  readonly automationRestorers = new Set<AutomationRestorer>();
  hubInstance?: AppHub;
  get hub(): AppHub {
    return (this.hubInstance ??= new AppHub({
      teamStore: this.teamStore,
      input: async (id) => {
        if (this.teamId() !== id)
          throw new Error("Project changed; refresh the hub");
        const input = await this.teamAppHubInput();
        if (this.teamId() !== id)
          throw new Error("Project changed; refresh the hub");
        return input;
      },
      execute: async (id, action, answer) => {
        if (this.teamId() !== id)
          throw new Error("Project changed; refresh the hub");
        const run = action.runId ? this.teamRun(action.runId).run : undefined;
        const task =
          action.taskId && run
            ? this.teamStore.tasks(run.id).find((t) => t.id === action.taskId)
            : undefined;
        if (
          (run?.gate && !["clarify", "questions"].includes(run.gate.kind)) ||
          task?.target === "production" ||
          (task?.gate &&
            !["clarify", "questions", "approval"].includes(task.gate.kind))
        )
          throw new Error("Use the existing human approval or sign-in path");
        switch (action.kind) {
          case "answer":
          case "skip":
          case "approve":
          case "deny":
            if (task?.state === "needs_decision" && action.kind === "answer")
              return this.agentTeam.userMessage(
                run!.id,
                `@${task.id} ${answer}`,
              );
            return this.teamRunCommand(
              run!.id,
              action.kind === "answer" ? "done" : action.kind,
              action.taskId,
              answer,
              answer ? [answer] : undefined,
            );
          case "retry":
            return retryAppHubTarget(
              this.teamStore,
              id,
              action.taskId ?? run!.id,
              (r) => this.agentTeam.isLeasedElsewhere(r),
              (r) => this.teamRunCommand(r, "resume"),
            );
          case "review-later":
            return this.autopilot.reviewLater(
              id,
              run!,
              this.autopilotStatus(id).backlogPath ?? DEFAULT_BACKLOG,
            );
          case "recover":
            this.agentTeam.recover(new Set([run!.id]));
            return this.teamRunCommand(run!.id, "resume");
          case "retry-check": {
            if (
              !task ||
              !timeoutOnlyCheck(task.check) ||
              !run?.checkCommand ||
              !task.worktree ||
              this.agentTeam.isLeasedElsewhere(run.id)
            )
              throw new Error("Check retry is unavailable");
            const result = await runCheck(run.checkCommand, task.worktree);
            task.check = { command: run.checkCommand, ...result };
            this.teamStore.saveTask(task);
            return result;
          }
          case "restart":
            if (!this.hubRestart)
              throw new Error("Desktop restart is unavailable");
            this.ensureTeamDaemon();
            return "Restart requested with the same data";
          default:
            throw new Error("Use the existing human approval path");
        }
      },
      onChange: () => this.emit("team", null),
    }));
  }
  hubRestart?: () => void;
}

export function sanitizeBudget(budget?: Partial<TeamBudget>): Partial<TeamBudget> {
  if (!budget || typeof budget !== "object") return {};
  const out: Partial<TeamBudget> = {};
  const bounds: Record<
    Exclude<keyof TeamBudget, "maxCostUsd">,
    [number, number]
  > = {
    maxTasks: [1, 100],
    maxPlannerTurns: [1, 50],
    maxParallel: [1, 6],
    maxAttempts: [1, 5],
    wallClockMs: [60_000, 24 * 3_600_000],
    taskTimeoutMs: [60_000, 3 * 3_600_000],
  };
  for (const [key, [min, max]] of Object.entries(bounds) as [
    Exclude<keyof TeamBudget, "maxCostUsd">,
    [number, number],
  ][]) {
    const value = budget[key];
    if (typeof value === "number" && Number.isFinite(value))
      out[key] = Math.min(max, Math.max(min, Math.round(value)));
  }
  const usd = budget.maxCostUsd;
  if (typeof usd === "number" && Number.isFinite(usd))
    out.maxCostUsd =
      Math.round(Math.min(100000, Math.max(0.01, usd)) * 100) / 100;
  return out;
}
export function sanitizePolicy(
  policy?: Partial<ApprovalPolicy>,
): Partial<ApprovalPolicy> {
  if (!policy || typeof policy !== "object") return {};
  const out: Partial<ApprovalPolicy> = {};
  if (typeof policy.autoPreviewDeploy === "boolean")
    out.autoPreviewDeploy = policy.autoPreviewDeploy;
  if (typeof policy.requireApprovalForProduction === "boolean")
    out.requireApprovalForProduction = policy.requireApprovalForProduction;
  return out;
}

export function pilotStopText(reason: PilotStopReason): string {
  const messages: Record<PilotStopReason, string> = {
    end_time: "the session brief's end time was reached.",
    spend_limit: "spending limit reached.",
    nothing_left: "the planner found nothing useful left.",
    stopped: "stop requested.",
    needs_human: "a run needs you.",
    flagged: "consecutive runs were flagged for attention.",
    max_cycles: "the maximum number of cycles was reached.",
    error: "an error occurred.",
  };
  return `Pilot stopped: ${messages[reason]}`;
}

import { agentsMethods, type AgentsMethods } from "./service-agents";
import { analysisMethods, type AnalysisMethods } from "./service-analysis";
import { appMethods, type AppMethods } from "./service-app";
import { autopilotMethods, type AutopilotMethods } from "./service-autopilot";
import { researchMethods, type ResearchMethods } from "./service-research";
import { teamMethods, type TeamMethods } from "./service-team";
import { workMethods, type WorkMethods } from "./service-work";
import { workspaceMethods, type WorkspaceMethods } from "./service-workspace";
// The methods live in one file per area and are attached here, so CobbleService
// keeps the same public methods.
import { reviewMethods, type ReviewMethods } from "./service-review";
import { previewMethods, type PreviewMethods } from "./service-preview";
import { shipMethods, type ShipMethods } from "./service-ship";
import { modelsMethods, type ModelsMethods } from "./service-models";
export interface CobbleService extends AgentsMethods, AnalysisMethods, AppMethods, AutopilotMethods, ModelsMethods, PreviewMethods, ResearchMethods, ReviewMethods, ShipMethods, TeamMethods, WorkMethods, WorkspaceMethods {}
Object.assign(CobbleService.prototype, agentsMethods);
Object.assign(CobbleService.prototype, analysisMethods);
Object.assign(CobbleService.prototype, appMethods);
Object.assign(CobbleService.prototype, autopilotMethods);
Object.assign(CobbleService.prototype, researchMethods);
Object.assign(CobbleService.prototype, reviewMethods);
Object.assign(CobbleService.prototype, previewMethods);
Object.assign(CobbleService.prototype, shipMethods);
Object.assign(CobbleService.prototype, modelsMethods);
Object.assign(CobbleService.prototype, teamMethods);
Object.assign(CobbleService.prototype, workMethods);
Object.assign(CobbleService.prototype, workspaceMethods);
