/**
 * CobbleService methods: analysis. Attached to CobbleService's
 * prototype in service.ts, so callers use them as before.
 */
import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import chokidar from "chokidar";
import { Observer, OBSERVER_LIMITS } from "./observer";
import { assess, parseManifest } from "./engine";
import { fingerprint } from "./plan";
import { impact } from "./graph";
import { notificationAudience } from "./notification-policy";
import { analyzeSymbols } from "./analysis/symbols";
import { type AgentEnvelope } from "./agent-events";
import { checkDataHealthDaily, formatDataHealthSummary } from "./data-health";
import { ANALYZER_VERSION, analysisContext, hash, type CaptureTrigger, type EvidenceBatch, type AnalysisJob } from "./analysis/ledger";
import type { Activity, AgentPayload } from "../shared/types";
import type { CobbleService } from "./service";

export interface AnalysisMethods {
  start(this: CobbleService): Promise<void>;
  schedule(this: CobbleService): void;
  monitor(this: CobbleService): Promise<void>;
  configureMonitor(this: CobbleService): Promise<void>;
  observe(this: CobbleService, agent?: AgentPayload | null, trigger?: CaptureTrigger, incremental?: boolean): Promise<Activity | null>;
  observeChanges(this: CobbleService, agent: AgentPayload | null, trigger: CaptureTrigger, incremental: boolean): Promise<Activity | null>;
  ingest(this: CobbleService, text: string, trigger?: CaptureTrigger): Promise<{ validManifest: boolean; activity: Activity | null; }>;
  drainAgentEvents(this: CobbleService): Promise<void>;
  wakeAgentEvents(this: CobbleService): void;
  processAgentEvents(this: CobbleService): Promise<void>;
  wakeAnalysis(this: CobbleService): void;
  drainAnalysis(this: CobbleService): Promise<void>;
  runAnalysis(this: CobbleService): Promise<void>;
  commitAnalysis(this: CobbleService, job: AnalysisJob, batch: EvidenceBatch, changes: import("../shared/types").Change[], key: string, now: number): Activity | null;
  close(this: CobbleService): Promise<void>;
  finishClose(this: CobbleService): Promise<void>;
}

export const analysisMethods: AnalysisMethods = {

  async start(this: CobbleService): Promise<void> {
    // Inspect before recovery reads persisted agent state.
    try {
      const report = checkDataHealthDaily(this.store.db);
      if (report && !report.healthy) {
        const text = formatDataHealthSummary(report);
        try {
          const teamId = this.store.setting<unknown>("activeTeamId", null);
          if (
            typeof teamId !== "string" ||
            !this.store.db.prepare("SELECT 1 FROM teams WHERE id=?").get(teamId)
          )
            throw new Error("No active project");
          this.teamStore.projectChat(teamId, {
            author: "cobble",
            kind: "message",
            text,
          });
        } catch {
          this.emit("diagnostic", text);
        }
      }
    } catch {
      // Diagnostic listeners must not independently prevent startup.
      try {
        this.emit("diagnostic", "Unable to report database health.");
      } catch {
        /* startup can continue */
      }
    }
    // Runs left "running" by a previous process are paused, never relaunched.
    this.agentTeam.recover();
    this.agentTeam.armRetries();
    this.agentTeam.drainOrphans();
    await this.bridge.start();
    try {
      await this.network.resume();
    } catch (error) {
      this.emit("diagnostic", `Saved team connection is unavailable: ${error}`);
    }
    await this.monitor();
    await this.observe();
    await this.drainAgentEvents();
  },

  schedule(this: CobbleService): void {
    clearTimeout(this.timer);
    if (this.closed) return;
    this.timer = setTimeout(() => {
      if (this.bridge.agentActive()) {
        this.schedule();
        return;
      }
      void this.observe(null, { kind: "saved_checkpoint" }, true).catch(
        (error) => this.emit("diagnostic", String(error)),
      );
    }, 2500);
  },

  async monitor(this: CobbleService): Promise<void> {
    if (this.monitorTask) return this.monitorTask;
    this.monitorTask = this.configureMonitor();
    try {
      await this.monitorTask;
    } finally {
      this.monitorTask = undefined;
      this.wakeAnalysis();
      this.wakeAgentEvents();
    }
  },

  async configureMonitor(this: CobbleService): Promise<void> {
    const team = this.activeTeam();
    if (this.monitoredTeam === `${team?.id}:${team?.workspace}`) return;
    await this.watcher?.close();
    await this.gitWatcher?.close();
    clearInterval(this.reconciliationTimer);
    this.gitWatcher = undefined;
    this.watcher = undefined;
    this.observer = undefined;
    this.reconciledRoot = undefined;
    this.bridge.reset();
    this.monitoredTeam = `${team?.id}:${team?.workspace}`;
    this.monitoringError = undefined;
    if (!team?.workspace) return;
    let root: string;
    try {
      root = await realpath(team.workspace);
      if (!(await stat(root)).isDirectory()) throw new Error("Not a directory");
    } catch {
      this.monitoringError =
        "The watched folder is unavailable. Choose its current location in Teams.";
      return;
    }
    this.observer = new Observer(root, this.gitBinary);
    await this.observer.start();
    const savedBaseline = this.store.setting<[string, string][] | null>(
      `baseline:${team.id}:${root}`,
      null,
    );
    if (savedBaseline) this.observer.baseline = new Map(savedBaseline);
    else
      this.store.set(`baseline:${team.id}:${root}`, [
        ...this.observer.baseline,
      ]);
    this.watcher = chokidar.watch(root, {
      ignoreInitial: true,
      followSymlinks: false,
      ignored: (path, stats) =>
        /(?:^|[\\/])(?:node_modules|\.git|\.cobble|\.claude|\.cursor|\.gemini|dist|build|coverage|\.aws|\.ssh|\.codex)(?:[\\/]|$)/.test(
          path,
        ),
      awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
    });
    const observer = this.observer;
    this.watcher.on("all", (event, path) => {
      observer.markDirty(path, event);
      this.schedule();
    });
    this.watcher.on("ready", () => {
      observer.trackEvents(true);
      this.schedule();
    });
    this.watcher.on("error", (error) => {
      observer.trackEvents(false);
      this.emit("diagnostic", `File watcher: ${error}`);
      this.schedule();
    });
    const metadataPaths = await observer.gitMetadataPaths();
    if (metadataPaths.length) {
      this.gitWatcher = chokidar.watch(metadataPaths, {
        ignoreInitial: true,
        followSymlinks: false,
      });
      this.gitWatcher.on("all", () => {
        observer.requestReconcile();
        this.schedule();
      });
      this.gitWatcher.on("error", (error) => {
        observer.requestReconcile();
        this.emit("diagnostic", `Git watcher: ${error}`);
      });
    }
    this.reconciliationTimer = setInterval(() => {
      observer.requestReconcile();
      this.schedule();
    }, OBSERVER_LIMITS.reconcileMs);
    this.reconciliationTimer.unref();
    this.schedule();
  },

  observe(this: CobbleService, 
    agent: AgentPayload | null = null,
    trigger: CaptureTrigger = { kind: "saved_checkpoint" },
    incremental: boolean = false,
  ): Promise<Activity | null> {
    if (this.observationTask) {
      if (!incremental) {
        this.observer?.requestReconcile();
        return this.observationTask.then(() => this.observe(agent, trigger));
      }
      return this.observationTask;
    }
    const task = this.observeChanges(agent, trigger, incremental);
    this.observationTask = task;
    void task
      .finally(() => {
        if (this.observationTask === task) this.observationTask = undefined;
      })
      .catch(() => {});
    return task;
  },

  async observeChanges(this: CobbleService, 
    agent: AgentPayload | null,
    trigger: CaptureTrigger,
    incremental: boolean,
  ): Promise<Activity | null> {
    if (
      this.closed ||
      this.network.hosting.frozen ||
      this.integrating ||
      this.observing ||
      !this.observer ||
      this.store.setting("paused", false)
    )
      return null;
    this.observing = true;
    try {
      const team = this.activeTeam();
      const observer = this.observer;
      const profile = this.store.profile();
      if (!team || !profile) return null;
      const previousCheckpoint = observer.checkpoint();
      this.reconciledRoot = undefined;
      const changes = await observer.changes({ incremental });
      if (
        this.network.hosting.frozen ||
        this.integrating ||
        this.store.setting("paused", false)
      ) {
        observer.restore(previousCheckpoint);
        return null;
      }
      if (
        this.closed ||
        this.activeTeam()?.id !== team.id ||
        this.observer !== observer
      )
        return null;
      if (!changes.length) {
        if (
          observer.baseline.size !== previousCheckpoint.baseline.size ||
          [...observer.baseline].some(
            ([path, source]) =>
              previousCheckpoint.baseline.get(path) !== source,
          )
        ) {
          try {
            this.store.set(`baseline:${team.id}:${observer.root}`, [
              ...observer.baseline,
            ]);
          } catch (error) {
            observer.restore(previousCheckpoint);
            throw error;
          }
        }
        this.reconciledRoot = observer.root;
        await this.drainAnalysis();
        return null;
      }
      try {
        this.analysis.capture(
          team,
          profile,
          observer.root,
          changes,
          observer.baseline,
          observer.coverage,
          trigger,
          agent?.rich_explanation,
        );
        this.reconciledRoot = observer.root;
      } catch (error) {
        observer.restore(previousCheckpoint);
        throw error;
      }
      await this.drainAnalysis();
      this.changed();
      const key = fingerprint(
        [...changes].sort((a, b) => a.path.localeCompare(b.path)),
      );
      return this.store.activityByFingerprint(team.id, key);
    } finally {
      this.observing = false;
      this.wakeAgentEvents();
      if (
        !this.closed &&
        !this.store.setting("paused", false) &&
        (this.observer?.status.pendingPaths ||
          this.observer?.status.reconciliationPending)
      )
        this.schedule();
    }
  },

  async ingest(this: CobbleService, text: string, trigger: CaptureTrigger = { kind: "manual" }): Promise<{ validManifest: boolean; activity: Activity | null; }> {
    const payload = parseManifest(text);
    return {
      validManifest: !!payload,
      activity: await this.observe(payload, trigger),
    };
  },

  drainAgentEvents(this: CobbleService): Promise<void> {
    if (this.agentTask) return this.agentTask;
    const task = this.processAgentEvents();
    this.agentTask = task;
    void task
      .finally(() => {
        if (this.agentTask === task) this.agentTask = undefined;
        this.wakeAgentEvents();
      })
      .catch(() => {});
    return task;
  },

  wakeAgentEvents(this: CobbleService): void {
    clearTimeout(this.agentTimer);
    if (this.closed) return;
    const team = this.activeTeam();
    if (
      this.closed ||
      this.agentTask ||
      !team ||
      !this.observer ||
      this.store.setting("paused", false) ||
      this.network.hosting.frozen ||
      this.integrating ||
      this.store.setting(`restored-offline:${team.id}`, false) ||
      !this.agentEvents.summary(team.id).pendingCheckpoints
    )
      return;
    this.agentTimer = setTimeout(() => {
      void this.drainAgentEvents().catch((error) =>
        this.emit("diagnostic", `Agent checkpoint deferred: ${error}`),
      );
    }, 1000);
    this.agentTimer.unref();
  },

  async processAgentEvents(this: CobbleService): Promise<void> {
    const team = this.activeTeam();
    if (
      !team ||
      !this.observer ||
      this.closed ||
      this.network.hosting.frozen ||
      this.integrating ||
      this.store.setting("paused", false) ||
      this.store.setting(`restored-offline:${team.id}`, false)
    )
      return;
    for (const record of this.agentEvents.pending(team.id)) {
      if (
        this.closed ||
        this.activeTeam()?.id !== team.id ||
        this.store.setting("paused", false) ||
        this.network.hosting.frozen ||
        this.integrating
      )
        return;
      const event: AgentEnvelope = record.envelope;
      const delayed =
        event.replayed ||
        Date.now() - Date.parse(event.occurredAt) > 5000 ||
        Date.now() - record.receivedAt > 5000;
      const attribution = delayed
        ? "delayed"
        : this.agentEvents.active(team.id).count > 0
          ? "overlapping"
          : !record.started ||
              event.identity !== "native" ||
              event.event !== "complete"
            ? "partial"
            : "turn_boundary";
      const trigger: CaptureTrigger = {
        kind:
          attribution === "turn_boundary"
            ? "agent_complete"
            : "saved_checkpoint",
        agent: event.agent,
        sessionId: event.sessionId,
        turnId: event.turnId,
        eventId: event.eventId,
        eventKey: record.id,
        attribution,
      };
      // A hook boundary is not proof that its agent authored every changed file.
      // Preserve receipt linkage without attaching the assistant's claim to a mixed saved diff.
      await this.observe(null, trigger);
      if (
        this.closed ||
        this.activeTeam()?.id !== team.id ||
        this.store.setting("paused", false) ||
        this.network.hosting.frozen ||
        this.integrating
      )
        return;
      this.agentEvents.finish(record.id, team.id); // A no-change checkpoint still has a durable receipt.
    }
  },

  wakeAnalysis(this: CobbleService): void {
    clearTimeout(this.analysisTimer);
    if (
      this.closed ||
      this.network.hosting.frozen ||
      this.integrating ||
      this.store.setting("paused", false)
    )
      return;
    const team = this.activeTeam();
    if (!team) return;
    const summary = this.analysis.summary(team.id);
    if (!summary.pending && !summary.running) return;
    if (!this.observer || this.reconciledRoot !== this.observer.root) {
      this.schedule();
      return;
    }
    this.analysisTimer = setTimeout(() => {
      void this.drainAnalysis().catch((error) =>
        this.emit("diagnostic", String(error)),
      );
    }, 1000);
    this.analysisTimer.unref();
  },

  drainAnalysis(this: CobbleService): Promise<void> {
    if (this.analysisTask) return this.analysisTask;
    if (this.closed) return Promise.resolve();
    const task = this.runAnalysis();
    this.analysisTask = task;
    void task
      .finally(() => {
        if (this.analysisTask === task) this.analysisTask = undefined;
        this.changed();
        this.wakeAnalysis();
      })
      .catch(() => {});
    return task;
  },

  async runAnalysis(this: CobbleService): Promise<void> {
    // Yield between a bounded number of cheap rule jobs; no model or repository rescan here.
    for (let i = 0; i < 8; i++) {
      if (
        this.closed ||
        this.network.hosting.frozen ||
        this.integrating ||
        this.store.setting("paused", false)
      )
        return;
      const team = this.activeTeam();
      if (!team || this.store.setting(`restored-offline:${team.id}`, false))
        return;
      if (
        !this.observer ||
        this.reconciledRoot !== this.observer.root ||
        this.monitoredTeam !== `${team.id}:${team.workspace}`
      )
        return;
      const job = this.analysis.claim(team.id);
      if (!job) return;
      try {
        const batch = this.analysis.batch(job.batchId);
        const changes = batch.changes.map(({ path, before, after }) => ({
          path,
          before,
          after,
        }));
        const key = fingerprint(
          [...changes].sort((a, b) => a.path.localeCompare(b.path)),
        );
        const accepted = this.store.setting(
          `accepted:${team.id}:${key}`,
          false,
        );
        const evaluationTime = Date.now();
        const membershipEpoch = this.store.setting<number>(
          `membershipEpoch:${team.id}`,
          0,
        );
        const baseline = this.store.setting<[string, string][] | null>(
          `baseline:${team.id}:${batch.root}`,
          null,
        );
        const current = baseline && new Map(baseline);
        // Old saved evidence is retained; it must not produce a current notification.
        if (
          !current ||
          batch.root !== this.observer?.root ||
          batch.actor.id !== this.store.profile()?.id ||
          batch.changes.some(
            (c) => hash(current.get(c.path) ?? null) !== c.afterHash,
          )
        ) {
          this.analysis.finish(job, "stale");
        } else if (
          job.analyzerVersion !== ANALYZER_VERSION ||
          job.contextHash !==
            analysisContext(team, accepted, membershipEpoch, evaluationTime)
        ) {
          this.store.transaction(() => {
            this.analysis.finish(job, "stale");
            this.analysis.enqueue(batch, team, accepted);
          });
        } else {
          const activity = this.commitAnalysis(
            job,
            batch,
            changes,
            key,
            evaluationTime,
          );
          if (activity) await this.network.publish("activity", activity);
        }
      } catch (error) {
        this.analysis.fail(job, error);
        this.emit(
          "diagnostic",
          `Analysis deferred: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  },

  commitAnalysis(this: CobbleService, 
    job: AnalysisJob,
    batch: EvidenceBatch,
    changes: import("../shared/types").Change[],
    key: string,
    now: number,
  ): Activity | null {
    const symbols = analyzeSymbols(changes, batch.dependencyContext);
    return this.store.transaction(() => {
      const assessment = assess(job.context, changes, null, {
        authorId: batch.actor.id,
        now,
        observedAt: batch.capturedAt,
        observedPlanVersion: batch.planVersion,
        membershipEpoch: job.membershipEpoch ?? 0,
        observedMembershipEpoch: batch.membershipEpoch ?? 0,
      });
      const result = {
        planVersion: job.context.version,
        contextHash: job.contextHash,
        assessment,
        evaluatedAt: new Date(now).toISOString(),
        symbols,
        retrieval: this.store.planMemory.retrieve(job.context, {
          query: [
            ...changes.map((change) => change.path),
            ...symbols.symbols.slice(0, 40).map((symbol) => symbol.name),
          ]
            .join(" ")
            .slice(0, 4000),
          paths: changes.map((change) => change.path),
          now,
          authorId: batch.actor.id,
        }),
      };
      const old = this.store.activityByFingerprint(batch.teamId, key);
      if (old) {
        this.analysis.finish(job, "completed", old.id, result);
        return null;
      }
      const impacts = impact(job.context, changes, batch.actor.id);
      const activity: Activity = {
        ...assessment,
        ...impacts,
        id: batch.id,
        teamId: batch.teamId,
        authorId: batch.actor.id,
        authorName: batch.actor.name,
        source: batch.agentExplanation ? "agent" : "diff",
        paths: changes.map((c) => c.path),
        fingerprint: key,
        planVersion: job.context.version,
        observation: {
          capturedAt: batch.capturedAt,
          planVersion: batch.planVersion,
          membershipEpoch: batch.membershipEpoch ?? 0,
        },
        createdAt: batch.capturedAt,
        resolution: job.accepted ? "kept" : null,
        agentExplanation: batch.agentExplanation,
        agentName: batch.trigger.agent,
        alert:
          assessment.alert &&
          !job.accepted &&
          Date.now() -
            this.store.setting<number>(
              `alert:${batch.teamId}:${batch.actor.id}`,
              0,
            ) >=
            300_000,
      };
      this.store.addActivity(activity);
      this.store.saveBatch(activity.id, batch.teamId, changes);
      const structural = impacts.findings.some((f) => f.type === "contract");
      if (
        (activity.alert || structural) &&
        notificationAudience(
          job.context,
          activity,
          activity.alert ? "scope" : "structure",
        ).includes(batch.actor.id)
      )
        this.store.notify(
          batch.teamId,
          activity.alert
            ? "A plan boundary needs your attention"
            : "A shared interface changed",
          activity.explanation,
          `activity-notice:${activity.id}`,
        );
      if (activity.alert)
        this.store.set(`alert:${batch.teamId}:${batch.actor.id}`, Date.now());
      // Stage network delivery in the same transaction as the result, so a restart cannot lose it.
      if (this.network.state.role !== "local")
        this.store.db
          .prepare("INSERT OR IGNORE INTO outbox VALUES(?,?,?,?)")
          .run(activity.id, batch.teamId, "activity", JSON.stringify(activity));
      this.analysis.finish(job, "completed", activity.id, result);
      return activity;
    });
  },

  close(this: CobbleService): Promise<void> {
    this.stopDataPush();
    this.stopPreview?.();
    clearTimeout(this.firstScreenFallback);
    clearInterval(this.crashTimer);
    this.gitBatchesClosed = Promise.all([...(this.gitBatches?.values() ?? [])].map((b) => b.close())).then(() => undefined);
    this.gitBatches?.clear();
    for (const session of this.signIns?.values() ?? []) session.cancel();
    this.stageRunner?.stop("closed");
    if (this.closeTask) return this.closeTask;
    this.closed = true;
    this.closeTask = this.finishClose();
    return this.closeTask;
  },

  async finishClose(this: CobbleService): Promise<void> {
    await (this.gitBatchesClosed ?? Promise.resolve());
    clearTimeout(this.timer);
    clearTimeout(this.analysisTimer);
    clearTimeout(this.agentTimer);
    clearInterval(this.reconciliationTimer);
    clearInterval(this.phoneReplyTimer);
    this.phoneReplyTimer = undefined;
    for (const restorer of this.automationRestorers) restorer.close();
    for (const [teamId, session] of this.autopilotSessions) {
      if (!session.options.detach) this.clearAutomation(teamId);
      session.shutdown.abort();
    }
    await Promise.allSettled([
      this.agentTeam.close(),
      ...Array.from(this.autopilotSessions.values(), (session) => session.work),
      this.watcher?.close(),
      this.gitWatcher?.close(),
      this.monitorTask,
      this.integrationTask,
      this.observationTask,
      this.analysisTask,
      this.agentTask,
      this.reviewWorker?.close(),
      ...this.backupTasks,
    ]);
    // A monitor operation may have created a new watcher while shutdown awaited it.
    await this.watcher?.close();
    await this.gitWatcher?.close();
    clearInterval(this.reconciliationTimer);
    this.bridge.close();
    this.network.close();
    await this.network.hosting.settled();
    this.store.close();
  },
};
