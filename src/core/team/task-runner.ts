import { runCheckWithRetry } from "./flaky";
import { RUN_FOR_ME_LIMITS, commandsIn, runForMeNote, sortRunForMe } from "./run-for-me";
import { knowledgeSections, lessonCandidates, projectNotesText } from "./project-knowledge";
import { promptSizeMessage } from "./prompt-size";
import { assess } from "../engine";
import { guardUpgradeTask, isUpgradeRun } from "./upgrade-execution";
import { runCheck } from "./checks";
import { AUTO_CHECK, autoCheckCommand } from "./smart-check";
import { decideReview, type ReviewDecision } from "./review-policy";
import { apply } from "./planner-turn";
import { condenseAgentText } from "./helper-presentations";
import { reportFromReply, parseTaskReport } from "./actions";
import type { AdapterResult } from "./adapters";
import { addUsage, emptyUsage, unknownTurn } from "./usage";
import { workerPrompt } from "./prompts";
import {
  WRITING_ROLES,
  type TeamAgentId,
  type TeamRole,
  type TeamRun,
  type TeamTask,
} from "./types";
import {
  TASK_QUESTION_LIMIT,
  type OrchestratorContext,
} from "./orchestrator-context";

export async function runTask(
  ctx: OrchestratorContext,
  runId: string,
  taskId: string,
) {
  const key = `${runId}:${taskId}`;
  const controller = new AbortController();
  ctx.state.running.set(key, controller);
  const run = ctx.require(runId);
  let task = ctx.store.tasks(runId).find((t) => t.id === taskId)!;
  const team = ctx.options.team(run.teamId);
  const finish = (patch: Partial<TeamTask>) => {
    const current = ctx.store.tasks(runId).find((t) => t.id === taskId)!;
    if (current.state !== "running") return; // stopped meanwhile
    Object.assign(current, patch, {
      finishedAt: new Date(ctx.now()).toISOString(),
    });
    ctx.store.saveTask(current);
    task = current;
    // What the worker found out the hard way is kept for later runs.
    const notes = current.report?.notes;
    if (notes)
      try {
        ctx.store.learn(run.teamId, lessonCandidates(notes), `${run.id.slice(0, 8)} ${current.id}`);
      } catch {
        /* Learning never blocks a task. */
      }
  };
  try {
    if (!team)
      return finish({
        state: "failed",
        error: "The team is no longer available",
      });
    if (guardUpgradeTask(ctx, run, task)) return;
    const resuming = !!task.resumeNote;
    const writing = WRITING_ROLES.has(task.role);
    const wt = ctx.worktrees(run);
    let cwd = wt.runPath(run.id);
    let base: string | undefined;
    if (writing) {
      const prepared = await wt.prepareTask(run.id, task.id);
      if (run.shareDependencies) await wt.linkDependencies(prepared.path);
      cwd = prepared.path;
      task.worktree = prepared.path;
      task.branch = prepared.branch;
      // Keep the first base: a resumed or retried task diffs from where it began.
      base = task.base ?? prepared.base;
      task.base = base;
    }
    const latest = ctx.store.tasks(runId).find((t) => t.id === taskId);
    if (latest?.state !== "running") return; // stopped while preparing
    if (ctx.capReached(ctx.require(runId))) {
      latest.state = "queued";
      latest.startedAt = undefined;
      ctx.store.saveTask(latest);
      ctx.pauseForCap(runId);
      return;
    }
    task.attempt = latest.attempt;
    task.resumeNote = latest.resumeNote;
    if (!resuming) task.attempt++;
    // A report from an earlier invocation must never decide this one.
    if (writing) await wt.clearReport(cwd);
    const note = task.resumeNote;
    task.resumeNote = undefined;
    ctx.store.saveTask(task);
    ctx.log(
      run,
      "task",
      `${task.id} started on ${task.agent}${resuming ? " (resumed)" : ""}`,
      task.id,
    );
    const reviewTarget = task.reviews
      ? ctx.store.tasks(runId).find((t) => t.id === task.reviews)
      : undefined;
    // Re-read the run so workers always get the latest architecture brief.
    const current = ctx.require(runId);
    let result: AdapterResult;
    try {
      const diff =
        task.role === "reviewer" && reviewTarget
          ? await wt.diffText(
              wt.runPath(run.id),
              reviewTarget.base ?? run.baseBranch,
              reviewTarget.branch ?? run.runBranch,
            )
          : undefined;
      const knowledge = knowledgeSections({
        notes: projectNotesText(run.workspace),
        lessons: ctx.store.lessons(run.teamId),
        rules: ctx.store.rulesText(run.teamId),
        ...(task.role === "researcher" ? { data: ctx.store.datasetsSummary(run.teamId) } : {}),
      });
      const prompt =
        workerPrompt(
          team,
          current,
          task,
          note,
          reviewTarget ? { task: reviewTarget, diff } : undefined,
          ctx.store.decisionsFromUser(run.teamId),
          askablePeers(ctx, run.teamId, task),
        ) + (knowledge ? `\n\n${knowledge}` : "");
      ctx.log(
        run,
        "prompt",
        promptSizeMessage(`${task.id} ${task.role}`, prompt),
        task.id,
      );
      result = await ctx.adapters[task.agent].run({
        model: task.member
          ? ctx.store
              .members(run.teamId)
              .find((m) => m.name === task.member && m.agent === task.agent)
              ?.model
          : undefined,
        cwd,
        prompt,
        resumeSessionId: resuming ? task.sessionId : undefined,
        readOnly: !writing,
        network: task.role === "deployer",
        fullAccess:
          writing &&
          (task.member && run.fullAccessMembers
            ? run.fullAccessMembers.includes(task.member)
            : (run.fullAccessRoles ?? []).includes(task.role)),
        timeoutMs: run.budget.taskTimeoutMs,
        signal: controller.signal,
        task: {
          teamId: run.teamId,
          runId: run.id,
          taskId: task.id,
          role: task.role,
        },
      });
    } catch (error) {
      return finish({
        state: "failed",
        error: `Could not start ${task.agent}: ${error instanceof Error ? error.message : error}`,
      });
    }
    await recordUsageTurn(
      ctx,
      ctx.require(runId),
      task.agent,
      result,
      task.role,
      task.member,
    );
    if (controller.signal.aborted) return;
    // Report file (writers) or a ```cobble-report block in the reply (anyone).
    const report =
      (writing ? parseTaskReport((await wt.readReport(cwd)) ?? "") : null) ??
      parseTaskReport(reportFromReply(result.finalText) ?? "");
    const patch: Partial<TeamTask> = {
      ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      ...(result.usage
        ? {
            usage: addUsage({ ...(task.usage ?? emptyUsage()) }, result.usage),
          }
        : {}),
      ...(report
        ? { report }
        : !result.finalText
          ? {}
          : {
              report: {
                status: result.exitCode === 0 ? "done" : "failed",
                summary: result.finalText.slice(-2_000),
                files: [],
              },
            }),
    };
    if (writing && base) {
      const refreshEvidence = async () => {
        const { changes, blocked } = await wt.capture(
          cwd,
          base,
          `${task.id}: ${task.title}`.slice(0, 200),
          task.branch,
        );
        if (isUpgradeRun(run)) {
          const evidence = await wt.upgradeEvidence(cwd, base);
          if (guardUpgradeTask(ctx, run, task, evidence)) throw new Error("Upgrade is waiting for your decision.");
        }
        const assessment = assess(team, changes);
        patch.drift = {
          ...(blocked.length > 0 ? { blocked: blocked.slice(0, 50) } : {}),
          classification: assessment.classification,
          alert: assessment.alert || blocked.length > 0,
          explanation: blocked.length
            ? `Cobble refused to commit secret-looking or scratch files (${blocked.slice(0, 5).join(", ")}); they stay uncommitted in the task worktree. ${assessment.explanation}`
            : assessment.explanation,
          paths: changes.map((c) => c.path).slice(0, 200),
        };
        if (blocked.length)
          ctx.log(
            run,
            "drift",
            `${task.id}: not committed (secret-looking or scratch): ${blocked.slice(0, 5).join(", ")}`,
            task.id,
          );
        if (assessment.alert) {
          ctx.log(
            run,
            "drift",
            `${task.id}: ${assessment.explanation}`,
            task.id,
          );
          ctx.say(run, {
            author: "cobble",
            taskId: task.id,
            member: task.member,
            kind: "drift",
            text: `Plan guard: ${task.id} may be off plan. ${assessment.explanation}`,
          });
        }
        patch.diffStat = await wt.diffStat(cwd, base);
        return changes;
      };
      const changes = await refreshEvidence();
      // The automatic check works out typecheck and related tests per task.
      let checkCommand = run.checkCommand;
      let linkedForCheck: string[] = [];
      if (checkCommand === AUTO_CHECK) {
        checkCommand = changes.length
          ? await autoCheckCommand(cwd, changes.map((c) => c.path)).catch(() => undefined)
          : undefined;
        // The check needs the project's dependencies; they are linked only
        // for the check and removed again right after.
        if (checkCommand && !run.shareDependencies)
          linkedForCheck = await wt.linkDependencies(cwd).catch(() => []);
      }
      try {
      // Checks retry once on a few failing tests, so machine load never fails
      // a task; tests that pass on the retry are recorded as flaky.
      const checkTask = async (command: string, dir: string) => {
        const result = await runCheckWithRetry(command, dir, {
          signal: controller.signal,
          known: ctx.store.flakyKnown(run.teamId),
        });
        if (result.flaky?.length) {
          ctx.store.noteFlaky(run.teamId, result.flaky, `${run.id.slice(0, 8)} ${task.id}`);
          ctx.log(run, "check", `${task.id}: passed on a retry; flaky: ${result.flaky.join("; ")}`, task.id);
        }
        return result;
      };
      if (checkCommand && changes.length && !controller.signal.aborted) {
        ctx.log(
          run,
          "check",
          `${task.id}: running \`${checkCommand}\``,
          task.id,
        );
        let check = await checkTask(checkCommand, cwd);
        if (!check.passed)
          ctx.log(
            run,
            "check",
            `${task.id}: initial check failed\n${check.output}`,
            task.id,
          );
        const debuggerMember = ctx.store
          .members(run.teamId)
          .find(
            (m) =>
              m.role === "debugger" &&
              m.agent === "free" &&
              !m.fullAccess &&
              !m.backup,
          );
        if (!check.passed && debuggerMember && task.role !== "debugger") {
          let repaired = false;
          for (let turn = 1; turn <= 2; turn++) {
            if (controller.signal.aborted || ctx.capReached(ctx.require(runId)))
              break;
            await refreshEvidence();
            if (controller.signal.aborted) break;
            const diff = await wt.diffText(cwd, base, "HEAD");
            if (controller.signal.aborted) break;
            ctx.log(
              run,
              "check",
              `${task.id}: debugger ${debuggerMember.name} repair ${turn}/2`,
              task.id,
            );
            let repair: AdapterResult;
            try {
              repair = await ctx.adapters.free.run({
                cwd,
                prompt: [
                  `Repair the failing check for task ${task.id}: ${task.title.slice(0, 500)}.`,
                  "Make only the minimal fix in this worktree using file tools. Do not change task reports or weaken checks. Cobble will rerun the check.",
                  `Check: ${checkCommand.slice(0, 2000)}`,
                  `Failing output:\n${check.output.slice(0, 2000)}\n${check.output.slice(-4000)}`,
                  `Current task diff:\n${diff}`,
                ].join("\n\n"),
                readOnly: false,
                fullAccess: false,
                network: false,
                timeoutMs: run.budget.taskTimeoutMs,
                signal: controller.signal,
                task: { teamId: run.teamId, runId, taskId, role: "debugger" },
              });
            } catch (error) {
              ctx.log(
                run,
                "check",
                `${task.id}: debugger unavailable: ${String(error).slice(0, 500)}`,
                task.id,
              );
              if (!controller.signal.aborted) await refreshEvidence();
              break;
            }
            await recordUsageTurn(
              ctx,
              ctx.require(runId),
              "free",
              repair,
              "debugger",
              debuggerMember.name,
            );
            if (repair.usage) {
              patch.usage = addUsage(
                patch.usage ??
                  addUsage({ ...(task.usage ?? emptyUsage()) }, unknownTurn()),
                repair.usage,
              );
              const entries = (
                patch.debuggerUsage ??
                task.debuggerUsage ??
                []
              ).map((entry) => ({
                member: entry.member,
                usage: { ...entry.usage },
              }));
              const entry = entries.find(
                (entry) => entry.member === debuggerMember.name,
              );
              if (entry) addUsage(entry.usage, repair.usage);
              else
                entries.push({
                  member: debuggerMember.name,
                  usage: addUsage(emptyUsage(), repair.usage),
                });
              patch.debuggerUsage = entries;
            }
            repaired = true;
            if (controller.signal.aborted) break;
            await refreshEvidence();
            if (controller.signal.aborted) break;
            check = await checkTask(checkCommand, cwd);
            ctx.log(
              run,
              "check",
              `${task.id}: debugger repair ${turn}/2 check ${check.passed ? "passed" : "failed"}\n${check.output.slice(-4000)}`,
              task.id,
            );
            if (
              check.passed ||
              repair.exitCode !== 0 ||
              repair.timedOut ||
              repair.authRequired ||
              repair.rateLimited
            )
              break;
          }
          if (repaired && !controller.signal.aborted) await refreshEvidence();
        }
        patch.check = { command: checkCommand, ...check };
        // A long failing output is condensed by the optional local helper
        // before the planner reads it; the full output stays in the log.
        const helper = ctx.options.helper?.(run.teamId);
        if (helper && !check.passed && check.output.length > 6_000) {
          const condensed = await condenseAgentText(helper, check.output, "");
          if (condensed && condensed !== check.output)
            patch.check.condensed = condensed;
        }
        ctx.log(
          run,
          "check",
          `${task.id}: check ${check.passed ? "passed" : "failed"}`,
          task.id,
        );
        ctx.say(run, {
          author: "cobble",
          taskId: task.id,
          member: task.member,
          kind: "check",
          text: `${task.id}: \`${checkCommand}\` ${check.passed ? "passed" : "failed"}`,
        });
      }
      } finally {
        if (linkedForCheck.length) await wt.unlinkDependencies(cwd).catch(() => undefined);
      }
    }
    if (controller.signal.aborted) {
      const stopped = ctx.store
        .tasks(runId)
        .find((entry) => entry.id === taskId);
      if (stopped && patch.usage) {
        stopped.usage = patch.usage;
        stopped.debuggerUsage = patch.debuggerUsage ?? task.debuggerUsage;
        ctx.store.saveTask(stopped);
      }
      return;
    }
    // Commands the agent's sandbox blocked: Cobble runs the allowed ones
    // itself and resumes the agent with the results (at most 3 times).
    const asked = report?.status === "needs_human"
      ? (report.runForMe?.length ? report.runForMe : commandsIn(`${report.needsHuman?.hint ?? ""}\n${report.summary}\n${report.notes ?? ""}`))
      : [];
    if (!result.authRequired && report?.status === "needs_human" && asked.length && (task.ranForMe ?? 0) < RUN_FOR_ME_LIMITS.perTask) {
      const { run: commands, refused } = sortRunForMe(asked, cwd);
      if (commands.length && !refused.length) {
        const linked = run.shareDependencies ? [] : await wt.linkDependencies(cwd).catch(() => [] as string[]);
        const results: { command: string; passed: boolean; output: string }[] = [];
        try {
          for (const command of commands) {
            if (controller.signal.aborted) break;
            ctx.log(run, "check", `${task.id}: Cobble runs \`${command}\` for ${task.agent} (blocked in its sandbox)`, task.id);
            const outcome = await runCheck(command, cwd, undefined, controller.signal);
            results.push({ command, passed: outcome.passed, output: outcome.output });
          }
        } finally {
          if (linked.length) await wt.unlinkDependencies(cwd).catch(() => undefined);
        }
        if (!controller.signal.aborted) {
          ctx.say(run, {
            author: "cobble",
            taskId: task.id,
            member: task.member,
            kind: "check",
            text: `${task.id}: ran what the sandbox blocked: ${results.map((r) => `\`${r.command}\` ${r.passed ? "passed" : "failed"}`).join(", ")}`,
          });
          return finish({
            ...patch,
            state: "queued",
            ranForMe: (task.ranForMe ?? 0) + 1,
            resumeNote: runForMeNote(results),
          });
        }
      }
    }
    const needs =
      result.authRequired ??
      (report?.status === "needs_human"
        ? (report.needsHuman ?? { service: task.agent, hint: report.summary })
        : undefined);
    if (needs) {
      const message = `${task.agent} needs you (${needs.service}): ${needs.hint}`;
      finish({
        ...patch,
        state: "needs_human",
        gate: { kind: "login", message },
      });
      ctx.store.event(runId, "gate", message, taskId);
      ctx.emit("attention", {
        runId,
        taskId,
        kind: "needs_you",
        message,
        worktree: cwd,
        gate: { kind: "login", taskId },
      });
      return;
    }
    if (report?.status === "needs_decision" && report.question) {
      const questions = (task.questions ?? 0) + 1;
      const peer = report.to ? findPeer(ctx, run.teamId, task, report.to) : undefined;
      if (questions > TASK_QUESTION_LIMIT)
        return finish({
          ...patch,
          questions,
          state: "failed",
          error: `Asked more than ${TASK_QUESTION_LIMIT} questions; the task needs clearer instructions.`,
        });
      finish({
        ...patch,
        questions,
        state: "needs_decision",
        question: {
          text: report.question,
          options: report.options ?? [],
          // Asked of a teammate: the planner is not woken for it.
          delivered: !!peer,
          ...(peer ? { to: peer.name } : {}),
        },
      });
      ctx.log(
        run,
        "question",
        `${task.id} asks ${peer ? peer.name : "the planner"}: ${report.question.slice(0, 200)}`,
        task.id,
      );
      ctx.say(run, {
        author: "agent",
        agent: task.agent,
        role: task.role,
        taskId: task.id,
        member: task.member,
        kind: "question",
        text: [
          `@${peer ? peer.name : "planner"} ${report.question}`,
          ...(report.options?.length
            ? [`Options: ${report.options.join(" / ")}`]
            : []),
        ].join("\n"),
      });
      if (peer) await askPeer(ctx, runId, task.id, peer);
      return;
    }
    if (result.rateLimited) {
      // A backup agent for this role takes over once (no ping-pong).
      const backup = task.switchedFrom
        ? null
        : await usableBackup(
            ctx,
            run.teamId,
            task.role,
            task.agent,
            task.member,
          );
      if (backup) {
        ctx.log(
          run,
          "task",
          `${task.id}: ${task.agent} hit a usage limit; backup ${backup} takes over`,
          task.id,
        );
        return finish({
          ...patch,
          state: "queued",
          agent: backup,
          switchedFrom: task.agent,
          sessionId: undefined,
          resumeNote: `The ${task.agent} agent that started this task hit its usage limit and you are taking over. Earlier work in this worktree is already committed; check it, then complete the task.`,
        });
      }
      return finish({
        ...patch,
        state: "failed",
        error: `${task.agent} hit a usage limit. Reassign the role, set a backup agent, or try later.`,
      });
    }
    const failed =
      result.timedOut ||
      report?.status === "failed" ||
      (result.exitCode !== 0 && report?.status !== "done");
    if (failed) {
      const error = result.timedOut
        ? "Timed out"
        : report?.summary || `Exited with code ${result.exitCode}`;
      if (
        task.attempt < run.budget.maxAttempts &&
        !result.timedOut &&
        report?.status !== "failed"
      ) {
        finish({ ...patch, state: "queued", error });
        ctx.log(
          run,
          "task",
          `${task.id} failed, retrying (attempt ${task.attempt}/${run.budget.maxAttempts})`,
          task.id,
        );
        return;
      }
      ctx.say(run, {
        author: "agent",
        agent: task.agent,
        role: task.role,
        taskId: task.id,
        member: task.member,
        kind: "report",
        text: `${task.id} failed: ${error}`,
      });
      return finish({ ...patch, state: "failed", error });
    }
    // The team's review policy: small, safe, checked changes skip the LLM
    // review; others get a reviewer task Cobble queues itself.
    let review: ReviewDecision | undefined;
    if (writing && base && patch.drift?.paths.length) {
      const changedLines = await wt.changedLines(cwd, base);
      review = ctx.store.tasks(runId).some((t) => t.reviews === task.id)
        ? undefined
        : decideReview({
            policy: ctx.store.reviewPolicy(run.teamId),
            checkPassed: patch.check?.passed,
            changedLines,
            paths: patch.drift.paths,
            driftAlert: patch.drift.alert,
            blocked: patch.drift.blocked?.length,
          });
      if (review && !review.review) patch.reviewSkipped = review.reason;
    }
    finish({ ...patch, state: "done", error: undefined });
    if (review && task.state === "done") {
      if (review.review) queueReview(ctx, runId, task, review.reason);
      else {
        const text = `${task.id} accepted without an LLM review (${review.reason})`;
        ctx.log(run, "review", text, task.id);
        ctx.say(run, {
          author: "cobble",
          kind: "check",
          taskId: task.id,
          member: task.member,
          text,
        });
      }
    }
    ctx.log(run, "task", `${task.id} done`, task.id);
    ctx.say(run, {
      author: "agent",
      agent: task.agent,
      role: task.role,
      taskId: task.id,
      member: task.member,
      kind: "report",
      text: `Done with ${task.id}: ${patch.report?.summary || task.title}`,
    });
  } catch (error) {
    // The upgrade guard has already persisted its human gate or refusal.
    if (task.upgradeGuard?.pending || task.upgradeGuard?.refusal) return;
    finish({
      state: "failed",
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    ctx.state.running.delete(key);
    ctx.schedule(runId);
  }
}

/**
 * Queues a reviewer task for a finished task, as a planner hand-off would
 * (same budget and member checks). With no reviewer on the team the planner
 * is told instead, so the run never waits on a review that cannot happen.
 */
export function queueReview(
  ctx: OrchestratorContext,
  runId: string,
  task: TeamTask,
  reason: string,
) {
  const run = ctx.require(runId);
  const tasks = ctx.store.tasks(runId);
  const stem = task.id.slice(0, 25);
  let id = `${stem}-review`;
  for (let n = 2; tasks.some((t) => t.id === id); n++) {
    const ending = `-review-${n}`;
    id = `${stem.slice(0, 32 - ending.length)}${ending}`;
  }
  const tell = (text: string) => {
    const current = ctx.require(runId);
    current.pendingNotes.push(text);
    current.wakeRequested = true;
    ctx.store.saveRun(current);
  };
  if (!ctx.store.members(run.teamId).some((m) => m.role === "reviewer")) {
    tell(
      `${task.id} should be reviewed (${reason}) but the team has no reviewer. Look at its diff yourself before accepting it.`,
    );
    return;
  }
  void apply(ctx, run, {
    type: "delegate",
    id,
    role: "reviewer",
    reviews: task.id,
    dependsOn: [],
    title: `Review ${task.id}`,
    instructions: `Review the changes of ${task.id} for correctness and fit to the brief. Cobble asks for this review because: ${reason}. Give the verdict approve or changes.`,
    acceptance: ["verdict given"],
  })
    .then(() => {
      const queued = ctx.store.tasks(runId).find((t) => t.id === id);
      if (!queued) return;
      const current = ctx.store.tasks(runId).find((t) => t.id === task.id);
      if (current) {
        current.autoReview = id;
        ctx.store.saveTask(current);
      }
      ctx.log(run, "review", `${task.id}: review queued as ${id} (${reason})`, task.id);
    })
    .catch((error: unknown) =>
      tell(
        `${task.id} should be reviewed (${reason}) but no reviewer task could be created: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
}

type Peer = { name: string; role: TeamRole; agent: TeamAgentId };

/** Teammates a worker may ask directly: this computer's agents, not itself, not the planner. */
export function askablePeers(
  ctx: OrchestratorContext,
  teamId: string,
  task: TeamTask,
): Peer[] {
  return ctx.store
    .members(teamId)
    .filter(
      (m) =>
        m.role !== "planner" &&
        m.agent !== "teammate" &&
        m.name !== (task.member ?? `${task.role}1`),
    )
    .map((m) => ({ name: m.name, role: m.role, agent: m.agent }));
}

function findPeer(
  ctx: OrchestratorContext,
  teamId: string,
  task: TeamTask,
  to: string,
): Peer | undefined {
  const peers = askablePeers(ctx, teamId, task);
  const want = to.toLowerCase();
  return (
    peers.find((p) => p.name.toLowerCase() === want) ??
    peers.find((p) => p.role === want)
  );
}

/**
 * Asks a teammate's agent a worker's question in one short read-only turn and
 * resumes the worker with the answer. If the teammate cannot answer, the
 * question goes to the planner as usual.
 */
export async function askPeer(
  ctx: OrchestratorContext,
  runId: string,
  taskId: string,
  peer: Peer,
) {
  const run = ctx.require(runId);
  const asking = ctx.store.tasks(runId).find((t) => t.id === taskId);
  if (!asking?.question) return;
  const question = asking.question;
  const toPlanner = (why: string) => {
    const task = ctx.store.tasks(runId).find((t) => t.id === taskId);
    if (task?.state !== "needs_decision" || !task.question) return;
    task.question = { ...task.question, delivered: false, to: undefined };
    ctx.store.saveTask(task);
    ctx.log(run, "question", `${peer.name} could not answer (${why}); the planner will`, taskId);
    ctx.schedule(runId);
  };
  if (ctx.limits.status(peer.agent).stopped) return toPlanner("usage limit");
  let answer = "";
  try {
    const result = await ctx.adapters[peer.agent].run({
      cwd: ctx.worktrees(run).runPath(run.id),
      readOnly: true,
      network: false,
      timeoutMs: 300_000,
      prompt: [
        `You are ${peer.name}, the ${peer.role} in a team of coding agents coordinated by Cobble.`,
        `Your teammate ${asking.member ?? asking.role} (${asking.role}), working on task ${asking.id} "${asking.title}", asks you directly:`,
        question.text,
        ...(question.options.length ? [`Options: ${question.options.join(" | ")}`] : []),
        run.brief ? `\nArchitecture brief:\n${run.brief.slice(0, 6_000)}` : "",
        "\nAnswer in a few sentences from your expertise and the project files (read only; do not edit anything). Give a clear recommendation. If you cannot answer, reply with exactly PASS.",
      ]
        .filter(Boolean)
        .join("\n"),
    });
    await recordUsageTurn(ctx, run, peer.agent, result, peer.role, peer.name);
    if (result.exitCode !== 0 || result.rateLimited || result.authRequired)
      return toPlanner(result.rateLimited ? "usage limit" : "error");
    answer = result.finalText.trim().slice(0, 2_000);
  } catch (error) {
    return toPlanner(error instanceof Error ? error.message.slice(0, 80) : "error");
  }
  if (!answer || /^PASS\b/.test(answer)) return toPlanner("passed");
  const task = ctx.store.tasks(runId).find((t) => t.id === taskId);
  if (task?.state !== "needs_decision") return; // answered or stopped meanwhile
  task.state = "queued";
  task.question = undefined;
  task.resumeNote = `${peer.name} (${peer.role}) answered your question ("${question.text.slice(0, 300)}"): ${answer} Continue the task with this answer.`;
  ctx.store.saveTask(task);
  ctx.store.addDecision(runId, {
    question: `${taskId}: ${question.text.slice(0, 900)}`,
    choice: answer.slice(0, 1_000),
    why: `Answered directly by ${peer.name} (${peer.role})`,
  });
  ctx.log(run, "answer", `${peer.name} answered ${taskId}: ${answer.slice(0, 200)}`, taskId);
  ctx.say(run, {
    author: "agent",
    agent: peer.agent,
    role: peer.role,
    member: peer.name,
    taskId,
    kind: "answer",
    text: `@${task.member ?? task.role} ${answer}`,
  });
  if (task.agent !== "teammate")
    ctx.options.onPeerExchange?.(run.teamId, {
      runId,
      taskId,
      title: task.title,
      from: { name: task.member ?? task.role, agent: task.agent },
      to: { name: peer.name, agent: peer.agent },
      question: question.text,
      answer,
    });
  ctx.schedule(runId);
}

export async function mergeDependencies(
  ctx: OrchestratorContext,
  run: TeamRun,
  task: TeamTask,
  tasks: TeamTask[],
): Promise<string | null> {
  for (const depId of task.dependsOn) {
    const dep = tasks.find((t) => t.id === depId);
    if (!dep || dep.merged || !WRITING_ROLES.has(dep.role)) continue;
    const result = await ctx.worktrees(run).merge(run.id, dep.id);
    if (!result.ok)
      return `could not merge dependency ${dep.id} into the run branch (conflict)`;
    dep.merged = true;
    ctx.store.saveTask(dep);
    ctx.log(
      run,
      "merge",
      `${dep.id} merged automatically for ${task.id}`,
      dep.id,
    );
  }
  return null;
}

export function acceptRefusal(
  ctx: OrchestratorContext,
  task: TeamTask,
): string | null {
  if (task.upgradeGuard?.pending || task.upgradeGuard?.refusal) return "this upgrade needs your decision";
  if (task.state !== "failed") return "it is not a failed task";
  if (!WRITING_ROLES.has(task.role)) return "it made no file changes";
  if (!task.check) return "Cobble ran no check on its changes";
  if (!task.check.passed) return "Cobble's check failed on its changes";
  if (task.drift?.alert) return "its changes raised a plan-drift alert";
  return null;
}

export function acceptTask(
  ctx: OrchestratorContext,
  run: TeamRun,
  task: TeamTask,
  why: string,
) {
  const reported = task.error;
  task.state = "done";
  task.accepted = true;
  task.error = undefined;
  ctx.store.saveTask(task);
  ctx.store.addDecision(run.id, {
    question: `${task.id}: the worker reported failure${reported ? ` (${reported.slice(0, 300)})` : ""}, but Cobble's check passed. Accept it?`,
    choice: "Accept",
    why: why.slice(0, 1_000),
  });
  ctx.log(run, "task", `${task.id} accepted: Cobble's check passed`, task.id);
}

export async function usableBackup(
  ctx: OrchestratorContext,
  teamId: string,
  role: TeamRole,
  current: TeamAgentId,
  member?: string,
): Promise<TeamAgentId | null> {
  if (role === "debugger") return null;
  const backup =
    (member ? ctx.store.member(teamId, member)?.backup : undefined) ??
    ctx.store.backupAgents(teamId)[role];
  if (!backup || backup === current) return null;
  try {
    return (await ctx.adapters[backup].detect()).installed ? backup : null;
  } catch {
    return null;
  }
}

export async function recordUsageTurn(
  ctx: OrchestratorContext,
  run: TeamRun,
  agent: TeamAgentId,
  result: AdapterResult,
  role: TeamRole,
  member?: string,
) {
  const status = ctx.limits.recordTurn(agent, {
    ...result,
    retryAfterMinutes: run.retryAfterMinutes,
  });
  if (!status.stopped || !ctx.limits.claimStopNotice(agent)) return;
  const backup = await usableBackup(ctx, run.teamId, role, agent, member);
  const ending =
    backup && !ctx.limits.status(backup).stopped
      ? `new work goes to backup ${backup}`
      : `new turns wait until ${status.resetsAt ?? "the limit resets"}`;
  // A real limit the agent reported is said plainly; only an estimate gives a percentage.
  const message = result.rateLimited
    ? `${agent} hit its usage limit; ${ending}`
    : `${agent} reached ${status.percent}% of its ${(status.windowMinutes ?? 300) / 60}h limit (${status.source}); ${ending}`;
  ctx.log(run, "limits", message);
  ctx.emit("attention", { runId: run.id, kind: "info", message });
  if (!(backup && !ctx.limits.status(backup).stopped))
    ctx.options.onAgentLimit?.(run.teamId, agent, status.resetsAt);
}
