/**
 * CobbleService methods: work. Attached to CobbleService's
 * prototype in service.ts, so callers use them as before.
 */
import { cleanText as cleanGitText } from "./team/clean-data";
import { fileTree, fileView, findSymbols, type FileView, type SymbolHit, type TreeNode } from "./file-viewer";
import { isSecretPath } from "./team/worktrees";
import { GitBatch } from "./git-batch";
import { addTopic, findings, topics } from "./research/topics";
import { requestEvent, requestEvents } from "./team/work-ledger";
import { findStuckWork, type StuckFinding } from "./team/stuck-work";
import { PR_FIX_PREFIX } from "./team/types";
import { existsSync } from "node:fs";
import { Worktrees } from "./team/worktrees";
import { resolveRunConflict } from "./team/conflict-fix";
import { autoCheckCommand } from "./team/smart-check";
import { failedCiLog, gitOverview, ghProblem, openPullRequest, overviewText, pullRequests, pullRequestsText, reviewComments, reviewFixItem } from "./git-hub";
import { errorFixItem, fixRequest, parseErrors, spotsText, type ErrorSpot } from "./team/error-fix";
import { AUTO_CHECK } from "./team/smart-check";
import { itemStatus, planItems, planItemText, queueOrder, requestViews, syncPlanItems } from "./team/work-ledger";
import type { TrackedWork } from "./team/project-chat";
import { indexWorkspaceDocs } from "./team/doc-index";
import { execFile } from "node:child_process";
import { buildPlanFromBacklog, type BuildPlanView } from "./team/build-plan";
import { promisify } from "node:util";
import { openBacklogItems } from "./team/autopilot";
import { DEFAULT_PROMOTE_STEPS, type PromoteResult } from "./team/promote";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { AUTOPILOT_BRANCH, Autopilot } from "./team/autopilot";
import { runCheck, validCheckCommand } from "./team/checks";
import { type TeamAgentId, type TeamRun } from "./team/types";
import type { CobbleService } from "./service";
import { DEFAULT_BACKLOG, AGENT_NAMES } from "./service";
import type { DocIndexResult } from "./team/doc-index";
import type { RequestView } from "./team/work-ledger";

export interface WorkMethods {
  teamId(this: CobbleService): string;
  /** The backlog as the team builds it: cobble/autopilot's copy first. */
  planBacklog(this: CobbleService, teamId: string): Promise<{ text: string; source: string }>;
  teamBuildPlan(this: CobbleService, teamId?: string): Promise<BuildPlanView>;
  /**
   * Brings the project's documents in the search index up to date, at most
   * once a minute (unless forced). Incremental: only changed files are read.
   */
  refreshDocs(this: CobbleService, teamId?: string, force?: boolean): Promise<DocIndexResult | null>;
  /**
   * The team's tasks for Cobble's answers: every task of running, paused and
   * waiting runs, and of runs finished in the last three days, with its
   * state, who does it and what it is.
   */
  teamWorkText(this: CobbleService, teamId?: string): string;
  /** Updates the work record; a failure there never blocks the work itself. */
  recordRequest(this: CobbleService, update: () => void): void;
  /** The commit the running app was started from (set by the desktop app). */
  setAppCommit(this: CobbleService, commit: string | undefined): void;
  gitIn(this: CobbleService, cwd: string, ...args: string[]): Promise<string>;
  /** Run id prefix -> the commit that merged its item, from cobble/autopilot. */
  mergedCommits(this: CobbleService, workspace: string): Promise<Map<string, string>>;
  /** The long-lived git reader for a repository. */
  gitBatch(this: CobbleService, repo: string): GitBatch;
  /** Whether the running app contains a commit. */
  inAppCheck(this: CobbleService, workspace: string): Promise<((commit: string) => boolean) | undefined>;
  /** Mirrors the build plan into the work record and returns its context. */
  syncWork(this: CobbleService, teamId: string): Promise<{ runs: TeamRun[]; inApp: ((commit: string) => boolean) | undefined; }>;
  /**
   * The planned, running and recently finished work with where each
   * stands: plan items, and the tasks of current and recent runs (a fix can
   * be a task inside another item's run).
   */
  trackedWork(this: CobbleService, teamId?: string): Promise<TrackedWork[]>;
  /** Your requests with where each stands, for the chips in Your chat. */
  teamRequests(this: CobbleService, teamId?: string): Promise<RequestView[]>;
  /**
   * The error fix loop: a failing command's errors (file, line, message) go
   * to the front of the build plan as a fix, once per distinct failure.
   */
  addErrorFix(this: CobbleService, teamId: string, command: string, output: string, what?: string): Promise<{ added: boolean; spots: ErrorSpot[] }>;
  /** "fix the build" in Your chat: runs it now, and if it fails puts the fix first. */
  fixFailing(this: CobbleService, text: string, teamId?: string): Promise<string>;
  workspaceOf(this: CobbleService, teamId: string): string;
  teamGit(this: CobbleService, teamId: string): Promise<import("../shared/types").TeamGitResult>;
  teamPullRequests(this: CobbleService, teamId: string): Promise<import("../shared/types").TeamPullRequestsResult>;
  gitInfo(this: CobbleService, teamId?: string): Promise<string>;
  pullRequestsText(this: CobbleService, teamId?: string): Promise<string>;
  /** Opens a pull request after the user confirmed it in the chat. */
  openPullRequestFor(this: CobbleService, teamId: string, head?: string, base?: string): Promise<string>;
  /** A pull request's review comments go to the front of the plan as one fix. */
  fixReviewComments(this: CobbleService, teamId: string, number: number): Promise<string>;
  /**
   * The stuck-work watchdog: says once in Your chat what has stopped moving,
   * picks up runs whose Cobble went away, and tells a planner when a task's
   * check keeps failing.
   */
  watchStuckWork(this: CobbleService, teamId?: string, now?: number): Promise<StuckFinding[]>;
  /**
   * Says once when something you asked for reaches the app you are running,
   * and asks whether it works. Your answer is handled by fixFeedback.
   */
  announceFixesIn(this: CobbleService, teamId?: string): Promise<number>;
  /** Your answer right after "is it working?". */
  fixFeedback(this: CobbleService, teamId: string, text: string): Promise<string | null>;
  prFixes(this: CobbleService, teamId: string): { number: number; head: string; runId: string; told?: boolean }[];
  /** Says once in Your chat when a pull request's fixes are ready to push. */
  announcePrFixes(this: CobbleService, teamId?: string): number;
  /** Pushes a finished pull-request fix to the pull request's branch (never forced). */
  pushPrFix(this: CobbleService, teamId: string, number: number): Promise<string>;
  /** Failing CI: its log goes through the error fix loop. */
  fixCi(this: CobbleService, teamId: string, number?: number): Promise<string>;
  /** After adding to the plan: when the team will get to it. */
  whenPickedUp(this: CobbleService, teamId: string): string;
  /** What the command palette searches: recent runs, open plan items and indexed files. */
  paletteSource(this: CobbleService, teamId?: string): Promise<{ runs: { id: string; goal: string; state: string }[]; planItems: string[]; files: string[] }>;
  /** The project's files as a tree (tracked files; never secret files). */
  projectFileTree(this: CobbleService, teamId?: string): Promise<TreeNode[]>;
  /** A project file for the read-only viewer. */
  readProjectFile(this: CobbleService, path: string, teamId?: string): Promise<FileView>;
  /** Symbols by name, from the code index. */
  findProjectSymbols(this: CobbleService, query: string, teamId?: string): SymbolHit[];
  /** A project file's full path, only when it is inside the project and exists. */
  projectFilePath(this: CobbleService, path: string, teamId?: string): string | null;
  /** A failed app update: what broke goes to the front of the plan. */
  fixFailedUpdate(this: CobbleService, teamId: string, result: Partial<PromoteResult>): Promise<void>;
  /**
   * A finished run that clashes with newer team work: the coder resolves the
   * conflict in the run's own branch, Cobble checks it, then it merges.
   */
  resolveConflictFor(this: CobbleService, teamId: string, run: TeamRun): Promise<boolean>;
  /** Runs building backlog items right now, for Autopilot to adopt. */
  liveBacklogRuns(this: CobbleService, teamId: string): TeamRun[];
}

export const workMethods: WorkMethods = {

  teamId(this: CobbleService): string {
    const team = this.activeTeam();
    if (!team) throw new Error("Choose a team first");
    return team.id;
  },

  /**
   * The project's build plan for the app: the backlog Autopilot works from,
   * read from the cobble/autopilot branch when it exists (so items it ticks
   * show up at once), else from docs/BACKLOG.md in the workspace.
   */
  /** The backlog as the team builds it: cobble/autopilot's copy first. */
  async planBacklog(this: CobbleService, teamId: string): Promise<{ text: string; source: string }> {
    const workspace = this.store.team(teamId).workspace;
    if (!workspace) return { text: "", source: "docs/BACKLOG.md" };
    // The team's worktree has cobble/autopilot checked out: reading its file
    // is instant, where each git call costs about a second on Windows.
    const checkedOut = await readFile(join(this.autopilot.path(teamId), "docs", "BACKLOG.md"), "utf8").catch(() => undefined);
    if (checkedOut !== undefined) return { text: checkedOut, source: "cobble/autopilot" };
    try {
      const text = await this.gitBatch(workspace).show("cobble/autopilot", "docs/BACKLOG.md");
      if (text === null) throw new Error("no plan on cobble/autopilot");
      return { text, source: "cobble/autopilot" };
    } catch {
      return {
        text: await readFile(join(workspace, "docs/BACKLOG.md"), "utf8").catch(() => ""),
        source: "docs/BACKLOG.md",
      };
    }
  },

  async teamBuildPlan(this: CobbleService, teamId: string = this.teamId()): Promise<BuildPlanView> {
    const active = this.teamStore
      .runs(teamId)
      .filter((run) => ["running", "paused", "needs_human"].includes(run.state))
      .map((run) => run.goal);
    const { text, source } = await this.planBacklog(teamId);
    const rows = syncPlanItems(this.store.db, teamId, text, this.teamStore.runs(teamId));
    const ids = new Map(rows.map((row) => [row.text, row.id]));
    return buildPlanFromBacklog(text, active, source, (line) => ids.get(planItemText(line)));
  },

  /**
   * Brings the project's documents in the search index up to date, at most
   * once a minute (unless forced). Incremental: only changed files are read.
   */
  async refreshDocs(this: CobbleService, teamId: string = this.teamId(), force: boolean = false): Promise<DocIndexResult | null> {
    // Indexing waits until the first screen is up, so Cobble opens fast.
    if (!this.firstScreenShown) {
      this.afterFirstScreen(() => void this.refreshDocs(teamId, force).catch(() => null));
      return null;
    }
    const last = this.docsRefreshedAt.get(teamId) ?? 0;
    if (!force && Date.now() - last < 60_000) return null;
    this.docsRefreshedAt.set(teamId, Date.now());
    const workspace = this.store.team(teamId).workspace;
    return workspace ? indexWorkspaceDocs(this.store.db, teamId, workspace) : null;
  },

  /**
   * The team's tasks for Cobble's answers: every task of running, paused and
   * waiting runs, and of runs finished in the last three days, with its
   * state, who does it and what it is.
   */
  teamWorkText(this: CobbleService, teamId: string = this.teamId()): string {
    const since = Date.now() - 3 * 24 * 3_600_000;
    const runs = this.teamStore
      .runs(teamId)
      .filter(
        (r) =>
          ["running", "paused", "needs_human"].includes(r.state) ||
          Date.parse(r.updatedAt) > since,
      )
      .slice(0, 8);
    const who = (agent?: string, member?: string) =>
      [member, agent ? agent[0]!.toUpperCase() + agent.slice(1) : ""].filter(Boolean).join(" / ") || "unassigned";
    const lines: string[] = [];
    for (const run of runs) {
      const label = run.goal.replace(/^Backlog item:\s*/i, "").split(/\r?\n/)[0]!.split(/: /)[0]!.slice(0, 90);
      lines.push(`Run "${label}" — ${run.state} (updated ${run.updatedAt.slice(0, 16).replace("T", " ")})`);
      for (const task of this.teamStore.tasks(run.id).slice(0, 14))
        lines.push(`  ${task.id} ${task.state} — ${who(task.agent, task.member)}: ${task.title.slice(0, 100)}`);
    }
    return lines.join("\n").slice(0, 5000) || "No team work in the last three days.";
  },

  /** Updates the work record; a failure there never blocks the work itself. */
  recordRequest(this: CobbleService, update: () => void): void {
    try {
      update();
    } catch {
      /* The record catches up on the next sync. */
    }
  },

  /** The commit the running app was started from (set by the desktop app). */
  setAppCommit(this: CobbleService, commit: string | undefined): void {
    this.appCommit = commit;
  },

  async gitIn(this: CobbleService, cwd: string, ...args: string[]): Promise<string> {
    return (
      await promisify(execFile)(this.gitBinary, ["-C", cwd, ...args], {
        windowsHide: true,
        timeout: 30_000,
        maxBuffer: 8_000_000,
      })
    ).stdout.trim();
  },

  /** Run id prefix -> the commit that merged its item, from cobble/autopilot. */
  async mergedCommits(this: CobbleService, workspace: string): Promise<Map<string, string>> {
    // Worked out again only when the autopilot branch has moved.
    return this.mergedTips.get(this.gitBatch(workspace), AUTOPILOT_BRANCH, async () => {
      const map = new Map<string, string>();
      const log = await this.gitIn(workspace, "log", "-n", "400", "--format=%H %s", AUTOPILOT_BRANCH).catch(() => "");
      for (const line of log.split(/\r?\n/)) {
        const m = /^([0-9a-f]{40}) autopilot: done: .*\(run ([0-9a-f]{8})\)$/.exec(line);
        if (m && !map.has(m[2]!)) map.set(m[2]!, m[1]!);
      }
      return map;
    });
  },

  /** The long-lived git reader for a repository. */
  gitBatch(this: CobbleService, repo: string): GitBatch {
    let batch = this.gitBatches.get(repo);
    if (!batch) {
      batch = new GitBatch(repo, this.gitBinary);
      this.gitBatches.set(repo, batch);
    }
    return batch;
  },

  /** Whether the running app contains a commit. */
  async inAppCheck(this: CobbleService, workspace: string): Promise<((commit: string) => boolean) | undefined> {
    const head = this.appCommit;
    if (!head) return undefined;
    if (this.appCommits?.head !== head) {
      const list = await this.gitIn(workspace, "rev-list", "-n", "5000", head).catch(() => "");
      this.appCommits = { head, set: new Set(list.split(/\r?\n/).filter(Boolean)) };
    }
    const set = this.appCommits.set;
    return (commit) => set.has(commit);
  },

  /** Mirrors the build plan into the work record and returns its context. */
  async syncWork(this: CobbleService, teamId: string): Promise<{ runs: TeamRun[]; inApp: ((commit: string) => boolean) | undefined; }> {
    const workspace = this.store.team(teamId)?.workspace ?? "";
    const { text } = await this.planBacklog(teamId).catch(() => ({ text: "" }));
    const runs = this.teamStore.runs(teamId);
    const merged = workspace ? await this.mergedCommits(workspace) : new Map<string, string>();
    syncPlanItems(this.store.db, teamId, text, runs, merged);
    const inApp = workspace ? await this.inAppCheck(workspace) : undefined;
    return { runs, inApp };
  },

  /**
   * The planned, running and recently finished work with where each
   * stands: plan items, and the tasks of current and recent runs (a fix can
   * be a task inside another item's run).
   */
  async trackedWork(this: CobbleService, teamId: string = this.teamId()): Promise<TrackedWork[]> {
    const { runs, inApp } = await this.syncWork(teamId);
    const items = planItems(this.store.db, teamId, true);
    const runById = new Map(runs.map((r) => [r.id, r]));
    const open = queueOrder(items, (id) => runById.get(id)?.state);
    const out: TrackedWork[] = [];
    const statusOf = (item: (typeof items)[number]) => {
      const run = item.runId ? runById.get(item.runId) : undefined;
      const position = open.findIndex((o) => o.id === item.id);
      return itemStatus(item, {
        ...(position >= 0 ? { openPosition: position } : {}),
        ...(run ? { run, tasks: this.teamStore.tasks(run.id) } : {}),
        ...(inApp ? { inApp } : {}),
      });
    };
    for (const item of items) {
      if (item.state === "removed") continue;
      const s = statusOf(item);
      out.push({ key: item.id, text: item.text, state: item.state, ...(item.runId ? { runId: item.runId } : {}), status: s.status, detail: s.detail, itemText: item.text });
    }
    const since = Date.now() - 7 * 24 * 3_600_000;
    for (const run of runs) {
      if (!["running", "paused", "needs_human"].includes(run.state) && Date.parse(run.updatedAt) < since) continue;
      const item = items.find((i) => i.runId === run.id);
      const s = item ? statusOf(item) : undefined;
      for (const task of this.teamStore.tasks(run.id)) {
        const name = ({ codex: "Codex", claude: "Claude", gemini: "Gemini", free: "the local model" } as Record<string, string>)[task.agent] ?? task.agent;
        const taskWord = task.state === "done" ? "finished" : task.state === "running" ? "is working on" : `has (${task.state})`;
        const done = s && (s.status === "merged" || s.status === "in_app");
        out.push({
          key: `task:${run.id}:${task.id}`,
          text: task.title,
          state: task.state,
          runId: run.id,
          status: done ? s!.status : task.state === "done" ? "checking" : "building",
          detail: `${name} ${taskWord} ${task.id} “${task.title.slice(0, 90)}”${s ? `, part of “${item!.text.split(/ — done when:|: /)[0]!.slice(0, 60)}”: ${s.detail}` : "."}`,
          ...(item ? { itemText: item.text } : {}),
        });
      }
    }
    return out;
  },

  /** Your requests with where each stands, for the chips in Your chat. */
  async teamRequests(this: CobbleService, teamId: string = this.teamId()): Promise<RequestView[]> {
    const { inApp } = await this.syncWork(teamId);
    return requestViews(this.store.db, teamId, {
      run: (id) => this.teamStore.run(id),
      tasks: (runId) => this.teamStore.tasks(runId),
      ...(inApp ? { inApp } : {}),
    });
  },

  /**
   * The error fix loop: a failing command's errors (file, line, message) go
   * to the front of the build plan as a fix, once per distinct failure.
   */
  async addErrorFix(this: CobbleService, teamId: string, command: string, output: string, what?: string): Promise<{ added: boolean; spots: ErrorSpot[] }> {
    const workspace = this.store.team(teamId)?.workspace;
    const spots = parseErrors(output, workspace);
    const key = `${teamId}\n${command}\n${spots.map((s) => `${s.file}:${s.line}`).join(",") || output.slice(-300)}`;
    if (this.fixesAdded.has(key)) return { added: false, spots };
    this.fixesAdded.add(key);
    const item = errorFixItem(command, output, spots, what);
    await this.addRoadmap(`Fix ${what ?? command}`, [item], DEFAULT_BACKLOG, { front: true });
    this.emit("team", null);
    return { added: true, spots };
  },

  /** "fix the build" in Your chat: runs it now, and if it fails puts the fix first. */
  async fixFailing(this: CobbleService, text: string, teamId: string = this.teamId()): Promise<string> {
    const workspace = this.store.team(teamId)?.workspace;
    if (!workspace) return "Choose a project with a folder first.";
    let scripts: Record<string, string> = {};
    try {
      scripts = (JSON.parse(await readFile(join(workspace, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {};
    } catch {
      /* Not a Node project: only "fix: <command>" works. */
    }
    const request = fixRequest(text, scripts);
    if (!request) return "I could not tell which command to run. Say \u201cfix: <command>\u201d, for example \u201cfix: npm run build\u201d.";
    const command = validCheckCommand(request.command)!;
    const result = await runCheck(command, workspace, 10 * 60_000);
    if (result.passed) return `\`${command}\` passes now, so there is nothing to fix.`;
    const { added, spots } = await this.addErrorFix(teamId, command, result.output, request.what);
    return [
      `\`${command}\` fails${spots.length ? " here" : ""}:`,
      spots.length ? spotsText(spots) : result.output.trim().split(/\r?\n/).slice(-6).join("\n"),
      added
        ? `I put the fix at the front of the build plan${this.keepBuilding(teamId) ? "; the team starts on it next" : "; turn on Keep building to have the team start on it"}.`
        : "The fix for this is already in the build plan.",
    ].join("\n");
  },

  workspaceOf(this: CobbleService, teamId: string): string {
    const workspace = this.store.team(teamId)?.workspace;
    if (!workspace) throw new Error("Choose a project with a folder first.");
    return workspace;
  },

  async teamGit(this: CobbleService, teamId: string): Promise<import("../shared/types").TeamGitResult> {
    try {
      return { ok: true, overview: await gitOverview(this.gitRunner, this.workspaceOf(teamId)) };
    } catch (error) {
      return { ok: false, error: cleanGitText(/not a git repository/i.test(String(error)) ? "This project is not a Git repository yet." : `Git said: ${String(error).slice(0, 300)}`) };
    }
  },

  async teamPullRequests(this: CobbleService, teamId: string): Promise<import("../shared/types").TeamPullRequestsResult> {
    try {
      return { ok: true, pullRequests: await pullRequests(this.ghRunner, this.workspaceOf(teamId)) };
    } catch (error) {
      return { ok: false, error: cleanGitText(ghProblem(error)) };
    }
  },

  async gitInfo(this: CobbleService, teamId: string = this.teamId()): Promise<string> {
    try {
      return overviewText(await gitOverview(this.gitRunner, this.workspaceOf(teamId)));
    } catch (error) {
      return /not a git repository/i.test(String(error)) ? "This project is not a Git repository yet." : `Git said: ${String(error).slice(0, 300)}`;
    }
  },

  async pullRequestsText(this: CobbleService, teamId: string = this.teamId()): Promise<string> {
    try {
      return pullRequestsText(await pullRequests(this.ghRunner, this.workspaceOf(teamId)));
    } catch (error) {
      return ghProblem(error);
    }
  },

  /** Opens a pull request after the user confirmed it in the chat. */
  async openPullRequestFor(this: CobbleService, teamId: string, head?: string, base?: string): Promise<string> {
    const cwd = this.workspaceOf(teamId);
    try {
      const branch = head ?? (await this.gitRunner(["rev-parse", "--abbrev-ref", "HEAD"], cwd)).trim();
      const range = base ? `${base}..${branch}` : branch;
      const subjects = (await this.gitRunner(["log", "-30", "--format=%s", range], cwd).catch(() => ""))
        .split(/\r?\n/)
        .filter(Boolean);
      const done = subjects
        .map((s) => /^autopilot: done: (.+?)(?: \(run [0-9a-f]+\))?$/.exec(s)?.[1]?.split(/: /)[0])
        .filter((s): s is string => !!s);
      const title = done.length === 1 ? done[0]! : done.length ? `${done.length} finished items from Cobble's team` : (subjects[0] ?? `Changes on ${branch}`);
      const body = [
        "Opened from Cobble.",
        done.length ? `\nFinished:\n${done.map((d) => `- ${d}`).join("\n")}` : "",
        subjects.length ? `\nCommits:\n${subjects.slice(0, 20).map((s) => `- ${s}`).join("\n")}` : "",
      ].join("\n");
      const url = await openPullRequest(this.ghRunner, cwd, { head: branch, ...(base ? { base } : {}), title, body });
      return `Opened the pull request: ${url}`;
    } catch (error) {
      return ghProblem(error);
    }
  },

  /** A pull request's review comments go to the front of the plan as one fix. */
  async fixReviewComments(this: CobbleService, teamId: string, number: number): Promise<string> {
    try {
      const cwd = this.workspaceOf(teamId);
      const pr = await reviewComments(this.ghRunner, cwd, number);
      if (!pr.comments.length) return `Pull request #${number} has no review comments to fix.`;
      // The fixes are built on the pull request's own branch, in a run of
      // their own next to the build plan's work.
      await this.gitRunner(["fetch", "origin", `+refs/heads/${pr.head}:refs/remotes/origin/${pr.head}`], cwd);
      const run = await this.agentTeam.startRun(
        teamId,
        `${PR_FIX_PREFIX}#${number} (${pr.head})\n\n${reviewFixItem(number, pr).replace(/^- \[ \] /, "")}`,
        {},
        {},
        { baseRef: `origin/${pr.head}`, checkCommand: AUTO_CHECK, maxActiveRuns: 4 },
      );
      this.store.set(`teamPrFixes:${teamId}`, [
        ...this.prFixes(teamId).filter((f) => f.number !== number),
        { number, head: pr.head, runId: run.id },
      ]);
      this.emit("team", run.id);
      return `The team is fixing ${pr.comments.length} review comment${pr.comments.length === 1 ? "" : "s"} on #${number}, on its own branch ${pr.head}, next to the other work. I'll tell you when the fixes are ready to push.`;
    } catch (error) {
      return ghProblem(error);
    }
  },

  /**
   * The stuck-work watchdog: says once in Your chat what has stopped moving,
   * picks up runs whose Cobble went away, and tells a planner when a task's
   * check keeps failing.
   */
  async watchStuckWork(this: CobbleService, teamId: string = this.teamId(), now: number = Date.now()): Promise<StuckFinding[]> {
    const runs = this.teamStore.runs(teamId);
    const findings = findStuckWork({
      runs,
      tasks: (id) => this.teamStore.tasks(id),
      events: (id) => this.teamStore.events(id, 300).map((e) => ({ kind: e.kind, message: e.message, ...(e.taskId ? { taskId: e.taskId } : {}) })),
      lastUpdate: this.teamPromotions(teamId).at(-1) ?? null,
      now,
    });
    const key = `teamStuckSaid:${teamId}`;
    const said = new Set(this.store.setting<string[]>(key, []));
    const fresh = findings.filter((f) => !said.has(f.key));
    for (const finding of fresh) {
      said.add(finding.key);
      const run = finding.runId ? runs.find((r) => r.id === finding.runId) : undefined;
      if (finding.kind === "orphaned" && run && !this.agentTeam.ownsRun(run.id)) {
        this.agentTeam.recover(new Set([run.id]));
        await this.teamRunCommand(run.id, "resume").catch(() => undefined);
      }
      if (finding.kind === "check-failing" && run)
        try {
          addTopic(this.store.db, teamId, { question: `Why does this keep failing its check, and what approach would work? ${finding.text.slice(0, 300)}`, why: "A task failed its check three times", origin: "failure" });
        } catch {
          /* Research topics are optional. */
        }
      if (finding.kind === "check-failing" && run)
        this.agentTeam.forwardFromChat(
          run.id,
          "A task has failed its check three times. Do not retry it the same way: read the failing output, change the approach or split the task, and say what you changed.",
          finding.text,
        );
      this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text: finding.text });
    }
    if (fresh.length) {
      this.store.set(key, [...said].slice(-300));
      this.emit("team", null);
    }
    return fresh;
  },

  /**
   * Says once when something you asked for reaches the app you are running,
   * and asks whether it works. Your answer is handled by fixFeedback.
   */
  async announceFixesIn(this: CobbleService, teamId: string = this.teamId()): Promise<number> {
    const views = await this.teamRequests(teamId);
    let told = 0;
    for (const view of views) {
      if (view.status !== "in_app" || view.kind === "question") continue;
      if (requestEvents(this.store.db, view.id).includes("told")) continue;
      requestEvent(this.store.db, view.id, "told");
      const name = (view.itemText ?? "").replace(/^Reported by the user:\s*/i, "").split(/ — done when:|: /)[0]!.slice(0, 90);
      const message = this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        text: `${name ? `\u201c${name}\u201d` : "The fix you asked for"} is in your app now. Is it working? Answer \u201cyes\u201d, or tell me what is still wrong.`,
      });
      this.store.set(`teamFixAsk:${teamId}`, { requestId: view.id, messageId: message.id, name, at: new Date().toISOString() });
      told++;
    }
    if (told) this.emit("team", null);
    return told;
  },

  /** Your answer right after "is it working?". */
  async fixFeedback(this: CobbleService, teamId: string, text: string): Promise<string | null> {
    const key = `teamFixAsk:${teamId}`;
    const ask = this.store.setting<{ requestId: string; messageId: string; name: string; at: string } | null>(key, null);
    if (!ask || Date.now() - Date.parse(ask.at) > 2 * 86_400_000) return null;
    // Only right after the question: nothing else said since.
    const recent = this.teamStore.projectChatMessages(teamId).slice(-3);
    if (!recent.some((m) => m.id === ask.messageId)) return null;
    const t = text.trim();
    if (/^(?:yes|yep|yeah|yup|works|it works|working|it'?s working|fixed|all good|looks good|perfect|great)\b[^?]*$/i.test(t)) {
      requestEvent(this.store.db, ask.requestId, "confirmed");
      this.store.set(key, null);
      this.emit("team", null);
      return `Great, marked as confirmed.`;
    }
    if (/^(?:no|nope|not really|still|it'?s still|doesn'?t|does not|not working|broken)\b/i.test(t) || /\b(?:still (?:broken|not working|happening|there)|doesn'?t work|not fixed)\b/i.test(t)) {
      requestEvent(this.store.db, ask.requestId, "still broken", t);
      this.store.set(key, null);
      const item = `- [ ] Reported by the user: ${ask.name || "the earlier fix"} is still not right after the fix. The user says: ${t.replace(/\s+/g, " ").slice(0, 400)} \u2014 done when: what the user describes no longer happens, and a test covers it.`;
      await this.addRoadmap(`Still broken: ${ask.name}`, [item], DEFAULT_BACKLOG, { front: true });
      this.emit("team", null);
      return `Sorry about that. I put it back at the front of the build plan with what you said, so the team fixes it next.`;
    }
    return null;
  },

  prFixes(this: CobbleService, teamId: string): { number: number; head: string; runId: string; told?: boolean }[] {
    return this.store.setting<{ number: number; head: string; runId: string; told?: boolean }[]>(`teamPrFixes:${teamId}`, []);
  },

  /** Says once in Your chat when a pull request's fixes are ready to push. */
  announcePrFixes(this: CobbleService, teamId: string = this.teamId()): number {
    let told = 0;
    const list = this.prFixes(teamId).map((fix) => {
      const run = this.teamStore.run(fix.runId);
      if (fix.told || !run || !["done", "failed", "stopped"].includes(run.state)) return fix;
      this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        text:
          run.state === "done"
            ? `The fixes for pull request #${fix.number} are ready on ${run.runBranch}. Say \u201cpush the fixes to PR ${fix.number}\u201d to update the pull request (branch ${fix.head}).`
            : `The fixes for pull request #${fix.number} did not finish (${run.state}${run.pausedReason ? `: ${run.pausedReason}` : ""}).`,
      });
      told++;
      return { ...fix, told: true };
    });
    if (told) {
      this.store.set(`teamPrFixes:${teamId}`, list);
      this.emit("team", null);
    }
    return told;
  },

  /** Pushes a finished pull-request fix to the pull request's branch (never forced). */
  async pushPrFix(this: CobbleService, teamId: string, number: number): Promise<string> {
    const fix = this.prFixes(teamId).find((f) => f.number === number);
    if (!fix) return `The team has no fixes for pull request #${number}. Say \u201cfix the review comments on PR ${number}\u201d first.`;
    const run = this.teamStore.run(fix.runId);
    if (!run || run.state !== "done") return `The fixes for #${number} are not finished yet (${run?.state ?? "unknown"}).`;
    try {
      await this.gitRunner(["push", "origin", `${run.runBranch}:refs/heads/${fix.head}`], this.workspaceOf(teamId));
      return `Pushed the fixes to ${fix.head}; pull request #${number} is updated.`;
    } catch (error) {
      const text = String(error);
      return /non-fast-forward|rejected|fetch first/i.test(text)
        ? `${fix.head} changed on GitHub since the fixes started, so nothing was pushed. Say \u201cfix the review comments on PR ${number}\u201d again to redo them on the latest version.`
        : `Git said: ${text.split(/\r?\n/).filter(Boolean).slice(-2).join(" ").slice(0, 300)}`;
    }
  },

  /** Failing CI: its log goes through the error fix loop. */
  async fixCi(this: CobbleService, teamId: string, number?: number): Promise<string> {
    const cwd = this.workspaceOf(teamId);
    try {
      const branch = number
        ? (JSON.parse(await this.ghRunner(["pr", "view", String(number), "--json", "headRefName"], cwd)) as { headRefName: string }).headRefName
        : (await this.gitRunner(["rev-parse", "--abbrev-ref", "HEAD"], cwd)).trim();
      const failed = await failedCiLog(this.ghRunner, cwd, branch);
      if (!failed) return `CI on ${branch} has no failing run right now.`;
      const { added, spots } = await this.addErrorFix(teamId, `CI \u201c${failed.name}\u201d on ${branch}`, failed.log, `CI \u201c${failed.name}\u201d`);
      return [
        `CI \u201c${failed.name}\u201d fails on ${branch}${spots.length ? " here" : ""}:`,
        spots.length ? spotsText(spots) : failed.log.trim().split(/\r?\n/).slice(-6).join("\n"),
        added ? "I put the fix at the front of the build plan." : "The fix for this is already in the build plan.",
      ].join("\n");
    } catch (error) {
      return ghProblem(error);
    }
  },

  /** After adding to the plan: when the team will get to it. */
  whenPickedUp(this: CobbleService, teamId: string): string {
    try {
      const working =
        this.autopilotStatus(teamId).active ||
        this.teamStore
          .runsInState(["running", "paused"])
          .some((run) => run.teamId === teamId);
      if (working) return ". Nothing was stopped: the team picks it up after the work in progress.";
      return this.keepBuilding(teamId)
        ? ". The team starts on it shortly."
        : ". Turn on Keep building to have the team start on it.";
    } catch {
      return "";
    }
  },

  /** What the command palette searches: recent runs, open plan items and indexed files. */
  async paletteSource(this: CobbleService, teamId: string = this.store.setting<string | null>("activeTeamId", null) ?? ""): Promise<{ runs: { id: string; goal: string; state: string }[]; planItems: string[]; files: string[] }> {
    if (!teamId || !this.hasTeam(teamId)) return { runs: [], planItems: [], files: [] };
    const runs = this.teamStore.runs(teamId).slice(0, 20).map((r) => ({ id: r.id, goal: r.goal, state: r.state }));
    const planItems = openBacklogItems((await this.planBacklog(teamId).catch(() => ({ text: "" }))).text).map((i) => i.text);
    let files: string[] = [];
    try {
      files = (this.store.db.prepare("SELECT path FROM team_doc_files WHERE team_id=? ORDER BY path LIMIT 3000").all(teamId) as { path: string }[]).map((r) => r.path);
    } catch {
      /* nothing indexed yet */
    }
    return { runs, planItems, files };
  },

  /** The project's files as a tree (tracked files; never secret files). */
  async projectFileTree(this: CobbleService, teamId: string = this.teamId()): Promise<TreeNode[]> {
    const workspace = this.workspaceOf(teamId);
    if (!workspace) return [];
    let paths = (await this.gitIn(workspace, "ls-files").catch(() => "")).split(/\r?\n/).filter(Boolean);
    if (!paths.length) {
      try {
        paths = (this.store.db.prepare("SELECT path FROM team_doc_files WHERE team_id=?").all(teamId) as { path: string }[]).map((r) => r.path);
      } catch {
        paths = [];
      }
    }
    return fileTree(paths.filter((p) => !isSecretPath(p)).slice(0, 20_000));
  },

  /** A project file for the read-only viewer. */
  async readProjectFile(this: CobbleService, path: string, teamId: string = this.teamId()): Promise<FileView> {
    const full = this.projectFilePath(path, teamId);
    if (!full || isSecretPath(path)) throw new Error("That file is not in this project.");
    return fileView(path.replace(/\\/g, "/"), await readFile(full));
  },

  /** Symbols by name, from the code index. */
  findProjectSymbols(this: CobbleService, query: string, teamId: string = this.teamId()): SymbolHit[] {
    return findSymbols(this.store.db, teamId, query);
  },

  /** A project file's full path, only when it is inside the project and exists. */
  projectFilePath(this: CobbleService, path: string, teamId: string = this.teamId()): string | null {
    const workspace = this.workspaceOf(teamId);
    if (!workspace || typeof path !== "string" || /[\0]/.test(path)) return null;
    const full = resolve(workspace, path);
    const rel = relative(resolve(workspace), full);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    return existsSync(full) ? full : null;
  },

  /** A failed app update: what broke goes to the front of the plan. */
  async fixFailedUpdate(this: CobbleService, teamId: string, result: Partial<PromoteResult>): Promise<void> {
    const failed = result.steps?.find((step) => !step.passed);
    if (!failed) return;
    const command =
      failed.name === "tests" && failed.failedFiles?.length
        ? DEFAULT_PROMOTE_STEPS.testAll.replace(/test\/\*\.test\.ts$/, failed.failedFiles.map((f) => `"${f}"`).join(" "))
        : failed.name === "typecheck"
          ? DEFAULT_PROMOTE_STEPS.typecheck
          : failed.name === "build"
            ? DEFAULT_PROMOTE_STEPS.build
            : DEFAULT_PROMOTE_STEPS.smoke;
    const { added } = await this.addErrorFix(teamId, command, failed.output, `the ${failed.name} that blocked the app update`);
    if (added)
      this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        text: `The team's new work did not pass ${failed.name}, so your app keeps the current version. I put the fix at the front of the build plan.`,
      });
  },

  /**
   * A finished run that clashes with newer team work: the coder resolves the
   * conflict in the run's own branch, Cobble checks it, then it merges.
   */
  async resolveConflictFor(this: CobbleService, teamId: string, run: TeamRun): Promise<boolean> {
    const wt = new Worktrees(run.workspace, this.worktreeRoot, this.gitBinary);
    const runPath = wt.runPath(run.id);
    if (!existsSync(runPath)) return false;
    const roles = this.teamStore.roles(teamId);
    const agent = [roles.coder, roles.generator, roles.planner].find(
      (a): a is TeamAgentId => !!a && !this.limits.status(a).stopped,
    );
    if (!agent) return false;
    const adapter = this.teamAdapters[agent];
    const result = await resolveRunConflict(
      {
        git: async (cwd, ...args) =>
          (await promisify(execFile)(this.gitBinary, ["-C", cwd, ...args], { windowsHide: true, timeout: 120_000, maxBuffer: 8_000_000 })).stdout,
        resolve: async (cwd, prompt) => {
          const reply = await adapter.run({ cwd, prompt, readOnly: false, network: false, timeoutMs: 20 * 60_000 });
          return { ok: reply.exitCode === 0 && !reply.rateLimited && !reply.authRequired, note: reply.finalText.slice(0, 300) };
        },
        check: async (cwd, files) => {
          const command = await autoCheckCommand(cwd, files).catch(() => undefined);
          if (!command) return { passed: true, output: "" };
          const linked = await wt.linkDependencies(cwd).catch(() => [] as string[]);
          try {
            return await runCheck(command, cwd, 15 * 60_000);
          } finally {
            if (linked.length) await wt.unlinkDependencies(cwd).catch(() => undefined);
          }
        },
      },
      { runPath, target: AUTOPILOT_BRANCH, goal: run.goal.replace(/^Backlog item:\s*/i, "").split(/\r?\n/)[0]! },
    ).catch((error: unknown) => ({ resolved: false, files: [] as string[], message: String(error) }));
    this.teamStore.event(run.id, "merge", `Merge conflict: ${result.resolved ? "" : "not "}resolved by Cobble (${result.message})`);
    if (result.files.length)
      this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        text: result.resolved
          ? `“${run.goal.replace(/^Backlog item:\s*/i, "").split(/ — done when:|: /)[0]!.slice(0, 80)}” clashed with newer work in ${result.files.join(", ")}. ${AGENT_NAMES[agent]} resolved it and the checks passed, so it is merged.`
          : `“${run.goal.replace(/^Backlog item:\s*/i, "").split(/ — done when:|: /)[0]!.slice(0, 80)}” clashed with newer work in ${result.files.join(", ")} and could not be resolved automatically (${result.message.slice(0, 200)}); it is set aside in the build plan.`,
      });
    this.emit("team", run.id);
    return result.resolved;
  },

  /** Runs building backlog items right now, for Autopilot to adopt. */
  liveBacklogRuns(this: CobbleService, teamId: string): TeamRun[] {
    return this.teamStore
      .runsInState(["running", "paused"])
      .filter((run) => run.teamId === teamId && run.goal.startsWith("Backlog item: "));
  },
};
