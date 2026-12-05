/**
 * CobbleService methods: workspace. Attached to CobbleService's
 * prototype in service.ts, so callers use them as before.
 */
import { setupProject as prepareProject, type ProjectGitRunner } from "./project-setup";
import type { ProjectSetupInput, ProjectSetupResult } from "../shared/types";
import { saveProjectMap } from "./team/work-ledger";
import { COVERAGE_NO_WORKSPACE_NOTE } from "../shared/monitoring";
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { requiredText } from "./plan";
import { emptyGraph, matchesPath, extractContracts } from "./graph";
import { previewRevert, applyRevert } from "./revert";
import { gitFacts, integrateApproved } from "./git-main";
import { exceptionPolicyKey } from "./plan-policy";
import { type ReviewOutcome } from "./review/supervisor";
import { buildReviewPacket } from "./review/packet";
import { createDatabaseBackup, restoreDatabaseCopy } from "./database-backup";
import { DATA_HEALTH_BACKUP_KEY } from "./data-health";
import { planGuardEntries } from "./team/plan-guard";
import { projectSummaries } from "./team/projects";
import { maintenanceStatus, pruneResolvedBatches } from "./maintenance";
import { analysisContext, hash, type AnalysisJob } from "./analysis/ledger";
import type { ExtendedAction, AppState, Team } from "../shared/types";
import type { CobbleService } from "./service";
import type { RevertPreview } from "../shared/types";
import type { PlanRetrieval } from "../shared/types";
import { deriveDependencies } from "./graph";

export interface WorkspaceMethods {
  setupProject(this: CobbleService, input: ProjectSetupInput, runGit?: ProjectGitRunner): Promise<ProjectSetupResult>;
  createBackup(this: CobbleService, destination: string): Promise<{ path: string; bytes: number; sameDeviceOnly: true; }>;
  restoreBackupCopy(this: CobbleService, source: string, destination: string): Promise<{ path: string; offline: true; }>;
  maintenance(this: CobbleService, days?: number): { days: number; cutoff: string; databaseBytes: number; activities: number; messages: number; queued: number; revertBatches: number; eligibleBatches: number; eligibleBytes: number; analysisBatches: number; eligibleAnalysisBatches: number; eligibleAnalysisBytes: number; };
  pruneLocalHistory(this: CobbleService, days: number): { removedBatches: number; removedSourceBytes: number; removedAnalysisBatches: number; days: number; cutoff: string; databaseBytes: number; activities: number; messages: number; queued: number; revertBatches: number; eligibleBatches: number; eligibleBytes: number; analysisBatches: number; eligibleAnalysisBatches: number; eligibleAnalysisBytes: number; };
  activeTeam(this: CobbleService): Team | null;
  state(this: CobbleService): AppState;
  changed(this: CobbleService): void;
  action(this: CobbleService, action: ExtendedAction): Promise<AppState>;
  requireOwner(this: CobbleService): Team;
  previewRevert(this: CobbleService, activityId: string): Promise<RevertPreview>;
  applyRevert(this: CobbleService, activityId: string, token: string): Promise<void>;
  integrateMain(this: CobbleService, proposalId: string): Promise<void>;
  performIntegration(this: CobbleService, proposalId: string): Promise<void>;
  bindWorkspace(this: CobbleService, path: string): Promise<void>;
  report(this: CobbleService): string;
  searchPlan(this: CobbleService, query: string): PlanRetrieval;
  /** Trusted backend diagnostic only; no renderer action, model execution or alert authority. */
  preflightReview(this: CobbleService, batchId: string): Promise<ReviewOutcome>;
}

export const workspaceMethods: WorkspaceMethods = {

  async setupProject(this: CobbleService, input: ProjectSetupInput, runGit?: ProjectGitRunner): Promise<ProjectSetupResult> {
    if (this.settingUpProject) throw new Error("A project is already being set up. Please wait.");
    if (!this.store.profile()) throw new Error("Set up your profile first");
    this.settingUpProject = true;
    try {
      const result = await prepareProject(input, runGit);
      const canonical = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
      let team = this.store.teams().find(t => t.workspace && canonical(t.workspace) === canonical(result.workspace));
      if (!team) for (const candidate of this.store.teams()) {
        if (!candidate.workspace) continue;
        try {
          if (canonical(await realpath(candidate.workspace)) === canonical(result.workspace)) { team = candidate; break; }
        } catch { /* An unavailable older workspace cannot match. */ }
      }
      if (!team) {
        await this.action({ type: "createTeam", name: result.name, plan: result.plan, workspace: result.workspace });
        team = this.store.teams().find(t => t.workspace && canonical(t.workspace) === canonical(result.workspace));
      }
      if (!team) throw new Error("The project could not be registered.");
      saveProjectMap(this.store.db, team.id, result.workspace, result.map);
      return { ...result, teamId: team.id };
    } finally { this.settingUpProject = false; }
  },

  async createBackup(this: CobbleService, destination: string): Promise<{ path: string; bytes: number; sameDeviceOnly: true; }> {
    if (this.closed) throw new Error("Cobble is closing");
    if (this.backupTasks.size)
      throw new Error("A backup or recovery is already in progress");
    const task = createDatabaseBackup(this.store, destination, this.secrets);
    this.backupTasks.add(task);
    try {
      const result = await task;
      this.store.set(DATA_HEALTH_BACKUP_KEY, result.path);
      return result;
    } finally {
      this.backupTasks.delete(task);
    }
  },

  async restoreBackupCopy(this: CobbleService, source: string, destination: string): Promise<{ path: string; offline: true; }> {
    if (this.closed) throw new Error("Cobble is closing");
    if (this.backupTasks.size)
      throw new Error("A backup or recovery is already in progress");
    const task = restoreDatabaseCopy(source, destination, this.secrets);
    this.backupTasks.add(task);
    try {
      return await task;
    } finally {
      this.backupTasks.delete(task);
    }
  },

  maintenance(this: CobbleService, days: number = 30): { days: number; cutoff: string; databaseBytes: number; activities: number; messages: number; queued: number; revertBatches: number; eligibleBatches: number; eligibleBytes: number; analysisBatches: number; eligibleAnalysisBatches: number; eligibleAnalysisBytes: number; } {
    return maintenanceStatus(this.store, days);
  },

  pruneLocalHistory(this: CobbleService, days: number): { removedBatches: number; removedSourceBytes: number; removedAnalysisBatches: number; days: number; cutoff: string; databaseBytes: number; activities: number; messages: number; queued: number; revertBatches: number; eligibleBatches: number; eligibleBytes: number; analysisBatches: number; eligibleAnalysisBatches: number; eligibleAnalysisBytes: number; } {
    if (
      this.closed ||
      this.integrating ||
      this.observing ||
      this.network.hosting.frozen
    )
      throw new Error(
        "Wait for current work to finish before maintaining local history",
      );
    const result = pruneResolvedBatches(this.store, days);
    this.changed();
    return result;
  },

  activeTeam(this: CobbleService): Team | null {
    const id = this.store.setting<string | null>("activeTeamId", null);
    return id ? (this.store.teams().find((t) => t.id === id) ?? null) : null;
  },

  state(this: CobbleService): AppState {
    const teams = this.store.teams();
    const profile = this.store.profile();
    const team = this.activeTeam();
    const paused = this.store.setting("paused", false);
    return {
      hosting: this.network.hosting.state(),
      policy: team
        ? {
            pendingManagerChanges: Number(
              this.store.db
                .prepare(
                  "SELECT COUNT(*) AS n FROM outbox WHERE team_id=? AND kind='owner-admin' AND json_extract(data,'$.command') IN ('approve-plan-exception','revoke-plan-exception')",
                )
                .get(team.id)!.n,
            ),
          }
        : undefined,
      analysis: team ? this.analysis.summary(team.id) : undefined,
      monitoring: this.observer?.status,
      review: {
        mode: this.reviewWorker ? "preflight-only" : "not-configured",
        semanticEnabled: false,
        busy: this.reviewWorker?.state.busy ?? false,
        resourceControl:
          this.reviewWorker?.state.resourceControl ?? "process-only",
      },
      agentTracking: team ? this.agentEvents.summary(team.id) : undefined,
      profile,
      teams,
      projects: projectSummaries(teams, (id) => this.teamStore.runs(id, 20)),
      activeTeamId: team?.id ?? null,
      members: team ? this.store.members(team.id) : [],
      activities: team ? this.store.activities(team.id) : [],
      teamGuard: team
        ? planGuardEntries(
            this.teamStore.runs(team.id, 20).map((run) => ({
              run,
              tasks: this.teamStore.tasks(run.id),
            })),
          )
        : [],
      messages: team && profile ? this.store.messages(team.id, profile.id) : [],
      invites:
        team && team.ownerId === profile?.id ? this.store.invites(team.id) : [],
      ide: this.bridge.current,
      paused,
      watching: !!this.observer && !paused,
      companion: {
        mode: "normal",
        availability: profile?.availability ?? "available",
      },
      network: {
        ...this.network.state,
        relayUrl: this.store.setting("internetRelay", ""),
      },
      coverage: this.monitoringError
        ? [this.monitoringError]
        : (this.observer?.coverage ?? [COVERAGE_NO_WORKSPACE_NOTE]),
      planHistory: team ? this.store.history(team.id) : [],
      notifications: team ? this.store.notices(team.id) : [],
      completions: team ? this.collaboration.completions(team.id) : [],
      proposals: team ? this.collaboration.proposals(team.id) : [],
    };
  },

  changed(this: CobbleService): void {
    if (!this.closed) this.emit("change", this.state());
  },

  async action(this: CobbleService, action: ExtendedAction): Promise<AppState> {
    if (this.closed) throw new Error("Cobble is closing");
    if (
      !action ||
      typeof action !== "object" ||
      typeof action.type !== "string"
    )
      throw new Error("Invalid action");
    const beforeTeam = this.activeTeam();
    if (
      this.network.hosting.frozen &&
      [
        "deleteTeam",
        "createTeam",
        "selectTeam",
        "join",
        "host",
        "updatePlan",
        "approvePlanException",
        "revokePlanException",
        "configureModule",
        "captureContracts",
        "amendFromActivity",
        "revokeMember",
        "rotateCode",
        "decideJoin",
        "configureHosting",
        "evaluateHosting",
      ].includes(action.type)
    )
      throw new Error(
        "Host handover is in progress; wait for the acknowledged server",
      );
    if (
      this.integrating &&
      [
        "deleteTeam",
        "createTeam",
        "selectTeam",
        "join",
        "host",
        "updatePlan",
        "approvePlanException",
        "revokePlanException",
        "configureModule",
        "captureContracts",
        "amendFromActivity",
        "revokeMember",
        "decideJoin",
        "configureHosting",
        "evaluateHosting",
      ].includes(action.type)
    )
      throw new Error(
        "Finish the approved main integration before changing the team or its agreements",
      );
    switch (action.type) {
      case "approvePlanException":
        this.requireOwner();
        await this.network.changePlanException(
          "approve-plan-exception",
          action,
        );
        break;
      case "revokePlanException":
        this.requireOwner();
        await this.network.changePlanException("revoke-plan-exception", action);
        break;
      case "refreshConnection":
        await this.network.refreshConnection(
          requiredText(action.address, "Current invitation", 12000),
        );
        break;
      case "configureHosting":
        await this.network.hosting.configure(action.allow, action.address);
        break;
      case "evaluateHosting":
        await this.network.evaluateHosting();
        break;
      case "profile":
        this.store.saveProfile(
          action.name,
          action.email,
          action.avatar,
          action.speak,
        );
        break;
      case "createTeam": {
        if (this.network.state.role !== "local") this.network.disconnect();
        const folder = action.workspace
          ? await realpath(
              resolve(requiredText(action.workspace, "Workspace", 4000)),
            )
          : "";
        this.store.createTeam(action.name, action.plan, folder);
        await this.monitor();
        break;
      }
      case "deleteTeam": {
        requiredText(action.teamId, "Team ID", 100);
        this.store.team(action.teamId);
        const deletingActive = beforeTeam?.id === action.teamId;
        if (deletingActive) this.network.disconnect();
        this.store.deleteTeam(action.teamId);
        const active = this.activeTeam();
        if (deletingActive && active) {
          await this.network.resume(active.id);
        }
        if (deletingActive) await this.monitor();
        break;
      }
      case "selectTeam":
        this.store.team(action.teamId);
        this.network.disconnect();
        this.store.set("activeTeamId", action.teamId);
        await this.network.resume(action.teamId);
        await this.monitor();
        break;
      case "updatePlan":
        if (this.integrating)
          throw new Error(
            "Finish the approved main integration before changing the plan",
          );
        this.store.updatePlan(
          action.teamId,
          action.expectedVersion,
          action.plan,
        );
        break;
      case "availability": {
        if (!["available", "focused", "away"].includes(action.value))
          throw new Error("Invalid availability");
        const p = this.store.profile();
        if (!p) throw new Error("Create a profile first");
        this.store.set("profile", { ...p, availability: action.value });
        for (const t of this.store.teams()) {
          const m = this.store.members(t.id).find((m) => m.id === p.id);
          if (m)
            this.store.putMember(t.id, { ...m, availability: action.value });
        }
        try {
          await this.network.availability(action.value);
        } catch {
          /* local status is preserved while offline */
        }
        break;
      }
      case "pause":
        if (typeof action.paused !== "boolean")
          throw new Error("Invalid pause state");
        this.store.set("paused", action.paused);
        if (!action.paused) {
          this.observer?.requestReconcile();
          this.schedule();
        }
        break;
      case "send": {
        const team = this.activeTeam();
        const profile = this.store.profile();
        if (!team || !profile) throw new Error("Select a team first");
        requiredText(action.content, "Message", 8000);
        if (
          action.recipientId !== null &&
          !this.store.members(team.id).some((m) => m.id === action.recipientId)
        )
          throw new Error("Choose a current teammate");
        if (!["text", "voice"].includes(action.sentVia))
          throw new Error("Invalid message source");
        const message = {
          id: randomUUID(),
          teamId: team.id,
          senderId: profile.id,
          recipientId: action.recipientId,
          content: action.content.trim(),
          sentVia: action.sentVia,
          createdAt: new Date().toISOString(),
          state:
            this.network.state.role === "client" || this.network.hosting.frozen
              ? ("queued" as const)
              : ("local" as const),
        };
        this.store.putMessage(
          message,
          this.network.state.role === "client" || this.network.hosting.frozen,
        );
        await this.network.publish("chat", message);
        break;
      }
      case "deleteMessage": {
        const team = this.activeTeam();
        const profile = this.store.profile();
        if (!team || !profile) throw new Error("Select a team first");
        requiredText(action.messageId, "Message ID", 100);
        this.store.deleteMessage(action.messageId, profile.id, team.id);
        break;
      }
      case "resolve":
        if (!["kept", "dismissed"].includes(action.resolution))
          throw new Error("Invalid decision");
        this.store.resolve(action.activityId, action.resolution);
        if (action.resolution === "kept")
          await this.network.publishDecision(
            this.store.activity(action.activityId),
          );
        break;
      case "configureModule": {
        const team = this.requireOwner();
        const graph = team.graph ?? emptyGraph();
        requiredText(action.name, "Area name", 100);
        requiredText(action.pathGlob, "File pattern", 300);
        if (
          action.pathGlob.includes("..") ||
          /^[\\/]|:/.test(action.pathGlob) ||
          !Array.isArray(action.planItemIds) ||
          action.planItemIds.some((id) => !team.items.some((i) => i.id === id))
        )
          throw new Error(
            "Use a workspace-relative file pattern and current plan pieces",
          );
        const ownerIds = [
          ...new Set(
            action.ownerIds ?? (action.ownerId ? [action.ownerId] : []),
          ),
        ];
        const reviewerIds = [...new Set(action.reviewerIds ?? [])];
        if (
          !ownerIds.length ||
          [...ownerIds, ...reviewerIds].some(
            (id) => !this.store.members(team.id).some((m) => m.id === id),
          )
        )
          throw new Error("Choose current teammates for this work area");
        const id = action.moduleId ?? randomUUID();
        const module = {
          id,
          name: action.name.trim(),
          ownerIds,
          reviewerIds,
          pathGlob: action.pathGlob.replaceAll("\\", "/"),
          planItemIds: action.planItemIds,
        };
        const modules = [
          ...graph.modules.filter((m) => m.id !== id),
          module,
        ].sort((a, b) => b.pathGlob.length - a.pathGlob.length);
        const dependsOn =
          action.dependsOn ??
          graph.dependencies
            .filter((edge) => edge.from === id && edge.source !== "observed")
            .map((edge) => edge.to);
        if (
          dependsOn.some(
            (target) => target === id || !modules.some((m) => m.id === target),
          )
        )
          throw new Error("Choose existing upstream work areas");
        const dependencies = [
          ...graph.dependencies.filter(
            (edge) => edge.from !== id || edge.source === "observed",
          ),
          ...dependsOn.map((to) => ({
            from: id,
            to,
            source: "manual" as const,
          })),
        ];
        this.store.putTeam({
          ...team,
          graph: {
            ...graph,
            version: graph.version + 1,
            modules,
            dependencies,
          },
        });
        break;
      }
      case "captureContracts": {
        const team = this.requireOwner();
        const graph = team.graph ?? emptyGraph();
        const module = graph.modules.find((m) => m.id === action.moduleId);
        if (!module || !this.observer)
          throw new Error(
            "Choose a work area and connect its local folder first",
          );
        const files = await this.observer.snapshot();
        const current = this.activeTeam();
        if (
          this.closed ||
          this.integrating ||
          current?.id !== team.id ||
          current.version !== team.version ||
          (current.graph?.version ?? 0) !== graph.version
        )
          throw new Error(
            "The team or its agreements changed while reading contracts. Try again.",
          );
        const contracts = [...files]
          .filter(([path]) => matchesPath(path, module.pathGlob))
          .flatMap(([path, text]) => extractContracts(path, text, module.id));
        const next = {
          ...graph,
          version: graph.version + 1,
          contracts: [
            ...graph.contracts.filter((c) => c.moduleId !== module.id),
            ...contracts,
          ],
        };
        next.dependencies = [
          ...graph.dependencies.filter((edge) => edge.source !== "observed"),
          ...deriveDependencies(next, files),
        ];
        this.store.putTeam({ ...team, graph: next });
        break;
      }
      case "amendFromActivity": {
        if (this.integrating)
          throw new Error(
            "Finish the approved main integration before changing the plan",
          );
        const team = this.requireOwner();
        const activity = this.store.activity(action.activityId);
        if (activity.teamId !== team.id)
          throw new Error("This change belongs to a different team");
        requiredText(action.text, "Accepted plan change", 4000);
        this.store.updatePlan(
          team.id,
          action.expectedVersion,
          `${team.plan}\n\n## Accepted changes\n- ${action.text.trim()}`,
        );
        break;
      }
      case "revokeMember":
        this.requireOwner();
        await this.network.revoke(action.memberId);
        break;
      case "rotateCode":
        this.requireOwner();
        await this.network.rotateCode();
        break;
      case "acknowledgeNotice":
        this.store.acknowledgeNotice(action.id);
        break;
      case "completeWork": {
        const team = this.activeTeam();
        if (!team) throw new Error("Select a team first");
        await this.network.collaborate("work", {
          id: randomUUID(),
          teamId: team.id,
          itemId: action.itemId,
          note: action.note,
        });
        break;
      }
      case "proposeMain": {
        const team = this.activeTeam();
        if (!team?.workspace)
          throw new Error("Choose the repository folder first");
        const policyKey = exceptionPolicyKey(
          team,
          this.store.setting(`membershipEpoch:${team.id}`, 0),
        );
        const facts = await gitFacts(
          team.workspace,
          action.sourceRef,
          this.gitBinary,
        );
        const current = this.activeTeam();
        if (
          this.closed ||
          current?.id !== team.id ||
          current.version !== team.version ||
          (current.graph?.version ?? 0) !== (team.graph?.version ?? 0) ||
          policyKey !==
            exceptionPolicyKey(
              current!,
              this.store.setting(`membershipEpoch:${team.id}`, 0),
            )
        )
          throw new Error(
            "The team or its agreements changed while preparing the proposal. Try again.",
          );
        await this.network.collaborate("proposal", {
          id: randomUUID(),
          teamId: team.id,
          title: action.title,
          expectedPlanVersion: team.version,
          expectedGraphVersion: team.graph?.version ?? 0,
          expectedExceptionPolicyKey: policyKey,
          ...facts,
        });
        break;
      }
      case "voteMain": {
        const team = this.activeTeam();
        if (!team) throw new Error("Select a team first");
        await this.network.collaborate("ballot", {
          id: randomUUID(),
          teamId: team.id,
          proposalId: action.proposalId,
          choice: action.choice,
          expectedExceptionPolicyKey: exceptionPolicyKey(
            team,
            this.store.setting(`membershipEpoch:${team.id}`, 0),
          ),
        });
        break;
      }
      case "observe":
        await this.observe();
        break;
      case "host": {
        const t = this.activeTeam();
        if (!t) throw new Error("Select a team first");
        if (action.relayUrl !== undefined)
          requiredText(action.relayUrl, "Relay URL", 2000);
        if (action.publicAddress !== undefined)
          requiredText(
            action.publicAddress,
            "Reachable teammate address",
            2000,
          );
        await this.network.host(t, action.relayUrl, action.publicAddress);
        if (action.relayUrl) this.store.set("internetRelay", action.relayUrl);
        break;
      }
      case "join":
        await this.network.join(
          requiredText(action.address, "Host address", 12000),
          requiredText(action.code, "Join code", 100),
        );
        break;
      case "decideJoin":
        if (typeof action.accept !== "boolean")
          throw new Error("Invalid decision");
        this.requireOwner();
        await this.network.decide(action.requestId, action.accept);
        break;
      default:
        throw new Error("Unsupported action");
    }
    const afterTeam = this.activeTeam();
    if (
      beforeTeam &&
      afterTeam?.id === beforeTeam.id &&
      afterTeam.ownerId === this.store.profile()?.id &&
      [
        "updatePlan",
        "configureModule",
        "captureContracts",
        "amendFromActivity",
      ].includes(action.type)
    )
      await this.network.publishOwnerTeam(beforeTeam, afterTeam);
    this.wakeAnalysis();
    this.changed();
    return this.state();
  },

  requireOwner(this: CobbleService): Team {
    const team = this.activeTeam();
    if (!team || team.ownerId !== this.store.profile()?.id)
      throw new Error("Only the team owner can change the shared plan");
    return team;
  },

  async previewRevert(this: CobbleService, activityId: string): Promise<RevertPreview> {
    const activity = this.store.activity(activityId);
    const team = this.activeTeam();
    if (
      !team ||
      activity.teamId !== team.id ||
      activity.authorId !== this.store.profile()?.id ||
      !team.workspace
    )
      throw new Error("Only your own local changes can be reverted");
    if (!this.store.batch(activityId).length)
      throw new Error(
        "No local revert snapshot remains for this change; it may have been removed by history maintenance",
      );
    return previewRevert(
      activityId,
      team.workspace,
      this.store.batch(activityId),
    );
  },

  async applyRevert(this: CobbleService, activityId: string, token: string): Promise<void> {
    const activity = this.store.activity(activityId);
    const team = this.activeTeam();
    await this.previewRevert(activityId);
    await applyRevert(
      activityId,
      team!.workspace,
      this.store.batch(activityId),
      token,
    );
    this.store.resolve(activityId, "reverted");
    if (this.observer) {
      const after = await this.observer.snapshot();
      for (const change of this.store.batch(activityId)) {
        if (after.has(change.path))
          this.observer.baseline.set(change.path, after.get(change.path)!);
        else this.observer.baseline.delete(change.path);
      }
      this.store.set(`baseline:${team!.id}:${this.observer.root}`, [
        ...this.observer.baseline,
      ]);
      this.observer.requestReconcile();
    }
    this.changed();
  },

  async integrateMain(this: CobbleService, proposalId: string): Promise<void> {
    if (this.closed || this.network.hosting.frozen)
      throw new Error("Wait for the team host to be ready");
    if (this.integrationTask)
      throw new Error("An integration is already in progress");
    const task = this.performIntegration(proposalId);
    this.integrationTask = task;
    try {
      await task;
    } finally {
      if (this.integrationTask === task) this.integrationTask = undefined;
    }
  },

  async performIntegration(this: CobbleService, proposalId: string): Promise<void> {
    if (this.integrating)
      throw new Error("An integration is already in progress");
    const team = this.requireOwner();
    const proposal = this.collaboration.proposal(proposalId);
    if (proposal.teamId !== team.id)
      throw new Error("This proposal belongs to another team");
    this.integrating = true;
    this.network.mainIntegrationActive = true;
    let authorizedAt: number | undefined;
    try {
      await this.network.acquireMain(proposalId);
      const sha = await integrateApproved(
        team.workspace,
        proposal,
        this.store.profile()!,
        this.gitBinary,
        () => {
          const at = Date.now();
          if (this.collaboration.proposal(proposalId, at).status !== "approved")
            throw new Error("Approval changed while preparing the integration");
          authorizedAt = at;
        },
      );
      this.collaboration.integrated(proposalId, sha, authorizedAt);
      await this.network.publishIntegrated(proposalId, sha);
      this.changed();
    } catch (error) {
      if ((error as { code?: string }).code === "MAIN_MOVED") {
        this.collaboration.stale(
          proposalId,
          error instanceof Error ? error.message : "Main changed",
        );
        await this.network.publishStale(
          proposalId,
          error instanceof Error ? error.message : "Main changed",
        );
        this.changed();
      }
      throw error;
    } finally {
      try {
        await this.network.releaseMain();
      } finally {
        this.integrating = false;
        this.network.mainIntegrationActive = false;
        this.reconciledRoot = undefined;
        this.schedule();
        this.wakeAnalysis();
      }
    }
  },

  async bindWorkspace(this: CobbleService, path: string): Promise<void> {
    if (this.closed || this.integrating || this.network.hosting.frozen)
      throw new Error(
        "Finish the approved main integration before changing the project folder",
      );
    const team = this.activeTeam();
    if (!team) throw new Error("Select a team first");
    const root = await realpath(path);
    if (!(await stat(root)).isDirectory()) throw new Error("Choose a folder");
    this.store.putTeam({ ...team, workspace: root });
    this.monitoredTeam = undefined;
    await this.monitor();
    this.changed();
  },

  report(this: CobbleService): string {
    const team = this.activeTeam();
    if (!team) throw new Error("Select a team first");
    const events = this.store.allActivities(team.id);
    return [
      `# ${team.name} — Cobble session`,
      "",
      `Plan version: ${team.version}`,
      `Saved change batches: ${events.length}`,
      `Confirmed extras: ${events.filter((a) => a.classification === "extra").length}`,
      `Uncertain: ${events.filter((a) => a.classification === "uncertain").length}`,
      "",
      ...events.flatMap((a) => [
        `## ${a.authorName} · ${a.createdAt}`,
        `${a.classification}${a.resolution ? ` · ${a.resolution}` : ""}: ${a.explanation}`,
        `Files: ${a.paths.join(", ")}`,
        "",
      ]),
      "## Coverage",
      ...this.state().coverage.map((c) => `- ${c}`),
    ].join("\n");
  },

  searchPlan(this: CobbleService, query: string): PlanRetrieval {
    if (typeof query !== "string" || query.length > 4000)
      throw new Error("Plan query must be text of at most 4000 characters");
    const team = this.activeTeam();
    if (!team) throw new Error("Select a team first");
    return this.store.planMemory.retrieve(team, { query });
  },

  /** Trusted backend diagnostic only; no renderer action, model execution or alert authority. */
  async preflightReview(this: CobbleService, batchId: string): Promise<ReviewOutcome> {
    if (this.closed || !this.reviewWorker)
      throw new Error("Review worker is not configured");
    if (!this.activeTeam() || !this.observer)
      throw new Error("Select an available local workspace first");
    if (
      this.store.setting("paused", false) ||
      this.network.hosting.frozen ||
      this.integrating
    )
      throw new Error("Resume the workspace before review preflight");
    await this.observe();
    if (this.closed || !this.activeTeam() || !this.observer)
      throw new Error("Workspace closed during review preflight");
    const team = this.activeTeam()!,
      observer = this.observer!;
    const batch = this.analysis.batch(
      requiredText(batchId, "Evidence batch", 100),
    );
    if (batch.teamId !== team.id)
      throw new Error("This evidence belongs to another team");
    const rows = this.store.rows<AnalysisJob>(
      "SELECT data FROM analysis_jobs WHERE batch_id=? AND team_id=? AND status='completed' ORDER BY rowid DESC LIMIT 1",
      batch.id,
      team.id,
    );
    const job = rows[0];
    if (
      !job?.result ||
      batch.planVersion !== team.version ||
      (batch.membershipEpoch ?? 0) !==
        this.store.setting(`membershipEpoch:${team.id}`, 0)
    )
      throw new Error("Review requires current analyzed evidence");
    const baseline = observer.baseline;
    if (
      batch.root !== observer.root ||
      batch.changes.some(
        (change) =>
          hash(baseline.get(change.path) ?? null) !== change.afterHash,
      ) ||
      batch.dependencyContext?.files.some(
        (file) => baseline.get(file.path) !== file.source,
      )
    )
      throw new Error("Saved source changed since this evidence checkpoint");
    const retrieval = this.store.planMemory.retrieve(team, {
      query: batch.changes.map((change) => change.path).join(" "),
      paths: batch.changes.map((change) => change.path),
      authorId: batch.actor.id,
    });
    const packet = buildReviewPacket(team, batch, job, retrieval);
    const available = () =>
      !this.closed &&
      !this.store.setting("paused", false) &&
      !this.network.hosting.frozen &&
      !this.integrating &&
      !this.store.setting(`restored-offline:${team.id}`, false);
    let invalidation: string | undefined;
    const invalid = (why: string) => {
      invalidation ??= why;
      return false;
    };
    const current = () => {
      if (!available()) return invalid("workspace_unavailable");
      if (this.observer !== observer) return invalid("workspace_replaced");
      if (observer.baseline !== baseline)
        return invalid("source_checkpoint_replaced");
      if (observer.status.pendingPaths > 0)
        return invalid("pending_saved_files");
      if (observer.status.reconciliationPending)
        return invalid("pending_reconciliation");
      const selected = this.activeTeam();
      if (selected?.id !== team.id || selected.workspace !== team.workspace)
        return invalid("workspace_selection_changed");
      if (
        analysisContext(
          selected,
          job.accepted,
          this.store.setting(`membershipEpoch:${team.id}`, 0),
        ) !== job.contextHash
      )
        return invalid("agreement_changed");
      return true;
    };
    const result = await this.reviewWorker.run(packet, {
      isCurrent: current,
      canRun: available,
    });
    if (result.reason === "stale" && !this.closed)
      this.emit(
        "diagnostic",
        `Review preflight invalidated: ${invalidation ?? "unknown_revision_change"}`,
      );
    return result;
  },
};
