/**
 * CobbleService methods: app. Attached to CobbleService's
 * prototype in service.ts, so callers use them as before.
 */
import { DEMO_PLAN_GOAL, DEMO_PLAN_ITEMS, onboardingView, type OnboardingView } from "./onboarding";
import { recordPerf } from "./research/perf";
import { cleanUiState, crashChatText, crashLogText, previousCrash, writeRunning, type CrashInfo, type UiState } from "./crash-recovery";
import { groupNotifications, listNotifications, markRead, unreadCount, type NotificationGroup, type NotificationKind } from "./notifications";
import { appendAppLog, appLogFile, filterLogs, readLogTail, type LogEntry, type LogFilter } from "./logs";
import { daemonLogFile } from "./team/daemon-launch";
import { notesText, releaseNotes, WHATS_NEW_KEEP, type WhatsNewVersion } from "./whats-new";
import { exportSettings, importSettings, type ImportResult } from "./settings-move";
import { applyRetention, databaseSize, sizeLine, vacuumIfIdle } from "./data-size";
import { flakyFixCandidates, flakyFixItem, flakyTests } from "./team/flaky";
import { measureProcessTree } from "./stage/runner";
import { FetchDriver, type PageDriver } from "./stage/driver";
import { runStageChecks } from "./stage/checks";
import { loadScenarios, runScenario, scenarioFailure, type Scenario } from "./stage/scenarios";
import { PageMemory } from "./stage/light";
import { deployDecision, overrideStage, recordStageResult, type DeployDecision } from "./stage/gate";
import { spawnSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkDataHealth, formatDataHealthSummary } from "./data-health";
import { tmpdir } from "node:os";
import type { CobbleService } from "./service";
import { projectNotesFiles, similarWorkText } from "./team/project-knowledge";
import { StageReport, DEFAULT_BACKLOG } from "./service";
import type { Lesson } from "./team/project-knowledge";
import { parseLogText } from "./logs";
import { runLogEntries } from "./logs";

export interface AppMethods {
  /** The last stage run's full report, for the stage screen. */
  stageReport(this: CobbleService, teamId?: string): StageReport | null;
  /** The last stage run of each commit, newest first. */
  stageReports(this: CobbleService, teamId?: string): StageReport[];
  /**
   * Hosts the project on this PC, visits its pages (and the links on them),
   * runs its scenarios from .cobble/stage.json, records the result for the
   * current commit and stops it. No AI is involved.
   */
  runStage(this: CobbleService, teamId?: string, options?: { command?: string; paths?: string[]; driver?: PageDriver }): Promise<{ passed: boolean; failures: string[]; commit: string; notes: string[] }>;
  /** Whether a deploy of this commit may go ahead (consumes a one-time override). */
  stageDeployDecision(this: CobbleService, teamId: string, commit: string): DeployDecision;
  /** Lets the next deploy of this commit through once without a passing stage. */
  overrideStageFor(this: CobbleService, teamId: string, commit: string, reason: string): void;
  /**
   * A test that was flaky three or more times this week becomes a fix item,
   * once per test per week.
   */
  flakyFixTick(this: CobbleService, teamId?: string, now?: number): Promise<number>;
  /**
   * Saves settings, rules, lessons, data sources and the work record (no
   * secrets) to a file, to move Cobble to another PC.
   */
  exportSettingsTo(this: CobbleService, path?: string): Promise<{ path: string; bytes: number }>;
  /** Imports a settings file; nothing already here is overwritten. */
  importSettingsFrom(this: CobbleService, path: string): Promise<ImportResult>;
  whatsNewVersions(this: CobbleService): WhatsNewVersion[];
  /**
   * After Cobble restarts on a new version, its release notes (the plan items
   * finished since the version last seen) go to Your chat once and are kept
   * for the What's new page. The first start only remembers the version.
   */
  whatsNewOnStart(this: CobbleService, appRoot: string, commit?: string | undefined, now?: Date): Promise<WhatsNewVersion | null>;
  /** The app, daemon and run logs, filtered, with secrets removed. */
  logs(this: CobbleService, filter?: LogFilter, teamId?: string): LogEntry[];
  notifications(this: CobbleService, teamId?: string): { unread: number; groups: NotificationGroup[] };
  markNotificationsRead(this: CobbleService, which?: { ids?: string[]; kind?: NotificationKind }, teamId?: string): { unread: number; groups: NotificationGroup[] };
  uiState(this: CobbleService): UiState;
  /** The screen the user is on (kept so a crash reopens it). */
  setUiState(this: CobbleService, raw: unknown): UiState;
  writeRunningMarker(this: CobbleService): void;
  /**
   * At start: if Cobble crashed last time, log it with what was happening,
   * hand the runs that were going to the background service and say so in
   * Your chat. Then keep the "running" marker up to date until a clean quit.
   */
  recoverFromCrash(this: CobbleService, alive?: (pid: number) => boolean): CrashInfo | null;
  /** The desktop app: hold background work until the first screen is up. */
  waitForFirstScreen(this: CobbleService): void;
  /**
   * Runs background work (indexing, updates, the team's tick) once the app
   * shows its first screen, or after 15 seconds at the latest.
   */
  afterFirstScreen(this: CobbleService, work: () => void): void;
  /**
   * The app's first screen is up: deferred work starts, and the startup time
   * is kept with the performance research (one measurement per start).
   */
  markFirstScreen(this: CobbleService, startupMs?: number, now?: Date): number | null;
  /**
   * The first-run guide. People who already had a project before it existed
   * never see it; everyone else sees it until it is finished or skipped.
   */
  onboarding(this: CobbleService, refresh?: boolean): Promise<OnboardingView>;
  /** Starts the tiny demo plan on the open project: one item, and Keep building on. */
  startDemoPlan(this: CobbleService): Promise<string[]>;
  /** The guide is done (or skipped) and does not show again. */
  finishOnboarding(this: CobbleService): void;
  /** Whether a project still exists (store.team() throws for a missing one). */
  hasTeam(this: CobbleService, teamId: string): boolean;
  /** The database's health and size, for the chat. */
  dataHealthText(this: CobbleService): string;
  /**
   * Keeps the database small: retention once a day, and a VACUUM once a week
   * when nothing is working.
   */
  tidyDataTick(this: CobbleService, now?: number): { retention: boolean; vacuum: boolean };
  /** The project's flaky tests, for the chat. */
  flakyTestsText(this: CobbleService, teamId?: string): string;
  /** What the team has learned about the project (for the Memory page). */
  teamLessons(this: CobbleService, teamId?: string): Lesson[];
  forgetLesson(this: CobbleService, id: string, teamId?: string): boolean;
  addLesson(this: CobbleService, text: string, teamId?: string): boolean;
  /** The Memory page: lessons, the notes files the team reads, and similar earlier work. */
  memoryPage(this: CobbleService, teamId?: string): MemoryPage;
}

export interface MemoryPage {
  lessons: Lesson[];
  notesFiles: string[];
  similar: string;
}

export const appMethods: AppMethods = {

  /** The last stage run's full report, for the stage screen. */
  stageReport(this: CobbleService, teamId: string = this.teamId()): StageReport | null {
    return this.store.setting<StageReport | null>(`stageReport:${teamId}`, null);
  },

  /** The last stage run of each commit, newest first. */
  stageReports(this: CobbleService, teamId: string = this.teamId()): StageReport[] {
    return this.store.setting<StageReport[]>(`stageReports:${teamId}`, []);
  },

  /**
   * Hosts the project on this PC, visits its pages (and the links on them),
   * runs its scenarios from .cobble/stage.json, records the result for the
   * current commit and stops it. No AI is involved.
   */
  async runStage(this: CobbleService, teamId: string = this.teamId(), options: { command?: string; paths?: string[]; driver?: PageDriver } = {}): Promise<{ passed: boolean; failures: string[]; commit: string; notes: string[] }> {
    const workspace = this.workspaceOf(teamId);
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: workspace, encoding: "utf8", windowsHide: true });
    const commit = head.status === 0 ? head.stdout.trim() : "uncommitted";
    const failures: string[] = [];
    const notes: string[] = [];
    const report: StageReport = { commit, at: new Date().toISOString(), passed: false, failures, notes, pages: [], scenarios: [], log: "" };
    const stateDir = join(dirname(this.databaseFile || join(tmpdir(), "x")), "stage", teamId.slice(0, 8));
    const shotsDir = join(stateDir, "shots", commit.slice(0, 12));
    let scenarios: Scenario[] = [];
    try {
      scenarios = loadScenarios(workspace);
    } catch (error) {
      failures.push(String(error instanceof Error ? error.message : error));
    }
    const driver = options.driver ?? this.stageDriverFactory?.() ?? new FetchDriver();
    const prevDoing = this.doing;
    this.doing = "running the local stage";
    try {
      const info = await this.stage.start({ workspace, ...(options.command ? { command: options.command } : {}) });
      const checked = await runStageChecks({
        baseUrl: info.url,
        driver,
        ...(options.paths?.length ? { startPaths: options.paths } : {}),
        shotsDir,
        memory: new PageMemory(join(stateDir, "pages.json")),
        onPage: () => this.stage.touch(),
      });
      failures.push(...checked.failures);
      notes.push(...checked.notes);
      report.pages = checked.pages;
      for (const scenario of scenarios) {
        const result = await runScenario(scenario, { baseUrl: info.url, driver, shotsDir });
        report.scenarios.push(result);
        if (!result.passed) failures.push(scenarioFailure(result));
        this.stage.touch();
      }
    } catch (error) {
      failures.push(String(error instanceof Error ? error.message : error).split("\n")[0]!.slice(0, 300));
    } finally {
      report.log = this.stage.logTail(40);
      const pid = this.stage.running?.pid;
      const used = pid ? measureProcessTree(pid) : null;
      if (used) report.resources = used;
      this.stage.stop("done");
      await driver.close().catch(() => undefined);
      this.doing = prevDoing;
    }
    const passed = failures.length === 0;
    report.passed = passed;
    recordStageResult(this.store.db, { teamId, commit, passed, failures, ...(report.resources ? { peakMemoryMb: report.resources.peakMemoryMb } : {}) });
    this.store.set(`stageReport:${teamId}`, report);
    // The last report of each commit, for the stage screen (newest 20).
    const history = this.store.setting<StageReport[]>(`stageReports:${teamId}`, []).filter((r) => r.commit !== commit);
    this.store.set(`stageReports:${teamId}`, [report, ...history].slice(0, 20));
    const text = passed
      ? `Local stage passed for ${commit.slice(0, 7)} (${report.pages.length} page${report.pages.length === 1 ? "" : "s"}${report.scenarios.length ? `, ${report.scenarios.length} scenario${report.scenarios.length === 1 ? "" : "s"}` : ""}).${notes.length ? `\n${notes.map((n) => `- ${n}`).join("\n")}` : ""}`
      : `Local stage failed for ${commit.slice(0, 7)}:\n${failures.map((f) => `- ${f}`).join("\n")}`;
    this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text });
    this.emit("team", null);
    return { passed, failures, commit, notes };
  },

  /** Whether a deploy of this commit may go ahead (consumes a one-time override). */
  stageDeployDecision(this: CobbleService, teamId: string, commit: string): DeployDecision {
    return deployDecision(this.store.db, teamId, commit);
  },

  /** Lets the next deploy of this commit through once without a passing stage. */
  overrideStageFor(this: CobbleService, teamId: string, commit: string, reason: string): void {
    overrideStage(this.store.db, teamId, commit, reason);
  },

  /**
   * A test that was flaky three or more times this week becomes a fix item,
   * once per test per week.
   */
  async flakyFixTick(this: CobbleService, teamId: string = this.teamId(), now: number = Date.now()): Promise<number> {
    const key = `teamFlakyFixed:${teamId}`;
    const done = this.store.setting<Record<string, string>>(key, {}) ?? {};
    const week = 7 * 86_400_000;
    const fresh = flakyFixCandidates(this.store.db, teamId, now).filter((c) => !done[c.name] || now - Date.parse(done[c.name]!) > week);
    if (!fresh.length) return 0;
    await this.autopilot.addRoadmap(teamId, DEFAULT_BACKLOG, "Flaky tests", fresh.slice(0, 3).map((c) => flakyFixItem(c.name, c.thisWeek)));
    for (const c of fresh.slice(0, 3)) done[c.name] = new Date(now).toISOString();
    this.store.set(key, done);
    const text = `Flaky test${fresh.length === 1 ? "" : "s"} added to the plan to fix: ${fresh.slice(0, 3).map((c) => `“${c.name}”`).join(", ")}.`;
    this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text });
    this.emit("team", null);
    return Math.min(3, fresh.length);
  },

  /**
   * Saves settings, rules, lessons, data sources and the work record (no
   * secrets) to a file, to move Cobble to another PC.
   */
  async exportSettingsTo(this: CobbleService, path?: string): Promise<{ path: string; bytes: number }> {
    const { writeFile, mkdir } = await import("node:fs/promises");
    const { homedir } = await import("node:os");
    const target = path ?? join(homedir(), "Documents", `Cobble-settings-${new Date().toISOString().slice(0, 10)}.json`);
    await mkdir(dirname(target), { recursive: true });
    const text = JSON.stringify(exportSettings(this.store.db), null, 2);
    await writeFile(target, text, "utf8");
    return { path: target, bytes: Buffer.byteLength(text) };
  },

  /** Imports a settings file; nothing already here is overwritten. */
  async importSettingsFrom(this: CobbleService, path: string): Promise<ImportResult> {
    const { readFile, stat } = await import("node:fs/promises");
    if ((await stat(path)).size > 50 * 1024 * 1024) throw new Error("That file is too large to be a Cobble settings file.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(path, "utf8"));
    } catch {
      throw new Error("That file is not a Cobble settings file.");
    }
    const result = importSettings(this.store.db, parsed);
    this.changed();
    this.emit("team", null);
    return result;
  },

  whatsNewVersions(this: CobbleService): WhatsNewVersion[] {
    return this.store.setting<WhatsNewVersion[]>("whatsNewVersions", []) ?? [];
  },

  /**
   * After Cobble restarts on a new version, its release notes (the plan items
   * finished since the version last seen) go to Your chat once and are kept
   * for the What's new page. The first start only remembers the version.
   */
  async whatsNewOnStart(this: CobbleService, appRoot: string, commit: string | undefined = this.appCommit, now: Date = new Date()): Promise<WhatsNewVersion | null> {
    if (!commit) return null;
    const seen = this.store.setting<string | null>("whatsNewSeen", null);
    if (seen === commit) return null;
    this.store.set("whatsNewSeen", commit);
    if (!seen) return null;
    const plan = (ref: string) => this.gitIn(appRoot, "show", `${ref}:${DEFAULT_BACKLOG}`).catch(() => "");
    const version: WhatsNewVersion = { commit, previous: seen, at: now.toISOString(), items: releaseNotes(await plan(seen), await plan(commit)) };
    this.store.set("whatsNewVersions", [version, ...this.whatsNewVersions()].slice(0, WHATS_NEW_KEEP));
    const teamId = this.store.setting<string | null>("activeTeamId", null);
    if (teamId && this.hasTeam(teamId)) {
      this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text: notesText(version) });
      this.emit("team", null);
    }
    return version;
  },

  /** The app, daemon and run logs, filtered, with secrets removed. */
  logs(this: CobbleService, filter: LogFilter = {}, teamId: string = this.teamId()): LogEntry[] {
    const entries: LogEntry[] = [];
    if (this.databaseFile) {
      if (!filter.source || filter.source === "app") entries.push(...parseLogText(readLogTail(appLogFile(this.databaseFile)), "app"));
      if (!filter.source || filter.source === "daemon") entries.push(...parseLogText(readLogTail(daemonLogFile(this.databaseFile)), "daemon"));
    }
    if (!filter.source || filter.source === "run") {
      const runs = filter.runId
        ? this.teamStore.runs(teamId).filter((r) => r.id.startsWith(filter.runId!.slice(0, 8)))
        : this.teamStore.runs(teamId).slice(0, 10);
      for (const run of runs) entries.push(...runLogEntries(this.teamStore.events(run.id, 300)));
    }
    return filterLogs(entries, filter);
  },

  notifications(this: CobbleService, teamId: string = this.store.setting<string | null>("activeTeamId", null) ?? ""): { unread: number; groups: NotificationGroup[] } {
    if (!teamId) return { unread: 0, groups: [] };
    return { unread: unreadCount(this.store.db, teamId), groups: groupNotifications(listNotifications(this.store.db, teamId)) };
  },

  markNotificationsRead(this: CobbleService, which: { ids?: string[]; kind?: NotificationKind } = {}, teamId: string = this.teamId()): { unread: number; groups: NotificationGroup[] } {
    if (markRead(this.store.db, teamId, which)) this.emit("notifications", teamId);
    return this.notifications(teamId);
  },

  uiState(this: CobbleService): UiState {
    return cleanUiState(this.store.setting<unknown>("uiState", {}));
  },

  /** The screen the user is on (kept so a crash reopens it). */
  setUiState(this: CobbleService, raw: unknown): UiState {
    const next = cleanUiState({ ...this.uiState(), ...cleanUiState(raw) });
    this.store.set("uiState", next);
    this.writeRunningMarker();
    return next;
  },

  writeRunningMarker(this: CobbleService): void {
    if (!this.databaseFile || this.closed) return;
    const teamId = this.store.setting<string | null>("activeTeamId", null);
    const runs = teamId
      ? this.teamStore
          .runs(teamId)
          .filter((r) => ["running", "paused", "needs_human"].includes(r.state))
          .slice(0, 10)
          .map((r) => ({ id: r.id, state: r.state, label: r.goal.replace(/^Backlog item:\s*/i, "").split(/ — done when:|: /)[0]!.slice(0, 70) }))
      : [];
    writeRunning(this.databaseFile, { pid: process.pid, startedAt: this.runningSince, ui: this.uiState(), runs, doing: this.doing });
  },

  /**
   * At start: if Cobble crashed last time, log it with what was happening,
   * hand the runs that were going to the background service and say so in
   * Your chat. Then keep the "running" marker up to date until a clean quit.
   */
  recoverFromCrash(this: CobbleService, alive: (pid: number) => boolean = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } }): CrashInfo | null {
    if (!this.databaseFile) return null;
    const crash = previousCrash(this.databaseFile, alive);
    if (crash) {
      appendAppLog(appLogFile(this.databaseFile), "error", crashLogText(crash));
      const teamId = this.store.setting<string | null>("activeTeamId", null);
      const going = teamId ? this.teamStore.runs(teamId).filter((r) => ["running", "paused"].includes(r.state)) : [];
      // The background service takes over runs whose Cobble is gone.
      if (going.length) this.launchTeamDaemon?.();
      if (teamId && this.hasTeam(teamId)) {
        this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text: crashChatText(crash, going.length) });
        this.emit("team", null);
      }
      if (crash.ui) this.store.set("uiState", cleanUiState(crash.ui));
    }
    this.doing = "idle";
    this.writeRunningMarker();
    clearInterval(this.crashTimer);
    this.crashTimer = setInterval(() => this.writeRunningMarker(), 60_000);
    this.crashTimer.unref?.();
    return crash;
  },

  /** The desktop app: hold background work until the first screen is up. */
  waitForFirstScreen(this: CobbleService): void {
    this.firstScreenShown = false;
  },

  /**
   * Runs background work (indexing, updates, the team's tick) once the app
   * shows its first screen, or after 15 seconds at the latest.
   */
  afterFirstScreen(this: CobbleService, work: () => void): void {
    if (this.firstScreenShown) {
      queueMicrotask(work);
      return;
    }
    this.firstScreenWork.push(work);
    if (!this.firstScreenFallback) {
      this.firstScreenFallback = setTimeout(() => this.markFirstScreen(), 15_000);
      this.firstScreenFallback.unref?.();
    }
  },

  /**
   * The app's first screen is up: deferred work starts, and the startup time
   * is kept with the performance research (one measurement per start).
   */
  markFirstScreen(this: CobbleService, startupMs?: number, now: Date = new Date()): number | null {
    if (this.firstScreenShown) return null;
    this.firstScreenShown = true;
    clearTimeout(this.firstScreenFallback);
    const work = this.firstScreenWork.splice(0);
    for (const fn of work) {
      try {
        fn();
      } catch {
        /* one task never stops the others */
      }
    }
    if (startupMs === undefined || !Number.isFinite(startupMs) || startupMs < 0) return null;
    const teamId = this.store.setting<string | null>("activeTeamId", null);
    if (teamId && this.hasTeam(teamId)) {
      try {
        recordPerf(this.store.db, teamId, {
          schemaVersion: 1,
          version: (this.appCommit ?? "dev").slice(0, 12),
          measuredAt: now.toISOString(),
          environment: `desktop-${process.platform}`,
          metrics: [{ key: "startup.first_screen", value: Math.round(startupMs), unit: "ms" }],
        });
      } catch {
        /* measuring never stops the app */
      }
    }
    return Math.round(startupMs);
  },

  /**
   * The first-run guide. People who already had a project before it existed
   * never see it; everyone else sees it until it is finished or skipped.
   */
  async onboarding(this: CobbleService, refresh: boolean = false): Promise<OnboardingView> {
    let finished = this.store.setting<boolean | null>("onboardingFinished", null);
    if (finished === null) {
      finished = this.store.teams().length > 0;
      this.store.set("onboardingFinished", finished);
    }
    const teamId = this.store.setting<string | null>("activeTeamId", null);
    const rows = await this.agentHealthNow(teamId ?? "", refresh).catch(() => []);
    return onboardingView({
      agents: rows.map((r) => ({ agent: r.agent, name: r.name, installed: r.installed, ...(r.signedIn !== undefined ? { signedIn: r.signedIn } : {}) })),
      hasProject: !!teamId && !!this.store.teams().find((t) => t.id === teamId),
      demoStarted: this.store.setting<boolean>("onboardingDemoStarted", false) === true,
      finished,
    });
  },

  /** Starts the tiny demo plan on the open project: one item, and Keep building on. */
  async startDemoPlan(this: CobbleService): Promise<string[]> {
    const teamId = this.teamId();
    const result = await this.addRoadmap(DEMO_PLAN_GOAL, DEMO_PLAN_ITEMS, DEFAULT_BACKLOG, { front: true });
    this.store.set("onboardingDemoStarted", true);
    await this.setKeepBuilding(true, teamId).catch(() => "");
    this.teamStore.projectChat(teamId, {
      author: "cobble",
      kind: "message",
      text: "The demo plan is in: one small item. The team plans it, builds it in its own copy of your project, checks it and merges it — you can watch each step here. Ask for anything else the same way.",
    });
    this.emit("team", null);
    return result.added;
  },

  /** The guide is done (or skipped) and does not show again. */
  finishOnboarding(this: CobbleService): void {
    this.store.set("onboardingFinished", true);
    this.emit("change", this.state());
  },

  /** Whether a project still exists (store.team() throws for a missing one). */
  hasTeam(this: CobbleService, teamId: string): boolean {
    return !!this.store.db.prepare("SELECT 1 FROM teams WHERE id=?").get(teamId);
  },

  /** The database's health and size, for the chat. */
  dataHealthText(this: CobbleService): string {
    return `${formatDataHealthSummary(checkDataHealth(this.store.db))}\n${sizeLine(databaseSize(this.store.db))}`;
  },

  /**
   * Keeps the database small: retention once a day, and a VACUUM once a week
   * when nothing is working.
   */
  tidyDataTick(this: CobbleService, now: number = Date.now()): { retention: boolean; vacuum: boolean } {
    const out = { retention: false, vacuum: false };
    const last = this.store.setting<string | null>("dataTidyAt", null);
    if (!last || now - Date.parse(last) >= 86_400_000) {
      applyRetention(this.store, now);
      this.store.set("dataTidyAt", new Date(now).toISOString());
      out.retention = true;
    }
    const idle =
      !this.integrating && !this.observing && !this.researching && !this.closed &&
      !this.teamStore.runsInState(["running"]).length &&
      ![...this.autopilotSessions.values()].some((s) => s.status.active);
    if (vacuumIfIdle(this.store.db, { idle, lastVacuumAt: this.store.setting<string | null>("dataVacuumAt", null), now })) {
      this.store.set("dataVacuumAt", new Date(now).toISOString());
      out.vacuum = true;
    }
    return out;
  },

  /** The project's flaky tests, for the chat. */
  flakyTestsText(this: CobbleService, teamId: string = this.teamId()): string {
    const list = flakyTests(this.store.db, teamId);
    if (!list.length) return "No flaky tests seen in this project.";
    return ["Flaky tests (failed, then passed on a retry):", ...list.slice(0, 15).map((t) => `- “${t.name}” — ${t.thisWeek} this week, ${t.total} in all`)].join("\n");
  },

  /** What the team has learned about the project (for the Memory page). */
  teamLessons(this: CobbleService, teamId: string = this.teamId()): Lesson[] {
    return this.teamStore.lessonList(teamId);
  },

  forgetLesson(this: CobbleService, id: string, teamId: string = this.teamId()): boolean {
    const done = this.teamStore.forgetLesson(teamId, String(id));
    if (done) this.emit("team", null);
    return done;
  },

  memoryPage(this: CobbleService, teamId: string = this.teamId()): MemoryPage {
    const runs = this.teamStore.runs(teamId);
    const latest = runs.find((r) => r.goal.startsWith("Backlog item: "));
    return {
      lessons: this.teamStore.lessonList(teamId),
      notesFiles: projectNotesFiles(this.workspaceOf(teamId)),
      similar: latest ? similarWorkText(latest.goal, runs.filter((r) => r.id !== latest.id), (id) => this.teamStore.tasks(id)) : "",
    };
  },

  addLesson(this: CobbleService, text: string, teamId: string = this.teamId()): boolean {
    const clean = String(text ?? "").trim().slice(0, 300);
    if (clean.length < 10) throw new Error("Write the lesson in a sentence");
    this.teamStore.learn(teamId, [clean], "you");
    this.emit("team", null);
    return true;
  },
};
