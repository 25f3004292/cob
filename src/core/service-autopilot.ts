/**
 * CobbleService methods: autopilot. Attached to CobbleService's
 * prototype in service.ts, so callers use them as before.
 */
import { SELF_UPDATE } from "../shared/edition";
import { pilotItemMatches } from "./team/pilot";
import { PR_FIX_PREFIX } from "./team/types";
import { detectProjectChecks, relatedTests } from "./team/smart-check";
import { existsSync } from "node:fs";
import { AUTO_CHECK } from "./team/smart-check";
import { factAnswer } from "./team/facts";
import { execFile } from "node:child_process";
import type { ScreenCheck } from "./team-screen-check";
import { promisify } from "node:util";
import { AutomationRestorer } from "./team/automation";
import { type StoppedSession } from "./team/control-center";
import { openBacklogItems } from "./team/autopilot";
import { promote, type PromoteResult, type PromoteSteps } from "./team/promote";
import { runPilot as executePilot, pilotEndTime, pilotDigestKind, type PilotDeps } from "./team/pilot";
import { planText } from "./team/prompts";
import { collectDigestInput, shortDigest } from "./team/digest";
import { summarizeDigest } from "./team/helper-presentations";
import { runCostUsd } from "./team/usage";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { AUTOPILOT_BRANCH, Autopilot, validBacklogPath } from "./team/autopilot";
import { runCheck, validCheckCommand } from "./team/checks";
import { DAEMON_HANDOFF_REASON } from "./team/orchestrator";
import { DAEMON_HEARTBEAT_MS } from "./team/daemon";
import { TEAM_ROLES, type TeamRun } from "./team/types";
import type { AutopilotOptions, AutopilotStatus } from "../shared/types";
import type { CobbleService } from "./service";
import { DEFAULT_BACKLOG, sanitizeBudget, pilotStopText } from "./service";
import type { RoadmapProposal } from "../shared/types";

export interface AutopilotMethods {
  /**
   * A newer Cobble built from the team's finished work, waiting for a
   * restart; null when the running app is already that version.
   */
  appUpdate(this: CobbleService, teamId?: string, runningCommit?: string): { commit: string; at: string; items: string[] } | null;
  /**
   * Finished work lands on cobble/autopilot. This brings it into the
   * workspace's own branch (after typecheck, tests and build pass, via
   * promote) and, when the workspace is the running app itself, rebuilds the
   * app so a restart shows the changes. Each new commit is tried once.
   */
  updateAppTick(this: CobbleService, opts?: {
      teamId?: string;
      appRoot?: string;
      build?: (cwd: string) => Promise<{ passed: boolean; output: string }>;
      screenCheck?: ScreenCheck;
      promote?: (teamId: string) => Promise<Pick<PromoteResult, "status" | "from" | "to" | "message">>;
    }): Promise<string>;
  /** The build plan in a few plain lines, for Cobble's answers. */
  buildPlanText(this: CobbleService, teamId?: string): Promise<string>;
  /**
   * Keep building: while on, Cobble keeps the team working (Pilot until the
   * session's end date with auto mode, or Autopilot through the backlog) and
   * restarts it by itself after an app restart or a crash. It only waits when
   * someone must answer something.
   */
  keepBuilding(this: CobbleService, teamId?: string): boolean;
  /** The Keep building button: switches it and says what happened in Your chat. */
  toggleKeepBuilding(this: CobbleService, on: boolean): Promise<{ on: boolean; message: string }>;
  setKeepBuilding(this: CobbleService, on: boolean, teamId?: string): Promise<string>;
  /**
   * Starts the team's work again when Keep building is on and nothing drives
   * it. At most once every 5 minutes (unless forced); never while a run waits
   * for the user.
   */
  keepBuildingTick(this: CobbleService, teamId?: string, force?: boolean): Promise<string>;
  /**
   * Finished runs whose backlog item is still open (for example a run that
   * finished while nothing was driving Autopilot) are merged and ticked.
   */
  reconcileFinishedRuns(this: CobbleService, teamId?: string): Promise<number>;
  idleAutopilot(this: CobbleService, teamId: string): AutopilotStatus;
  autopilotStatus(this: CobbleService, teamId?: string): AutopilotStatus;
  planRoadmap(this: CobbleService, goal: unknown, options?: { backlogPath?: string; items?: number }): Promise<RoadmapProposal>;
  addRoadmap(this: CobbleService, goal: unknown, items: unknown, backlogPath?: string, opts?: { front?: boolean }): Promise<{ commit: string; added: string[]; }>;
  teamPromotions(this: CobbleService, teamId?: string): (Pick<PromoteResult, "status" | "message" | "target" | "to" | "at"> & { steps: { name: string; passed: boolean; output: string; }[]; })[];
  promoteTeam(this: CobbleService, opts?: {
      to?: string;
      smoke?: boolean;
      signal?: AbortSignal;
      steps?: Partial<PromoteSteps>;
      run?: Parameters<typeof promote>[0]["run"];
    }, teamId?: string): Promise<PromoteResult>;
  runPilot(this: CobbleService, options: AutopilotOptions, hooks?: {
      signal?: AbortSignal;
      status?: AutopilotStatus;
      onCycle?: PilotDeps["onCycle"];
    }, teamId?: string): Promise<{
    cycles: number;
    stoppedReason: import("./team/pilot").PilotStopReason;
  }>;
  recoveryStatusText(this: CobbleService): string;
  recordAutomation(this: CobbleService, teamId: string, options: AutopilotOptions): void;
  updateAutomationRuns(this: CobbleService, teamId: string, runs: { runId: string; item?: string }[]): void;
  heartbeatAutomation(this: CobbleService, teamId: string): boolean;
  clearAutomation(this: CobbleService, teamId: string): void;
  automationRestorer(this: CobbleService): AutomationRestorer;
  startAutopilot(this: CobbleService, options?: AutopilotOptions, teamId?: string): Promise<AutopilotStatus>;
  stopAutopilot(this: CobbleService): AutopilotStatus;
  runAutopilot(this: CobbleService, teamId: string, status: AutopilotStatus, maxRuns: number, options: AutopilotOptions, signal: AbortSignal): Promise<string>;
  waitForAutopilotRun(this: CobbleService, runId: string, signal: AbortSignal): Promise<TeamRun | undefined>;
  completeAutopilotRun(this: CobbleService, runId: string, opts?: { item?: string; backlogPath?: string }): Promise<{ status: "no_changes" | "conflict" | "incomplete" | "check_failed" | "failed" | "skipped"; message: string; deferred?: boolean; } | { status: "merged"; message: string; } | { status: "held"; message: string; }>;
}

export const autopilotMethods: AutopilotMethods = {

  /**
   * A newer Cobble built from the team's finished work, waiting for a
   * restart; null when the running app is already that version.
   */
  appUpdate(this: CobbleService, 
    teamId: string = this.teamId(),
    runningCommit?: string,
  ): { commit: string; at: string; items: string[] } | null {
    const ready = this.store.setting<{ commit: string; at: string; items: string[] } | null>(
      `teamAppUpdate:${teamId}`,
      null,
    );
    if (!ready || (runningCommit && ready.commit === runningCommit)) return null;
    return ready;
  },

  /**
   * Finished work lands on cobble/autopilot. This brings it into the
   * workspace's own branch (after typecheck, tests and build pass, via
   * promote) and, when the workspace is the running app itself, rebuilds the
   * app so a restart shows the changes. Each new commit is tried once.
   */
  async updateAppTick(this: CobbleService, 
    opts: {
      teamId?: string;
      appRoot?: string;
      build?: (cwd: string) => Promise<{ passed: boolean; output: string }>;
      screenCheck?: ScreenCheck;
      promote?: (teamId: string) => Promise<Pick<PromoteResult, "status" | "from" | "to" | "message">>;
    } = {},
  ): Promise<string> {
    // The public edition does not update Cobble itself.
    if (!SELF_UPDATE) return "off";
    const teamId = opts.teamId ?? this.teamId();
    const workspace = this.store.team(teamId)?.workspace;
    if (!workspace || this.appUpdating.has(teamId)) return "idle";
    const git = async (...args: string[]) =>
      (
        await promisify(execFile)(this.gitBinary, ["-C", workspace, ...args], {
          windowsHide: true,
          timeout: 30_000,
        })
      ).stdout.trim();
    let head: string;
    let ahead: string;
    try {
      head = await git("rev-parse", "HEAD");
      ahead = await git("rev-parse", "--verify", "--quiet", `${AUTOPILOT_BRANCH}^{commit}`);
      if (head === ahead) return "up to date";
      await git("merge-base", "--is-ancestor", head, ahead);
    } catch {
      return "nothing new";
    }
    if (this.appUpdateTried.get(teamId) === ahead) return "already tried";
    this.appUpdateTried.set(teamId, ahead);
    this.appUpdating.add(teamId);
    try {
      const result = await (opts.promote ?? ((id) => this.promoteTeam({}, id)))(teamId);
      if (result.status === "failed") await this.fixFailedUpdate(teamId, result).catch(() => undefined);
      if (result.status !== "promoted") return result.status;
      const items = (
        await git("log", "--format=%s", `${result.from ?? head}..${result.to ?? ahead}`).catch(() => "")
      )
        .split(/\r?\n/)
        .map((line) => /^autopilot: done: (.+?)(?: \(run [0-9a-f]+\))?$/.exec(line)?.[1])
        .filter((item): item is string => !!item)
        .map((item) => item.split(/: /)[0]!.slice(0, 80));
      const samePath = (a: string, b: string) =>
        resolve(a).replace(/\\/g, "/").toLowerCase() === resolve(b).replace(/\\/g, "/").toLowerCase();
      if (!opts.appRoot || !samePath(opts.appRoot, workspace)) return "promoted";
      this.store.set(`teamAppUpdate:${teamId}`, null);
      const built = await (opts.build ?? ((cwd) => runCheck("npm run build", cwd, 10 * 60_000)))(workspace);
      if (!built.passed) {
        this.teamStore.projectChat(teamId, {
          author: "cobble",
          kind: "message",
          text: `The team's new work is in, but rebuilding the app failed, so you keep the current version for now.\n${built.output.slice(-600)}`,
        });
        this.emit("team", null);
        return "build failed";
      }
      const ready = { commit: result.to ?? ahead, at: new Date().toISOString(), items };
      let screenshot: string;
      try {
        ({ screenshot } = await (opts.screenCheck ?? this.screenCheck)({
          commit: ready.commit,
          dataFolder: this.dataFolder,
        }));
      } catch {
        this.store.set(`teamAppUpdate:${teamId}`, null);
        this.teamStore.projectChat(teamId, {
          author: "cobble",
          kind: "message",
          text: "The team's new work is in, but the new version did not open. You keep the current version for now.",
        });
        this.emit("team", null);
        return "screen check failed";
      }
      this.store.set(`teamAppUpdate:${teamId}`, ready);
      this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        screenshot,
        text: [
          "A new version of Cobble is ready with the team's finished work" + (items.length ? ":" : "."),
          ...items.map((item) => `- ${item}`),
          "Press **Restart to update** to start using it.",
        ].join("\n"),
      });
      this.emit("team", null);
      return "ready";
    } catch (error) {
      return `failed: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      this.appUpdating.delete(teamId);
    }
  },

  /** The build plan in a few plain lines, for Cobble's answers. */
  async buildPlanText(this: CobbleService, teamId: string = this.teamId()): Promise<string> {
    const plan = await this.teamBuildPlan(teamId);
    return factAnswer({ topic: "plan" }, { plan, members: [], doneItems: [], doneRuns: [] });
  },

  /**
   * Keep building: while on, Cobble keeps the team working (Pilot until the
   * session's end date with auto mode, or Autopilot through the backlog) and
   * restarts it by itself after an app restart or a crash. It only waits when
   * someone must answer something.
   */
  keepBuilding(this: CobbleService, teamId: string = this.teamId()): boolean {
    return this.store.setting<boolean>(`teamKeepBuilding:${teamId}`, false) === true;
  },

  /** The Keep building button: switches it and says what happened in Your chat. */
  async toggleKeepBuilding(this: CobbleService, on: boolean): Promise<{ on: boolean; message: string }> {
    const teamId = this.teamId();
    const message = await this.setKeepBuilding(on, teamId);
    this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text: message });
    this.emit("team", null);
    return { on: this.keepBuilding(teamId), message };
  },

  async setKeepBuilding(this: CobbleService, on: boolean, teamId: string = this.teamId()): Promise<string> {
    this.store.set(`teamKeepBuilding:${teamId}`, on);
    this.emit("team", null);
    if (!on) {
      if (this.autopilotStatus(teamId).active && teamId === this.teamId())
        this.stopAutopilot();
      return "Keep building is off. The team finishes what it is doing and then stops.";
    }
    const started = await this.keepBuildingTick(teamId, true);
    return started;
  },

  /**
   * Starts the team's work again when Keep building is on and nothing drives
   * it. At most once every 5 minutes (unless forced); never while a run waits
   * for the user.
   */
  async keepBuildingTick(this: CobbleService, teamId: string = this.teamId(), force: boolean = false): Promise<string> {
    // The watchdog speaks whether or not Keep building is on.
    await this.watchStuckWork(teamId).catch(() => undefined);
    // Background jobs that must run while the team works, not only when it
    // is idle: limit switch-backs, notices, data syncs and research.
    await this.refreshSignIns().catch(() => undefined);
    this.rolesByAvailability(teamId);
    await this.autoRetryFailedTasks(teamId).catch(() => 0);
    // Runs stuck on the same problem are parked so other work goes ahead,
    // also while Pilot is running (at most every 5 minutes).
    if (this.keepBuilding(teamId) && Date.now() - (this.rescuedAt.get(teamId) ?? 0) >= 5 * 60_000) {
      this.rescuedAt.set(teamId, Date.now());
      await this.rescueStuckRuns(teamId).catch(() => 0);
    }
    await this.flakyFixTick(teamId).catch(() => 0);
    try {
      this.tidyDataTick();
    } catch {
      /* tidying never stops the team */
    }
    this.announcePrFixes(teamId);
    this.switchBackAfterLimit(teamId);
    void this.syncDueSources(teamId).catch(() => 0);
    void this.researchTick(teamId).catch(() => null);
    await this.announceFixesIn(teamId).catch(() => 0);
    if (!this.keepBuilding(teamId)) return "Keep building is off.";
    await this.reconcileFinishedRuns(teamId).catch(() => 0);
    if (this.autopilotStatus(teamId).active)
      return "Keep building is on. The team is already working.";
    const waitingForYou = this.teamStore
      .runs(teamId)
      .some((r) => r.state === "needs_human");
    if (waitingForYou)
      return "Keep building is on. A run is waiting for your answer; work carries on once you reply.";
    const last = this.keepBuildingLast.get(teamId) ?? 0;
    if (!force && Date.now() - last < 5 * 60_000) return "Keep building is on.";
    this.keepBuildingLast.set(teamId, Date.now());
    if (teamId !== this.teamId()) return "Keep building is on for another project.";
    // Paused work (for example after Cobble was closed) is resumed first;
    // Autopilot then adopts the resumed backlog runs, so no slot stays idle.
    const runs = this.teamStore.runs(teamId);
    const paused = runs.filter(
      (r) => r.state === "paused" && !(r.retryAt && Date.parse(r.retryAt) > Date.now()),
    );
    let resumed = 0;
    for (const run of paused)
      await this.teamRunCommand(run.id, "resume").then(
        () => resumed++,
        () => undefined,
      );
    const resumedNote = resumed ? `Resumed ${resumed === 1 ? "1 paused run" : `${resumed} paused runs`}. ` : "";
    // Other work (not from the build plan) finishes first.
    if (runs.some((r) => (r.state === "running" || r.state === "paused") && !r.goal.startsWith("Backlog item: ") && !r.goal.startsWith(PR_FIX_PREFIX)))
      return `Keep building is on. ${resumedNote}The team finishes its current work first, then starts the next items.`;
    const brief = this.teamStore.sessionBrief(teamId);
    const pilot = pilotEndTime(brief) !== undefined && pilotEndTime(brief)! > Date.now();
    try {
      // Agents get the project's installed dependencies in their task
      // folders, so they can run their own tests and builds (they are told
      // never to install or change them).
      const share = existsSync(join(this.store.team(teamId)?.workspace ?? "", "node_modules"));
      await this.startAutopilot(
        pilot
          ? { pilot: true, parallel: 2, keepWaiting: true, shareDependencies: share }
          : { parallel: 2, shareDependencies: share },
      );
      return pilot
        ? `Keep building is on. ${resumedNote}Pilot works through the build plan and keeps improving the product until ${brief!.endDate ?? "the session ends"}.`
        : `Keep building is on. ${resumedNote}Autopilot works through the build plan, two items at a time. Set an end date (\u201cpilot until YYYY-MM-DD\u201d) and it keeps improving the product after the plan is done.`;
    } catch (error) {
      return `Keep building is on${resumedNote ? `. ${resumedNote}But` : ", but"} the team could not start: ${error instanceof Error ? error.message : String(error)}`;
    }
  },

  /**
   * Finished runs whose backlog item is still open (for example a run that
   * finished while nothing was driving Autopilot) are merged and ticked.
   */
  async reconcileFinishedRuns(this: CobbleService, teamId: string = this.teamId()): Promise<number> {
    const { text } = await this.planBacklog(teamId);
    // Backlog items are read up to 1,000 characters; match on that.
    const open = openBacklogItems(text).map((i) => i.text);
    let merged = 0;
    for (const run of this.teamStore.runs(teamId)) {
      if (run.state !== "done" || !run.goal.startsWith("Backlog item: ")) continue;
      const full = run.goal.slice("Backlog item: ".length).split(/\r?\n\r?\n/)[0]!.trim();
      const item = open.find((o) => full === o || (o.length >= 200 && full.startsWith(o)));
      if (!item) continue;
      try {
        const result = (await this.completeAutopilotRun(run.id, { item })) as { status?: string };
        if (result?.status === "merged") merged++;
      } catch {
        /* A run that cannot merge stays for the user to look at. */
      }
    }
    return merged;
  },

  idleAutopilot(this: CobbleService, teamId: string): AutopilotStatus {
    return {
      active: false,
      branch: AUTOPILOT_BRANCH,
      worktree: this.autopilot.path(teamId),
      backlogPath: DEFAULT_BACKLOG,
      completed: [],
    };
  },

  autopilotStatus(this: CobbleService, teamId: string = this.teamId()): AutopilotStatus {
    return structuredClone(
      this.autopilotSessions.get(teamId)?.status ?? this.idleAutopilot(teamId),
    );
  },

  planRoadmap(this: CobbleService, 
    goal: unknown,
    options: { backlogPath?: string; items?: number } = {},
  ): Promise<RoadmapProposal> {
    return this.autopilot.planRoadmap(
      this.teamId(),
      options.backlogPath ?? DEFAULT_BACKLOG,
      goal,
      options.items,
    );
  },

  addRoadmap(this: CobbleService, 
    goal: unknown,
    items: unknown,
    backlogPath: string = DEFAULT_BACKLOG,
    opts: { front?: boolean } = {},
  ): Promise<{ commit: string; added: string[]; }> {
    // New items join the end of the plan while the team keeps working: the
    // backlog write is serialised with Autopilot's own merges, and the team
    // picks the items up after the work in progress. Nothing is stopped.
    return this.autopilot.addRoadmap(this.teamId(), backlogPath, goal, items, opts);
  },

  teamPromotions(this: CobbleService, teamId: string = this.teamId()): (Pick<PromoteResult, "status" | "message" | "target" | "to" | "at"> & { steps: { name: string; passed: boolean; output: string; }[]; })[] {
    return this.store.setting<
      (Pick<PromoteResult, "status" | "message" | "target" | "to" | "at"> & {
        steps: { name: string; passed: boolean; output: string }[];
      })[]
    >(`teamPromotions:${teamId}`, []);
  },

  async promoteTeam(this: CobbleService, 
    opts: {
      to?: string;
      smoke?: boolean;
      signal?: AbortSignal;
      steps?: Partial<PromoteSteps>;
      run?: Parameters<typeof promote>[0]["run"];
    } = {},
    teamId: string = this.teamId(),
  ): Promise<PromoteResult> {
    const repo = this.store.team(teamId)?.workspace;
    if (!repo) throw new Error("Choose a team with a workspace first");
    const result = await promote({
      // Small changes run only their related tests; large ones the full suite.
      targetedTests: async (changed, cwd) => {
        if (!changed.length || changed.length > 60) return null;
        const checks = detectProjectChecks(cwd);
        if (!checks?.testFiles) return null;
        return relatedTests(cwd, changed, checks, 80);
      },
      ...opts,
      repo,
      worktreeRoot: dirname(this.autopilot.path(teamId)),
      git: this.gitBinary,
    });
    const failures = result.steps.filter((step) => !step.passed);
    // Test files that failed and passed on the retry are flaky, not broken.
    for (const step of result.steps) this.teamStore.noteFlaky(teamId, step.retriedFiles ?? [], "app update");
    const text = [
      result.message,
      ...failures.map(
        (step) =>
          `${step.name}${step.failedFiles?.length ? ` (${step.failedFiles.join(", ")})` : ""}`,
      ),
      failures
        .map((step) => step.output)
        .join("\n")
        .slice(-1500),
    ]
      .filter(Boolean)
      .join("\n");
    // Nothing new to bring in is not news: Your chat stays quiet.
    if (result.status !== "up_to_date")
      this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        text,
      });
    const { status, message, target, to, at } = result;
    this.store.set(
      `teamPromotions:${teamId}`,
      [
        ...this.teamPromotions(teamId),
        {
          status,
          message,
          target,
          to,
          at,
          steps: result.steps.map((step) => ({
            name: step.name,
            passed: step.passed,
            output: step.output.slice(-300),
          })),
        },
      ].slice(-20),
    );
    this.emit("team", null);
    return result;
  },

  async runPilot(this: CobbleService, 
    options: AutopilotOptions,
    hooks: {
      signal?: AbortSignal;
      status?: AutopilotStatus;
      onCycle?: PilotDeps["onCycle"];
    } = {},
    teamId: string = this.teamId(),
  ): Promise<{
    cycles: number;
    stoppedReason: import("./team/pilot").PilotStopReason;
  }> {
    const team = this.store.team(teamId);
    const brief = this.teamStore.sessionBrief(teamId);
    const end = pilotEndTime(brief);
    if (!brief || end === undefined)
      throw new Error(
        "Save a session brief with the time available first (cobble team brief)",
      );
    const parallel = options.parallel ?? 1;
    if (!Number.isInteger(parallel) || parallel < 1 || parallel > 4)
      throw new Error("Items at a time must be a whole number from 1 to 4");
    const backlog = validBacklogPath(options.backlogPath ?? DEFAULT_BACKLOG);
    const signal = hooks.signal ?? new AbortController().signal;
    const roles = this.teamStore.roles(teamId);
    let plannerSpend = 0;
    const planner = this.memberPlannerAdapter(teamId);
    const spentUsd = () =>
      this.teamStore
        .runs(teamId, 100000)
        .filter(
          (run) => Date.parse(run.createdAt) >= Date.parse(brief.updatedAt),
        )
        .reduce(
          (sum, run) =>
            sum + runCostUsd(run.plannerUsage, this.teamStore.tasks(run.id)),
          0,
        );
    const heartbeat = () =>
      this.store.set(`teamPilotQuiet:${teamId}`, {
        until: end,
        heartbeatAt: Date.now(),
      });
    heartbeat();
    const heartbeatTimer = setInterval(heartbeat, 5 * 60000);
    heartbeatTimer.unref();
    try {
      await this.autopilot.prepare(teamId);
      return await executePilot({
        now: Date.now,
        // Read each round: a new priority or end date from the chat applies.
        brief: () => this.teamStore.sessionBrief(teamId) ?? brief,
        planner: () => {
          // Looked up each round, so "make claude the planner" applies.
          const planner = this.memberPlannerAdapter(teamId);
          return planner
            ? {
                id: planner.id,
                detect: () => planner.detect(),
                run: async (input) => {
                  const result = await planner.run(input);
                  plannerSpend += result.usage?.costUsd ?? 0;
                  return result;
                },
              }
            : null;
        },
        cwd: this.autopilot.path(teamId),
        roles: TEAM_ROLES.filter((role) => role !== "planner" && !!roles[role]),
        context: async () => ({
          planText: planText(team),
          digest: shortDigest(
            collectDigestInput(
              this.teamStore,
              team,
              Date.now(),
              24,
              this.teamPromotions(teamId),
              this.limits,
            ),
          ),
          questions: this.teamStore
            .runsInState(["needs_human"])
            .filter((run) => run.teamId === teamId)
            .flatMap((run) => [
              ...(run.gate ? [run.gate.message] : []),
              ...this.teamStore
                .tasks(run.id)
                .filter((task) => task.state === "needs_human" && task.gate)
                .map((task) => task.gate!.message),
            ]),
        }),
        readBacklog: () => this.autopilot.readBacklog(teamId, backlog),
        addItems: (goal, items) =>
          this.autopilot.addRoadmap(teamId, backlog, goal, items),
        runItems: async (texts, shouldStop) => {
          const left =
            brief.apiSpendLimitUsd === undefined
              ? Infinity
              : Math.max(0, brief.apiSpendLimitUsd - spentUsd() - plannerSpend);
          if (left < 0.01) return { stoppedReason: "empty" };
          const cap = Math.min(options.budget?.maxCostUsd ?? Infinity, left);
          try {
            return await this.autopilot.runParallel(teamId, backlog, {
              parallel,
              adopt: this.liveBacklogRuns(teamId),
              maxRuns: texts.length,
              // Plan items are read cut at 1,000 characters; Pilot gives full texts.
              only: (item) => pilotItemMatches(texts, item.text),
              shouldStop,
              start: {
                ...options,
                budget: {
                  ...options.budget,
                  ...(Number.isFinite(cap) ? { maxCostUsd: cap } : {}),
                },
              },
              waitForRun: async (id) => {
                const run = await this.waitForAutopilotRun(id, signal);
                if (!run) throw new Error("Cobble closed.");
                return run;
              },
              onEvent: (event) => {
                const runs = this.teamStore.automation(teamId)?.runs ?? [];
                this.updateAutomationRuns(
                  teamId,
                  event.kind === "started"
                    ? [...runs, { runId: event.run.id, item: event.item.text }]
                    : runs.filter((r) => r.runId !== event.run.id),
                );
                const status = hooks.status;
                if (!status) return;
                if (event.kind === "started") {
                  (status.currentRuns ??= []).push({
                    item: event.item.text,
                    runId: event.run.id,
                  });
                  status.runId = event.run.id;
                } else {
                  status.currentRuns = (status.currentRuns ?? []).filter(
                    (run) => run.runId !== event.run.id,
                  );
                  if (event.outcome.status !== "not_done")
                    status.completed.push({
                      item: event.item.text,
                      runId: event.run.id,
                      status:
                        event.outcome.status === "merged"
                          ? "merged"
                          : "flagged",
                    });
                }
                this.emit("team", event.run.id);
              },
            });
          } catch (error) {
            if (signal.aborted) return { stoppedReason: "stopped" };
            throw error;
          }
        },
        promote: async () => {
          await this.promoteTeam({ signal }, teamId);
        },
        notify: async (message) => {
          // Pilot's notes reach Your chat too (once each in a row), not only the phone.
          const last = this.teamStore.projectChatMessages(teamId).at(-1);
          if (last?.text !== message) {
            this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text: message });
            this.emit("team", null);
          }
          await this.phone.notify({
            runId: "pilot",
            kind: "next_up",
            multiline: true,
            message,
          });
        },
        helper: () => this.teamHelper(),
        onPlanDone: (text) => {
          this.teamStore.projectChat(teamId, {
            author: "cobble",
            kind: "message",
            text,
          });
          this.emit("team", null);
        },
        sendDigest: async (reason, startedAt) => {
          const digest = shortDigest(
            collectDigestInput(
              this.teamStore,
              team,
              Date.now(),
              (Date.now() - startedAt) / 3600000,
              this.teamPromotions(teamId),
              this.limits,
            ),
          );
          // The optional local helper may reword the summary; it must stay
          // as short as the phone message allows.
          const helper = this.teamHelper();
          const worded = helper ? await summarizeDigest(helper, digest) : digest;
          await this.phone.notify({
            runId: "pilot",
            kind: pilotDigestKind(reason),
            message:
              `Pilot stopped: ${reason}. ` +
              (worded.length <= 300 ? worded : digest),
          });
        },
        spentUsd,
        keepWaiting: options.keepWaiting === true,
        autoMode: () =>
          this.store.setting<boolean>(`teamAutoMode:${teamId}`, false) === true ||
          this.keepBuilding(teamId),
        // Waits end within a second when Pilot is stopped or Cobble closes.
        sleep: async (ms) => {
          const until = Date.now() + ms;
          while (
            Date.now() < until &&
            !signal.aborted &&
            !hooks.status?.stoppedReason
          )
            await new Promise((resolve) =>
              setTimeout(resolve, Math.min(1000, until - Date.now())),
            );
        },
        shouldStop: () => signal.aborted || !!hooks.status?.stoppedReason,
        onCycle: (event) => {
          heartbeat();
          if (hooks.status) {
            hooks.status.pilot = true;
            hooks.status.cycle = event.cycle;
            hooks.status.nextUp = event.items.map((item) => item.label);
            this.emit("team", null);
          }
          hooks.onCycle?.(event);
        },
      });
    } finally {
      clearInterval(heartbeatTimer);
      this.store.set(`teamPilotQuiet:${teamId}`, null);
    }
  },

  recoveryStatusText(this: CobbleService): string {
    return this.teamStore
      .recoveries(Date.now() - 86400000)
      .map(
        (n) =>
          `\nRecovered after sleep or restart: ${new Date(n.at).toLocaleString()} (${n.runIds.length} runs)`,
      )
      .join("");
  },

  recordAutomation(this: CobbleService, teamId: string, options: AutopilotOptions): void {
    this.teamStore.saveAutomation({
      teamId,
      options: structuredClone(options),
      startedAt: new Date().toISOString(),
      ownerPid: process.pid,
      ownerId: this.agentTeam.ownerId,
      heartbeatAt: Date.now(),
      runs: [],
    });
  },

  updateAutomationRuns(this: CobbleService, 
    teamId: string,
    runs: { runId: string; item?: string }[],
  ): void {
    this.store.transaction(() => {
      const record = this.teamStore.automation(teamId);
      if (!record || record.ownerId !== this.agentTeam.ownerId) return;
      record.runs = structuredClone(runs);
      this.teamStore.saveAutomation(record);
    });
  },

  heartbeatAutomation(this: CobbleService, teamId: string): boolean {
    return this.store.transaction(() => {
      const record = this.teamStore.automation(teamId);
      if (!record || record.ownerId !== this.agentTeam.ownerId) {
        const session = this.autopilotSessions.get(teamId);
        if (session) {
          session.status.stoppedReason ??=
            "Automation ownership changed. Autopilot will stop after the current run.";
        }
        return false;
      }
      const status = this.autopilotSessions.get(teamId)?.status;
      record.heartbeatAt = Date.now();
      if (status)
        record.runs = [
          ...new Map(
            [
              ...(status.runId && status.currentItem
                ? [{ runId: status.runId, item: status.currentItem }]
                : []),
              ...(status.currentRuns ?? []),
            ].map((r) => [r.runId, r]),
          ).values(),
        ];
      this.teamStore.saveAutomation(record);
      return true;
    });
  },

  clearAutomation(this: CobbleService, teamId: string): void {
    this.teamStore.clearAutomation(teamId, this.agentTeam.ownerId);
  },

  automationRestorer(this: CobbleService): AutomationRestorer {
    const restorer = new AutomationRestorer({
      ownerId: this.agentTeam.ownerId,
      records: () => this.teamStore.automations(),
      claim: (id, expected, owner) =>
        this.teamStore.claimAutomation(id, expected, owner, Date.now()),
      stopped: (id) => this.store.setting(`teamControlStopped:${id}`, null),
      autopilotActive: (id) => !!this.autopilotSessions.get(id)?.status.active,
      runs: (id) => this.teamStore.runs(id),
      waitForRun: async (_id, runId, timeout, signal) => {
        const controller = new AbortController();
        const abort = () => controller.abort();
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        const timer = setTimeout(abort, timeout);
        timer.unref();
        try {
          return await this.waitForAutopilotRun(runId, controller.signal);
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
        }
      },
      completeAutopilotRun: (_id, runId, opts) =>
        this.completeAutopilotRun(runId, opts),
      startAutopilot: (id, options) => this.startAutopilot(options, id),
      clear: (id) => this.clearAutomation(id),
      note: (id, text) => {
        this.teamStore.projectChat(id, {
          author: "cobble",
          kind: "message",
          text,
        });
      },
      now: Date.now,
      pidAlive: (pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      },
    });
    this.automationRestorers.add(restorer);
    return restorer;
  },

  async startAutopilot(this: CobbleService, 
    options: AutopilotOptions = {},
    teamId: string = this.teamId(),
  ): Promise<AutopilotStatus> {
    if (this.closed) throw new Error("Cobble is closing");
    if (this.autopilotSessions.get(teamId)?.status.active)
      throw new Error("Autopilot is already active for this team");
    // Runs already building backlog items are adopted by the new session;
    // any other live run (or one waiting for the user) still blocks.
    const liveRuns = this.teamStore
      .runsInState(["running", "needs_human", "paused"])
      .filter((run) => run.teamId === teamId);
    if (
      this.startingTeamRuns.has(teamId) ||
      liveRuns.some((run) => run.state === "needs_human" || (!run.goal.startsWith("Backlog item: ") && !run.goal.startsWith(PR_FIX_PREFIX))) ||
      (liveRuns.length && (options.parallel ?? 1) <= 1)
    )
      throw new Error(
        "Finish or stop the current team run before starting Autopilot",
      );
    const backlogPath = validBacklogPath(
      options.backlogPath ?? DEFAULT_BACKLOG,
    );
    const maxRuns = options.maxRuns ?? 3;
    if (!Number.isSafeInteger(maxRuns) || maxRuns < 1 || maxRuns > 20)
      throw new Error("Maximum runs must be an integer from 1 to 20");
    const parallel = options.parallel === undefined ? 1 : options.parallel;
    if (!Number.isInteger(parallel) || parallel < 1 || parallel > 4)
      throw new Error("Items at a time must be a whole number from 1 to 4");
    if (options.detach !== undefined && typeof options.detach !== "boolean")
      throw new Error("Keep running when Cobble is closed must be a boolean");
    if (options.pilot !== undefined && typeof options.pilot !== "boolean")
      throw new Error("Pilot must be a boolean");
    if (options.pilot) {
      if (pilotEndTime(this.teamStore.sessionBrief(teamId)) === undefined)
        throw new Error(
          "Save a session brief with the time available first (cobble team brief)",
        );
      const planner = this.teamStore.roles(teamId).planner;
      if (!planner || !this.teamAdapters[planner])
        throw new Error("Assign a planner first");
    }
    const runOptions = {
      detach: options.detach === true,
      // Without a check of its own, every task gets the automatic check
      // (typecheck plus the tests related to what it changed).
      checkCommand: validCheckCommand(options.checkCommand) ?? AUTO_CHECK,
      shareDependencies: options.shareDependencies === true,
      budget: sanitizeBudget(options.budget),
    };
    const status: AutopilotStatus = {
      ...this.idleAutopilot(teamId),
      active: true,
      backlogPath,
      parallel,
      detach: options.detach === true,
      currentRuns: [],
      pilot: options.pilot === true,
    };
    const shutdown = new AbortController();
    if (options.detach) this.ensureTeamDaemon();
    this.recordAutomation(teamId, options);
    const heartbeat = setInterval(
      () => this.heartbeatAutomation(teamId),
      DAEMON_HEARTBEAT_MS,
    );
    heartbeat.unref();
    const sync = () => {
      const r = this.teamStore.automation(teamId);
      if (r?.ownerId === this.agentTeam.ownerId)
        this.heartbeatAutomation(teamId);
    };
    this.on("team", sync);
    const prepared = this.autopilot.prepare(teamId);
    const work = prepared
      .then(() =>
        options.pilot
          ? this.runPilot(
              // Started from the app or the chat: keep going until the end date.
              { ...options, ...runOptions, keepWaiting: options.keepWaiting !== false },
              { status, signal: shutdown.signal },
              teamId,
            ).then((result) => pilotStopText(result.stoppedReason))
          : this.runAutopilot(
              teamId,
              status,
              maxRuns,
              runOptions,
              shutdown.signal,
            ),
      )
      .then((reason) => {
        status.stoppedReason = reason;
      })
      .catch((error: unknown) => {
        status.stoppedReason =
          (options.pilot ? "Pilot stopped: " : "") +
          (error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        clearInterval(heartbeat);
        this.off("team", sync);
        if (!this.closed) this.clearAutomation(teamId);
        if (shutdown.signal.aborted)
          status.stoppedReason = options.pilot
            ? pilotStopText("stopped")
            : "Cobble closed.";
        status.active = false;
        this.emit("team", status.runId ?? null);
      });
    this.autopilotSessions.set(teamId, {
      status,
      shutdown,
      work,
      options: structuredClone(options),
    });
    this.emit("team", null);
    await prepared;
    return structuredClone(status);
  },

  stopAutopilot(this: CobbleService): AutopilotStatus {
    this.teamStore.clearAutomation(this.teamId());
    const status = this.autopilotSessions.get(this.teamId())?.status;
    if (status?.active) {
      status.stoppedReason =
        "Stop requested. Autopilot will stop after the current run.";
      this.emit("team", status.runId ?? null);
    }
    return this.autopilotStatus();
  },

  async runAutopilot(this: CobbleService, 
    teamId: string,
    status: AutopilotStatus,
    maxRuns: number,
    options: AutopilotOptions,
    signal: AbortSignal,
  ): Promise<string> {
    if ((status.parallel ?? 1) > 1) {
      const result = await this.autopilot.runParallel(
        teamId,
        status.backlogPath,
        {
          parallel: status.parallel!,
          maxRuns,
          start: options,
          adopt: this.liveBacklogRuns(teamId),
          shouldStop: () => signal.aborted || !!status.stoppedReason,
          waitForRun: (id) =>
            this.waitForAutopilotRun(id, signal).then(
              (run) => run ?? Promise.reject(new Error("Cobble closed.")),
            ),
          onEvent: async (event) => {
            if (event.kind === "started") {
              status.currentRuns!.push({
                item: event.item.text,
                runId: event.run.id,
              });
              status.runId = event.run.id;
            } else {
              status.currentRuns = status.currentRuns!.filter(
                (run) => run.runId !== event.run.id,
              );
              if (event.outcome.status !== "not_done")
                status.completed.push({
                  item: event.item.text,
                  runId: event.run.id,
                  status:
                    event.outcome.status === "merged" ? "merged" : "flagged",
                });
              await this.phone.notify({
                runId: event.run.id,
                kind:
                  event.outcome.status === "merged" ? "finished" : "needs_you",
                message: `Autopilot: ${event.outcome.message}`,
              });
            }
            this.emit("team", event.run.id);
          },
        },
      );
      const reason =
        result.stoppedReason === "empty"
          ? "Backlog is empty."
          : result.stoppedReason === "stopped"
            ? "Stopped by request."
            : result.stoppedReason === "flagged_twice"
              ? "Two items in a row needed attention."
              : result.stoppedReason === "not_done"
                ? (result.outcomes.find(
                    (entry) => entry.outcome.status === "not_done",
                  )?.outcome.message ?? "Run needs attention.")
                : `Reached the maximum of ${maxRuns} runs.`;
      await this.phone.notify({
        runId: "autopilot",
        kind: result.stoppedReason === "empty" ? "finished" : "paused",
        message: `Autopilot stopped: ${reason}`,
      });
      return reason;
    }
    let flagged = 0;
    const shouldStop = () => signal.aborted || !!status.stoppedReason;
    while (!shouldStop() && status.completed.length < maxRuns) {
      const item = await this.autopilot.next(teamId, status.backlogPath);
      if (shouldStop()) break;
      if (!item) {
        await this.phone.notify({
          runId: "autopilot",
          kind: "finished",
          message: `Autopilot finished: no open items left in ${status.backlogPath}.`,
        });
        return "Backlog is empty.";
      }
      status.currentItem = item.text;
      status.runId = undefined;
      this.emit("team", null);
      if (shouldStop()) break;
      const started = await this.autopilot.start(
        teamId,
        item,
        status.backlogPath,
        options,
      );
      status.runId = started.id;
      status.currentRuns = [{ item: item.text, runId: started.id }];
      this.emit("team", started.id);
      const run = await this.waitForAutopilotRun(started.id, signal);
      if (!run || signal.aborted) break;
      const outcome = await this.autopilot.complete(
        teamId,
        run,
        item,
        status.backlogPath,
      );
      status.currentRuns = [];
      const merged = outcome.status === "merged";
      if (outcome.status !== "not_done") {
        status.completed.push({
          item: item.text,
          status: merged ? "merged" : "flagged",
          runId: run.id,
        });
        flagged = merged ? 0 : flagged + 1;
        status.currentItem = undefined;
        this.emit("team", run.id);
      }
      if (signal.aborted) break;
      await this.phone.notify({
        runId: run.id,
        kind: merged ? "finished" : "needs_you",
        message: `Autopilot: ${outcome.message}`,
      });
      if (outcome.status === "not_done") return outcome.message;
      if (flagged >= 2) break;
    }
    if (signal.aborted) return "Cobble closed.";
    if (status.stoppedReason) return "Stopped by request.";
    const reason =
      flagged >= 2
        ? "Two items in a row needed attention."
        : `Reached the maximum of ${maxRuns} runs.`;
    await this.phone.notify({
      runId: "autopilot",
      kind: "paused",
      message: `Autopilot stopped: ${reason}`,
    });
    return reason;
  },

  waitForAutopilotRun(this: CobbleService, runId: string, signal: AbortSignal): Promise<TeamRun | undefined> {
    return new Promise<TeamRun | undefined>((resolve) => {
      let timer: ReturnType<typeof setInterval> | undefined;
      const finish = (run?: TeamRun) => {
        clearInterval(timer);
        this.agentTeam.off("update", update);
        signal.removeEventListener("abort", abort);
        resolve(run);
      };
      const abort = () => finish();
      const update = (updatedId: string) => {
        if (updatedId !== runId) return;
        const run = this.teamStore.run(runId);
        if (
          run &&
          (["done", "failed", "stopped"].includes(run.state) ||
            (run.state === "paused" &&
              run.pausedReason !== DAEMON_HANDOFF_REASON &&
              !run.daemonHandoff &&
              !run.retryAt))
        )
          finish(run);
      };
      if (signal.aborted) return abort();
      this.agentTeam.on("update", update);
      signal.addEventListener("abort", abort, { once: true });
      timer = setInterval(() => update(runId), 2000);
      update(runId);
    });
  },

  async completeAutopilotRun(this: CobbleService, 
    runId: string,
    opts?: { item?: string; backlogPath?: string },
  ): Promise<{ status: "no_changes" | "conflict" | "incomplete" | "check_failed" | "failed" | "skipped"; message: string; deferred?: boolean; } | { status: "merged"; message: string; } | { status: "held"; message: string; }> {
    const run = opts ? this.teamStore.run(runId) : this.teamRun(runId).run;
    if (!run) throw new Error("Unknown team run");
    if (run.state !== "done")
      throw new Error(`Run ${runId} ended ${run.state}.`);
    const saved = this.store.setting<StoppedSession | null>(
      `teamControlStopped:${run.teamId}`,
      null,
    );
    const session = this.autopilotSessions.get(run.teamId);
    const text =
      opts?.item ??
      saved?.runs.find((r) => r.runId === runId)?.item ??
      session?.status.currentRuns?.find((r) => r.runId === runId)?.item;
    if (!text) throw new Error("Unknown Autopilot item for this run");
    const backlog =
      opts?.backlogPath ??
      saved?.autopilot?.backlogPath ??
      session?.status.backlogPath ??
      DEFAULT_BACKLOG;
    const content = await readFile(
      join(this.autopilot.path(run.teamId), backlog),
      "utf8",
    );
    const item = openBacklogItems(content).find((i) => i.text === text);
    if (!item)
      return {
        status: "merged" as const,
        message: "Autopilot item is no longer open.",
      };
    const outcome = await this.autopilot.complete(
      run.teamId,
      run,
      item,
      backlog,
    );
    if (outcome.status === "not_done") throw new Error(outcome.message);
    return outcome;
  },
};
