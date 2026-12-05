import { guardUpgradeTask, isUpgradeRun } from "./upgrade-execution";
import { UsageLimits, memorySettings } from "./usage-limits";
/**
 * Agent Team conductor. Cobble owns the queue and the turn loop; agents never
 * talk to each other directly. See docs/internal/AGENT-TEAM-PLAN.md.
 *
 * Loop: planner turn → actions → dispatch workers (own worktrees) → capture
 * diff + plan check → wake planner with results → … until finish, a budget
 * stop, a pause or a stop. Human gates pause only the work that needs them.
 */
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { Team } from "../../shared/types";
import { validCheckCommand } from "./checks";
import { withUnavailable, type AgentAdapter } from "./adapters";
import {
  markIdle,
  endIdle,
  activeElapsedMs,
  crashIdleStart,
} from "./time-budget";
import {
  DEFAULT_BUDGET,
  DEFAULT_POLICY,
  FULL_ACCESS_ROLES,
  TERMINAL_TASK_STATES,
  type BridgeResult,
  type TeamInboxItem,
  type ApprovalPolicy,
  type TeamChatMessage,
  type RunSnapshot,
  type TeamAgentId,
  type TeamBudget,
  type TeamRole,
  type TeamRun,
  type TeamTask,
} from "./types";
import { Worktrees } from "./worktrees";
import {
  PLANNER_KEY,
  DAEMON_HANDOFF_REASON,
  type GateAnswer,
  type OrchestratorOptions,
  type OrchestratorContext,
} from "./orchestrator-context";
import * as budgets from "./budgets";
import { validRetryAfter, validMaxCost } from "./budgets";
import { plannerTurn, apply, pauseForUsage } from "./planner-turn";
import * as taskRunner from "./task-runner";
import * as gates from "./gates";
import * as leases from "./leases";
import { runningFileClashes } from "./work-map";

const PEBBLE_HOLD_NOTE = "Pebble (scheduler hold): ";
const PEBBLE_WAIT_MS = 30 * 60_000;

export {
  APPROVE_REFUSED,
  LEASE_MS,
  DAEMON_HANDOFF_REASON,
  RESTART_REASON,
  TASK_QUESTION_LIMIT,
  type GateAnswer,
  type OrchestratorOptions,
} from "./orchestrator-context";
export {
  DEFAULT_RETRY_AFTER_MINUTES,
  MAX_AUTO_RETRIES,
  validRetryAfter,
  validMaxCost,
  type RetryTimers,
} from "./budgets";

export { asksForProduction } from "./planner-turn";
export class TeamOrchestrator extends EventEmitter {
  private readonly ctx: OrchestratorContext;
  private readonly holds = new Map<
    string,
    Map<string, { deadline: number; timeoutExplained: boolean }>
  >();
  private readonly holdTimers = new Map<string, unknown>();

  private clearHoldTimer(runId: string) {
    if (this.holdTimers.has(runId))
      (this.options.timers ?? budgets.defaultRetryTimers).clear(
        this.holdTimers.get(runId),
      );
    this.holdTimers.delete(runId);
  }

  private refreshHolds(runId: string) {
    this.clearHoldTimer(runId);
    const held = this.holds.get(runId);
    if (!held) return;
    const run = this.store.run(runId);
    const tasks = this.store.tasks(runId);
    for (const id of held.keys())
      if (
        !tasks.some(
          (task) => task.id === id && !TERMINAL_TASK_STATES.has(task.state),
        )
      )
        held.delete(id);
    if (
      !held.size ||
      !run ||
      ["done", "failed", "stopped"].includes(run.state) ||
      this.ctx.state.closed
    ) {
      this.holds.delete(runId);
      return;
    }
    if (run.state !== "running" || leases.leasedElsewhere(this.ctx, run))
      return;
    const deadlines = tasks
      .filter((task) => task.state === "queued" && held.has(task.id))
      .map((task) => held.get(task.id)!.deadline);
    if (!deadlines.length) return;
    const remaining = Math.min(...deadlines) - this.now();
    const handle = (this.options.timers ?? budgets.defaultRetryTimers).set(
      () => {
        if (this.holdTimers.get(runId) !== handle) return;
        this.holdTimers.delete(runId);
        if (this.ctx.state.closed) return;
        if (this.ctx.state.quiet) {
          this.refreshHolds(runId);
          return;
        }
        this.schedule(runId);
      },
      remaining > 0 ? Math.min(1_000, remaining) : 1_000,
    );
    this.holdTimers.set(runId, handle);
  }

  private fileClash(run: TeamRun, task: TeamTask) {
    if (!this.options.teamWork || !task.files?.length) return false;
    const clashes = runningFileClashes(
      task,
      this.options.teamWork(run.teamId),
      run.id,
    );
    if (!clashes.length) return false;
    let held = this.holds.get(run.id);
    if (!held) this.holds.set(run.id, (held = new Map()));
    if (!held.has(task.id)) {
      held.set(task.id, {
        deadline: this.now() + PEBBLE_WAIT_MS,
        timeoutExplained: false,
      });
      const list = clashes
        .map(
          ({ item, files }) =>
            `${item.mine ? "you" : item.who}'s ${item.taskId}, which changes ${files.join(", ")}`,
        )
        .join("; ");
      const text = `${task.id} waits for ${list}`;
      this.say(run, {
        author: "cobble",
        kind: "message",
        text: `Pebble: ${text}`,
      });
      // Reload: an asynchronous prerequisite may have changed the run's notes.
      const fresh = this.require(run.id);
      fresh.pendingNotes.push(
        `${PEBBLE_HOLD_NOTE}${text}. It will start when the files are free, or after waiting 30 minutes.`,
      );
      fresh.wakeRequested = true;
      this.store.saveRun(fresh);
    }
    return this.now() < held.get(task.id)!.deadline ? "held" : "timeout";
  }

  private readonly adapters: Record<TeamAgentId, AgentAdapter>;
  constructor(private readonly options: OrchestratorOptions) {
    super();
    this.adapters = withUnavailable(options.adapters);
    this.ctx = {
      options: this.options,
      limits:
        options.limits ?? new UsageLimits(memorySettings(), () => this.now()),
      adapters: this.adapters,
      store: this.store,
      ownerId: this.ownerId,
      state: {
        ticks: new Map(),
        plannerBusy: new Set(),
        running: new Map(),
        runInflight: new Map(),
        inflight: new Set(),
        retryTimers: new Map(),
        active: new Map(),
        interruptedOnClose: new Set(),
        closed: false,
        quiet: 0,
      },
      emit: (event, ...args) => this.emit(event, ...args),
      now: () => this.now(),
      worktrees: (run) => this.worktrees(run),
      log: (run, kind, message, taskId) => this.log(run, kind, message, taskId),
      say: (run, message) => this.say(run, message),
      plannerOf: (run) => this.plannerOf(run),
      changed: (runId) => this.changed(runId),
      snapshot: (runId) => this.snapshot(runId),
      isLeasedElsewhere: (runId) => this.isLeasedElsewhere(runId),
      ownsRun: (runId) => this.ownsRun(runId),
      checkBridgeItem: (run, item) =>
        leases.checkBridgeItem(this.ctx, run, item),
      applyBridgeItem: (runId, item) =>
        leases.applyBridgeItem(this.ctx, runId, item),
      bridge: (runId, item, opts) => this.bridge(runId, item, opts),
      drainInbox: (runId, opts) => this.drainInbox(runId, opts),
      drainOwned: () => this.drainOwned(),
      drainOrphans: () => this.drainOrphans(),
      startInboxTimer: () => leases.startInboxTimer(this.ctx),
      userMessage: (runId, text, teammate) =>
        this.userMessage(runId, text, teammate),
      pause: (runId) => this.pause(runId),
      resume: (runId) => this.resume(runId),
      handOff: (runId, daemonId) => this.handOff(runId, daemonId),
      adoptHandoffs: (alsoOwnedBy) => this.adoptHandoffs(alsoOwnedBy),
      adopt: (run) => leases.adopt(this.ctx, run),
      keepLeases: () => this.keepLeases(),
      resumeRun: (run) => leases.resumeRun(this.ctx, run),
      setMaxCost: (runId, usd) => this.setMaxCost(runId, usd),
      setRetryAfter: (runId, minutes) => this.setRetryAfter(runId, minutes),
      armRetries: (opts) => this.armRetries(opts),
      clearRetry: (runId) => budgets.clearRetry(this.ctx, runId),
      armRetry: (run) => budgets.armRetry(this.ctx, run),
      autoResume: (runId, armedRetryAt) =>
        budgets.autoResume(this.ctx, runId, armedRetryAt),
      stop: (runId) => this.stop(runId),
      resolveGate: (runId, answer, taskId, note, answers) =>
        this.resolveGate(runId, answer, taskId, note, answers),
      recover: (only) => this.recover(only),
      usableBackup: (teamId, role, current) =>
        taskRunner.usableBackup(this.ctx, teamId, role, current),
      acceptRefusal: (task) => taskRunner.acceptRefusal(this.ctx, task),
      acceptTask: (run, task, why) =>
        taskRunner.acceptTask(this.ctx, run, task, why),
      leasedElsewhere: (run) => leases.leasedElsewhere(this.ctx, run),
      claim: (run) => leases.claim(this.ctx, run),
      heartbeat: () => leases.heartbeat(this.ctx),
      cleanup: (runId) => this.cleanup(runId),
      close: () => this.close(),
      idle: (runId) => this.idle(runId),
      runIdle: (runId) => this.runIdle(runId),
      require: (runId) => this.require(runId),
      schedule: (runId) => this.schedule(runId),
      track: (runId, promise) => this.track(runId, promise),
      tick: (runId) => this.tick(runId),
      capReached: (run) => budgets.capReached(this.ctx, run),
      pauseForCap: (runId) => budgets.pauseForCap(this.ctx, runId),
      pauseFor: (run, reason) => budgets.pauseFor(this.ctx, run, reason),
      plannerTurn: (runId) => this.plannerTurn(runId),
      mergeDependencies: (run, task, tasks) =>
        taskRunner.mergeDependencies(this.ctx, run, task, tasks),
      gateRun: (run, kind, message, questions) =>
        gates.gateRun(this.ctx, run, kind, message, questions),
      apply: (run, action) => apply(this.ctx, run, action),
      runTask: (runId, taskId) => this.runTask(runId, taskId),
    };
  }
  private get store() {
    return this.options.teamStore;
  }
  private now() {
    return this.options.now?.() ?? Date.now();
  }
  private worktrees(run: TeamRun): Worktrees {
    return new Worktrees(
      run.workspace,
      this.options.worktreeRoot,
      this.options.gitBinary?.(),
      async (taskId) => {
        if (!isUpgradeRun(run)) return null;
        const task = this.store.tasks(run.id).find((entry) => entry.id === taskId);
        if (!task?.base) return "This upgrade has no file evidence to check.";
        const wt = this.worktrees(run);
        try {
          const evidence = await wt.upgradeEvidence(wt.runPath(run.id), task.base, Worktrees.taskBranch(run.id, taskId));
          return guardUpgradeTask(this.ctx, run, task, evidence);
        } catch {
          return "The upgrade's file changes could not be checked. Its branch has been kept.";
        }
      },
    );
  }
  private log(run: TeamRun, kind: string, message: string, taskId?: string) {
    this.store.event(run.id, kind, message, taskId);
  }
  /** Posts to the run's Team Chat. */
  private say(
    run: TeamRun,
    message: Omit<TeamChatMessage, "id" | "createdAt" | "runId">,
  ) {
    const label =
      message.agent && message.role
        ? this.options.agentLabel?.(run.teamId, message.role, message.agent)
        : undefined;
    this.emit(
      "chat",
      this.store.chat({
        ...message,
        ...(label ? { agentLabel: label.slice(0, 80) } : {}),
        runId: run.id,
      }),
    );
  }
  private plannerOf(run: TeamRun): TeamAgentId | undefined {
    return run.plannerAgent ?? this.store.planner(run.teamId)?.agent;
  }
  private changed(runId: string) {
    this.emit("update", runId);
  }

  // ---------------------------------------------------------------- public

  async startRun(
    teamId: string,
    goal: string,
    budget: Partial<TeamBudget> = {},
    policy: Partial<ApprovalPolicy> = {},
    extras: {
      maxActiveRuns?: number;
      checkCommand?: string;
      /** Branch the run starts from (default: the workspace's HEAD). */
      baseRef?: string;
      /** Link the workspace's ignored node_modules into task worktrees. */
      shareDependencies?: boolean;
      /** Override the team's saved full-access roles for this run. */
      fullAccessRoles?: TeamRole[];
      detach?: boolean;
      retryAfterMinutes?: number;
    } = {},
  ): Promise<TeamRun> {
    if (this.ctx.state.closed) throw new Error("Cobble is closing");
    const maxActiveRuns = extras.maxActiveRuns ?? 1;
    if (
      !Number.isInteger(maxActiveRuns) ||
      maxActiveRuns < 1 ||
      maxActiveRuns > 4
    )
      throw new Error("maxActiveRuns must be a whole number from 1 to 4");
    const checkCommand = validCheckCommand(extras.checkCommand);
    if (extras.retryAfterMinutes !== undefined)
      validRetryAfter(extras.retryAfterMinutes);
    if (budget.maxCostUsd !== undefined)
      budget = { ...budget, maxCostUsd: validMaxCost(budget.maxCostUsd) };
    const team = this.options.team(teamId);
    if (!team) throw new Error("Choose a team first");
    if (!team.workspace) throw new Error("Choose a workspace folder first");
    const cleanGoal = goal.trim();
    if (!cleanGoal || cleanGoal.length > 4_000)
      throw new Error("Describe the goal in 1-4,000 characters");
    const members = this.store.members(teamId);
    if (!members.some((m) => m.role === "planner"))
      throw new Error("Assign an agent to the planner role first");
    if (!members.some((m) => m.role !== "planner" && m.role !== "debugger"))
      throw new Error(
        "Assign at least one worker role (coder, generator, researcher, reviewer or deployer)",
      );
    // Fail now, not halfway through a run, when an assigned CLI is missing.
    for (const agent of new Set(
      members.flatMap((m) => (m.backup ? [m.agent, m.backup] : [m.agent])),
    )) {
      const detection = await this.adapters[agent].detect();
      if (!detection.installed) {
        const held = members
          .filter((m) => m.agent === agent || m.backup === agent)
          .map((m) => m.name);
        throw new Error(
          `${agent} is assigned to ${held.join(", ")} but is not installed. Install it or assign those roles to another agent.`,
        );
      }
    }
    // Atomic across processes: the check and the reservation share one
    // database transaction, so two starters cannot both pass (finding 7).
    this.store.reserveRunStart(teamId, this.ownerId, this.now(), maxActiveRuns);
    try {
      return await this.createRun(
        teamId,
        team,
        cleanGoal,
        budget,
        policy,
        extras,
        checkCommand,
      );
    } finally {
      this.store.releaseRunStart(teamId, this.ownerId);
    }
  }

  private async createRun(
    teamId: string,
    team: Team,
    cleanGoal: string,
    budget: Partial<TeamBudget>,
    policy: Partial<ApprovalPolicy>,
    extras: {
      baseRef?: string;
      shareDependencies?: boolean;
      fullAccessRoles?: TeamRole[];
      detach?: boolean;
      retryAfterMinutes?: number;
    },
    checkCommand: string | undefined,
  ): Promise<TeamRun> {
    const id = randomUUID();
    const workspace = team.workspace;
    const wt = new Worktrees(
      workspace,
      this.options.worktreeRoot,
      this.options.gitBinary?.(),
    );
    const base = await wt.head(extras.baseRef || "HEAD");
    const prepared = await wt.prepareRun(id, base);
    if (this.ctx.state.closed) {
      await wt.removeRun(id);
      throw new Error("Cobble is closing");
    }
    const stamp = new Date(this.now()).toISOString();
    const run: TeamRun = {
      id,
      teamId,
      goal: cleanGoal,
      state: "running",
      plannerTurns: 0,
      planVersion: team.version,
      budget: { ...DEFAULT_BUDGET, ...budget },
      policy: { ...DEFAULT_POLICY, ...policy },
      baseBranch: base,
      runBranch: prepared.branch,
      approvals: [],
      invalidPlannerReplies: 0,
      pendingNotes: [],
      wakeRequested: true,
      workspace,
      briefVersion: 0,
      ...(checkCommand ? { checkCommand } : {}),
      ...(extras.retryAfterMinutes !== undefined
        ? { retryAfterMinutes: extras.retryAfterMinutes }
        : {}),
      ...(extras.shareDependencies ? { shareDependencies: true } : {}),
      ...(extras.baseRef ? { baseRef: extras.baseRef } : {}),
      fullAccessMembers: this.store
        .members(teamId)
        .filter(
          (m) =>
            FULL_ACCESS_ROLES.includes(m.role) &&
            (extras.fullAccessRoles
              ? extras.fullAccessRoles.includes(m.role)
              : m.fullAccess),
        )
        .map((m) => m.name),
      fullAccessRoles: (
        extras.fullAccessRoles ?? this.store.fullAccessRoles(teamId)
      ).filter((r) => FULL_ACCESS_ROLES.includes(r)),
      ownerId: this.ownerId,
      ownerSeen: stamp,
      createdAt: stamp,
      updatedAt: stamp,
    };
    if (extras.detach) {
      run.state = "paused";
      run.pausedReason = DAEMON_HANDOFF_REASON;
      markIdle(run, this.now());
      run.daemonHandoff = stamp;
      run.ownerId = undefined;
      run.ownerSeen = undefined;
    }
    this.store.saveRun(run);
    this.log(run, "run", `Run started: ${cleanGoal.slice(0, 200)}`);
    this.say(run, {
      author: "user",
      kind: "message",
      to: "planner",
      text: cleanGoal,
    });
    if (!extras.detach) leases.startInboxTimer(this.ctx);
    this.store.prune(teamId);
    if (!extras.detach) this.schedule(id);
    return run;
  }

  snapshot(runId: string): RunSnapshot | null {
    return this.store.snapshot(runId);
  }

  isLeasedElsewhere(runId: string): boolean {
    return leases.isLeasedElsewhere(this.ctx, runId);
  }
  ownsRun(runId: string): boolean {
    return leases.ownsRun(this.ctx, runId);
  }

  bridge(
    runId: string,
    item: TeamInboxItem,
    opts: { schedule?: boolean } = {},
  ): BridgeResult {
    return leases.bridge(this.ctx, runId, item, opts);
  }

  drainInbox(runId?: string, opts: { force?: boolean } = {}): number {
    return leases.drainInbox(this.ctx, runId, opts);
  }

  drainOwned() {
    return leases.drainOwned(this.ctx);
  }

  drainOrphans(): number {
    return leases.drainOrphans(this.ctx);
  }

  /**
   * A message the user typed in the Team Chat. Plain text goes to the
   * planner, which wakes up for it even while workers are busy.
   * "@codex ..." / "@coder ..." / "@T2 ..." is addressed to that task: if it
   * is waiting on a question, the message answers it directly; otherwise the
   * planner passes it on.
   */
  userMessage(
    runId: string,
    text: string,
    /**
     * A teammate in a shared room (not the run's owner). Their message
     * always goes to the planner as a teammate's suggestion: it never answers
     * a worker directly.
     */
    teammate?: { name: string },
  ): TeamChatMessage {
    return gates.userMessage(this.ctx, runId, text, teammate);
  }

  /** A short note from Cobble in the run's Team Chat. */
  /**
   * A role was given to another agent. Running work follows from its next
   * turn: a new planner takes over with a fresh session and a hand-over note
   * (like a backup planner); queued tasks of a worker role move to the new
   * agent. A task that is already running finishes on its agent.
   * `previous` is the role's agent before the change (the store already
   * holds the new one). Returns how many runs and tasks changed.
   */
  roleChanged(
    teamId: string,
    role: TeamRole,
    agent: TeamAgentId,
    previous?: TeamAgentId,
  ): number {
    let changed = 0;
    for (const run of this.store.runs(teamId)) {
      if (["done", "failed", "stopped"].includes(run.state)) continue;
      if (role === "planner") {
        const from = run.plannerAgent ?? previous;
        if (!from || from === agent) continue;
        run.plannerAgent = agent;
        if (from) run.plannerSwitchedFrom = from;
        run.plannerSessionId = undefined;
        run.pendingNotes.push(
          `You are taking over as planner: the user moved the planner role${from ? ` from ${from}` : ""} to you. Continue the run from the status below.`,
        );
        run.wakeRequested = true;
        this.store.saveRun(run);
        this.log(run, "planner", `The user moved the planner role${from ? ` from ${from}` : ""} to ${agent}`);
        changed++;
        if (run.state === "running") this.ctx.schedule(run.id);
      } else {
        let moved = 0;
        for (const task of this.store.tasks(run.id)) {
          if (task.role !== role || task.state !== "queued" || task.agent === agent)
            continue;
          task.agent = agent;
          task.sessionId = undefined;
          this.store.saveTask(task);
          moved++;
        }
        if (moved) {
          this.log(run, "task", `${moved} queued ${role} task${moved === 1 ? "" : "s"} moved to ${agent}`);
          changed += moved;
        }
      }
      this.changed(run.id);
    }
    return changed;
  }

  /**
   * An instruction Cobble's chat passes to the running team's planner. The
   * user has already had a reply in the chat; the planner acts on it.
   */
  forwardFromChat(runId: string, instruction: string, original: string): void {
    const run = this.require(runId);
    if (["done", "failed", "stopped"].includes(run.state)) return;
    run.pendingNotes.push(
      `The user wrote in the chat (Cobble already replied): "${original.slice(0, 1_500)}". For you: ${instruction.slice(0, 1_500)}`,
    );
    run.wakeRequested = true;
    this.store.saveRun(run);
    this.log(run, "chat", `Passed on from the chat: ${instruction.slice(0, 200)}`);
    this.changed(runId);
    this.ctx.schedule(runId);
  }

  cobbleNote(runId: string, text: string): void {
    this.say(this.require(runId), { author: "cobble", kind: "message", text });
  }

  pause(runId: string) {
    const run = this.require(runId);
    // Already paused but waiting to auto-resume after a usage limit: a pause
    // from the user cancels that retry, so nothing restarts on its own.
    if (run.state === "paused" && run.retryAt) {
      budgets.clearRetry(this.ctx, runId);
      run.retryAt = undefined;
      run.retryKind = undefined;
      run.retryPausedAt = undefined;
      run.pausedReason = "Paused by you (the automatic retry was cancelled)";
      this.store.saveRun(run);
      this.log(run, "run", "Paused by you; the automatic retry was cancelled.");
      this.changed(runId);
      return run;
    }
    if (run.state !== "running") return run;
    markIdle(run, this.now());
    run.state = "paused";
    run.pausedReason = "Paused by you";
    this.store.saveRun(run);
    this.log(run, "run", "Paused. Running tasks finish; nothing new starts.");
    this.clearHoldTimer(runId);
    this.changed(runId);
    return run;
  }

  resume(runId: string) {
    let run = this.require(runId);
    // A manual resume tries again even before a recorded reset time.
    const agents = new Set<TeamAgentId>([
      ...(this.plannerOf(run) ? [this.plannerOf(run)!] : []),
      ...this.store
        .tasks(runId)
        .filter((t) => !TERMINAL_TASK_STATES.has(t.state))
        .map((t) => t.agent),
    ]);
    for (const agent of agents) this.ctx.limits.clearLimitHit(agent);
    // A run left "running" by a Cobble process that is gone (crash, closed
    // terminal): recover it like app startup does, then resume normally.
    // Otherwise `team resume` saw "running", did nothing and exited.
    const orphaned =
      !this.ctx.state.active.get(runId) &&
      (run.state === "running" ||
        this.store.tasks(runId).some((t) => t.state === "running"));
    if (orphaned && !["done", "failed", "stopped"].includes(run.state)) {
      if (leases.leasedElsewhere(this.ctx, run))
        throw new Error(
          "Another Cobble window or terminal is driving this run. Resume it there, or close it first.",
        );
      this.recover(new Set([runId]));
      run = this.require(runId);
    }
    if (run.state !== "paused") return run;
    budgets.clearRetry(this.ctx, runId);
    if (
      !run.idleSince &&
      run.retryPausedAt &&
      Number.isFinite(Date.parse(run.retryPausedAt))
    )
      markIdle(run, this.now(), Date.parse(run.retryPausedAt));
    run.retryAt = undefined;
    run.retryKind = undefined;
    run.retryPausedAt = undefined;
    leases.resumeRun(this.ctx, run);
    this.log(run, "run", "Resumed");
    return run;
  }

  handOff(runId: string, daemonId?: string): TeamRun {
    return leases.handOff(this.ctx, runId, daemonId);
  }

  adoptHandoffs(alsoOwnedBy?: string): string[] {
    return leases.adoptHandoffs(this.ctx, alsoOwnedBy);
  }

  keepLeases(): string[] {
    return leases.keepLeases(this.ctx);
  }

  setMaxCost(runId: string, usd: number | null): TeamRun {
    return budgets.setMaxCost(this.ctx, runId, usd);
  }

  setRetryAfter(runId: string, minutes: number): TeamRun {
    return budgets.setRetryAfter(this.ctx, runId, minutes);
  }

  armRetries(opts: { ownedOnly?: boolean } = {}): void {
    return budgets.armRetries(this.ctx, opts);
  }

  stop(runId: string) {
    const run = this.require(runId);
    if (["done", "failed", "stopped"].includes(run.state)) return run;
    budgets.clearRetry(this.ctx, runId);
    run.retryAt = undefined;
    run.retryKind = undefined;
    run.retryPausedAt = undefined;
    // Also abort an in-flight planner turn so its late reply cannot act.
    this.ctx.state.running.get(`${runId}:${PLANNER_KEY}`)?.abort();
    for (const task of this.store.tasks(runId)) {
      this.ctx.state.running.get(`${runId}:${task.id}`)?.abort();
      if (!TERMINAL_TASK_STATES.has(task.state)) {
        task.state = "cancelled";
        task.error = "Run stopped";
        task.finishedAt = new Date(this.now()).toISOString();
        this.store.saveTask(task);
      }
    }
    endIdle(run, this.now());
    run.state = "stopped";
    this.clearHoldTimer(runId);
    this.holds.delete(runId);
    run.gate = undefined;
    this.store.saveRun(run);
    this.log(run, "run", "Stopped by you. Worktrees and branches are kept.");
    this.changed(runId);
    return run;
  }

  /** Answers a human gate on the run (taskId omitted) or on one task. */
  resolveGate(
    runId: string,
    answer: GateAnswer,
    taskId?: string,
    note = "",
    /** Answers to an intake ("questions") gate, in question order. */
    answers: string[] = [],
  ) {
    return gates.resolveGate(this.ctx, runId, answer, taskId, note, answers);
  }

  /**
   * After a restart: never relaunch agents; pause and let the user resume.
   * `only` limits recovery to runs this process was driving, so closing one
   * Cobble process (e.g. a CLI status call) never pauses another's run.
   */
  recover(only?: ReadonlySet<string>) {
    return leases.recover(this.ctx, only);
  }

  async cleanup(runId: string) {
    const run = this.require(runId);
    if (!["done", "failed", "stopped"].includes(run.state))
      throw new Error("Stop the run before removing its worktrees");
    await this.worktrees(run).removeRun(run.id);
    this.log(run, "run", "Worktrees removed. Branches are kept.");
  }

  async close() {
    for (const runId of this.holdTimers.keys()) this.clearHoldTimer(runId);
    this.holds.clear();
    for (const runId of this.ctx.state.retryTimers.keys())
      budgets.clearRetry(this.ctx, runId);
    this.ctx.state.closed = true;
    clearInterval(this.ctx.state.leaseTimer);
    clearInterval(this.ctx.state.inboxTimer);
    this.ctx.state.interruptedOnClose = new Set(
      [...this.ctx.state.active].filter(([, n]) => n > 0).map(([id]) => id),
    );
    for (const controller of this.ctx.state.running.values())
      controller.abort();
    await Promise.allSettled([...this.ctx.state.inflight]);
    // Only runs that had agents in flight here were interrupted by closing.
    this.recover(this.ctx.state.interruptedOnClose);
  }

  /** Identifies this Cobble process in run leases. */
  readonly ownerId = randomUUID();

  /** Resolves once no planner turn or task of this run is in flight. */
  async idle(runId?: string) {
    for (;;) {
      const busy = [...this.ctx.state.inflight];
      const tick = runId ? this.ctx.state.ticks.get(runId) : undefined;
      if (!busy.length && !tick) return;
      await Promise.allSettled([...busy, tick]);
    }
  }

  async runIdle(runId: string) {
    for (;;) {
      const busy = [...(this.ctx.state.runInflight.get(runId) ?? [])];
      const tick = this.ctx.state.ticks.get(runId);
      if (!busy.length && !tick) return;
      await Promise.allSettled([...busy, tick]);
    }
  }

  // ---------------------------------------------------------------- loop

  private require(runId: string): TeamRun {
    const run = this.store.run(runId);
    if (!run) throw new Error("Unknown team run");
    return run;
  }

  schedule(runId: string) {
    if (this.ctx.state.quiet) return;
    if (this.ctx.state.closed) return;
    const prior = this.ctx.state.ticks.get(runId) ?? Promise.resolve();
    const next = prior
      .then(() => this.tick(runId))
      .catch((error) => {
        this.emit("diagnostic", `Team run ${runId}: ${error}`);
      })
      .finally(() => {
        this.refreshHolds(runId);
        if (this.ctx.state.ticks.get(runId) === next)
          this.ctx.state.ticks.delete(runId);
      });
    this.ctx.state.ticks.set(runId, next);
    this.changed(runId);
  }

  private track<T>(runId: string, promise: Promise<T>) {
    this.ctx.state.inflight.add(promise);
    const runPromises =
      this.ctx.state.runInflight.get(runId) ?? new Set<Promise<unknown>>();
    runPromises.add(promise);
    this.ctx.state.runInflight.set(runId, runPromises);
    this.ctx.state.active.set(
      runId,
      (this.ctx.state.active.get(runId) ?? 0) + 1,
    );
    void promise.finally(() => {
      this.ctx.state.inflight.delete(promise);
      runPromises.delete(promise);
      if (!runPromises.size) this.ctx.state.runInflight.delete(runId);
      this.ctx.state.active.set(
        runId,
        (this.ctx.state.active.get(runId) ?? 1) - 1,
      );
    });
    return promise;
  }

  private async tick(runId: string) {
    if (this.ctx.state.closed) return;
    let run = this.store.run(runId);
    if (!run || !["running", "needs_human"].includes(run.state)) return;
    // Only the process holding the lease drives a run (review finding 7).
    if (leases.leasedElsewhere(this.ctx, run)) return;
    if (run.ownerId !== this.ownerId) {
      if (run.state === "running" && run.ownerId) {
        const now = this.now();
        markIdle(run, now, crashIdleStart(run, now));
        endIdle(run, now);
      }
      leases.claim(this.ctx, run);
      this.store.saveRun(run);
    }
    this.drainInbox(runId);
    run = this.require(runId);
    if (activeElapsedMs(run, this.now()) > run.budget.wallClockMs) {
      budgets.pauseFor(this.ctx, run, "Time budget used up");
      return;
    }
    if (budgets.capReached(this.ctx, run)) {
      budgets.pauseForCap(this.ctx, runId);
      return;
    }
    const tasks = this.store.tasks(runId);
    // 1. Cancel tasks whose dependencies can no longer succeed.
    for (const task of tasks) {
      if (task.state !== "queued") continue;
      const bad = task.dependsOn.find((dep) => {
        const d = tasks.find((t) => t.id === dep);
        return d && ["failed", "cancelled"].includes(d.state);
      });
      if (bad) {
        task.state = "cancelled";
        task.error = `Dependency ${bad} did not finish`;
        task.finishedAt = new Date(this.now()).toISOString();
        this.store.saveTask(task);
        this.log(
          run,
          "task",
          `${task.id} cancelled: dependency ${bad} did not finish`,
          task.id,
        );
      }
    }
    // 2. Start ready tasks (only while the run is actively running).
    if (run.state === "running") {
      let active = tasks.filter((t) => t.state === "running").length;
      for (const task of tasks) {
        if (active >= run.budget.maxParallel) break;
        if (task.state !== "queued") continue;
        const ready = task.dependsOn.every(
          (dep) => tasks.find((t) => t.id === dep)?.state === "done",
        );
        if (!ready) continue;
        if (this.fileClash(run, task) === "held") continue;
        if (this.ctx.limits.status(task.agent).stopped) {
          const backup = await taskRunner.usableBackup(
            this.ctx,
            run.teamId,
            task.role,
            task.agent,
            task.member,
          );
          if (this.require(runId).state !== "running") return;
          if (
            backup &&
            !task.switchedFrom &&
            !this.ctx.limits.status(backup).stopped
          ) {
            task.switchedFrom = task.agent;
            task.agent = backup;
            task.sessionId = undefined;
            this.store.saveTask(task);
            this.log(
              run,
              "limits",
              `${task.id}: new work goes to backup ${backup}`,
              task.id,
            );
          } else {
            continue;
          }
        }
        // Dependents must see their dependencies' files: merge them first.
        const blocked = await taskRunner.mergeDependencies(
          this.ctx,
          run,
          task,
          tasks,
        );
        run = this.require(runId);
        const current = this.store.tasks(runId);
        if (
          this.ctx.state.closed ||
          this.ctx.state.quiet ||
          run.state !== "running" ||
          leases.leasedElsewhere(this.ctx, run)
        )
          return;
        if (activeElapsedMs(run, this.now()) > run.budget.wallClockMs) {
          budgets.pauseFor(this.ctx, run, "Time budget used up");
          return;
        }
        if (budgets.capReached(this.ctx, this.require(runId))) {
          budgets.pauseForCap(this.ctx, runId);
          return;
        }
        if (blocked) {
          task.state = "cancelled";
          task.error = blocked;
          task.finishedAt = new Date(this.now()).toISOString();
          this.store.saveTask(task);
          this.log(run, "merge", `${task.id} not started: ${blocked}`, task.id);
          continue;
        }
        if (
          current.find((t) => t.id === task.id)?.state !== "queued" ||
          !task.dependsOn.every(
            (dep) => current.find((t) => t.id === dep)?.state === "done",
          ) ||
          this.ctx.limits.status(task.agent).stopped ||
          current.filter((t) => t.state === "running").length >=
            run.budget.maxParallel
        )
          continue;
        const clash = this.fileClash(run, task);
        if (clash === "held") continue;
        active++;
        task.state = "running";
        task.startedAt = new Date(this.now()).toISOString();
        this.store.saveTask(task);
        const hold = this.holds.get(runId)?.get(task.id);
        if (clash === "timeout" && hold && !hold.timeoutExplained) {
          hold.timeoutExplained = true;
          this.say(run, {
            author: "cobble",
            kind: "message",
            text: `Pebble: ${task.id} started anyway after waiting 30 minutes for shared files; the other work is still running.`,
          });
        }
        void this.track(run.id, this.runTask(run.id, task.id));
      }
    }
    if (
      this.require(runId).state === "running" &&
      !this.store.tasks(runId).some((t) => t.state === "running")
    ) {
      const ready = this.store
        .tasks(runId)
        .filter(
          (t) =>
            t.state === "queued" &&
            t.dependsOn.every(
              (d) =>
                this.store.tasks(runId).find((x) => x.id === d)?.state ===
                "done",
            ),
        );
      if (
        ready.length &&
        ready.every((t) => this.ctx.limits.status(t.agent).stopped)
      ) {
        pauseForUsage(
          this.ctx,
          this.require(runId),
          ready.map((t) => t.agent),
        );
        return;
      }
    }
    // 3. Wake the planner once current work has settled.
    run = this.require(runId);
    const fresh = this.store.tasks(runId);
    // A question a teammate is answering counts as work in progress.
    const runningNow = fresh.some(
      (t) =>
        t.state === "running" ||
        (t.state === "needs_decision" && !!t.question?.to),
    );
    const undelivered = fresh.filter(
      (t) => !t.delivered && TERMINAL_TASK_STATES.has(t.state),
    );
    const startable = fresh.some((t) => t.state === "queued");
    const waitingOnUser = fresh.some((t) => t.state === "needs_human");
    // A worker's question blocks it, so the planner answers right away.
    const newQuestions = fresh.some(
      (t) =>
        t.state === "needs_decision" && t.question && !t.question.delivered,
    );
    if (
      run.state === "running" &&
      !this.ctx.state.plannerBusy.has(runId) &&
      (newQuestions ||
        run.pendingNotes.some((note) => note.startsWith(PEBBLE_HOLD_NOTE)) ||
        run.userWaiting ||
        (!runningNow &&
          (run.wakeRequested ||
            undelivered.length > 0 ||
            (!startable && !waitingOnUser))))
    ) {
      this.ctx.state.plannerBusy.add(runId);
      void this.track(
        runId,
        this.plannerTurn(runId).finally(() => {
          this.ctx.state.plannerBusy.delete(runId);
          this.schedule(runId);
        }),
      );
    }
  }

  private async plannerTurn(runId: string) {
    return plannerTurn(this.ctx, runId);
  }

  private async runTask(runId: string, taskId: string) {
    return taskRunner.runTask(this.ctx, runId, taskId);
  }
}
