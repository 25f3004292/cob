import { createHash } from "node:crypto";
import { evaluateUpgrade } from "../research/upgrade-guardrails";
import { redactSecrets } from "./project-memory";
import type { OrchestratorContext } from "./orchestrator-context";
import { WRITING_ROLES, type TeamRun, type TeamTask } from "./types";

/** Source labels are persisted on plan items by addRoadmap, then retained by Autopilot. */
export function isUpgradeRun(run: TeamRun): boolean {
  return /^(?:Backlog item:\s*)?(?:- \[ \] )?(?:Proposed by research|Code scan):/i.test(
    run.goal.trim(),
  );
}

/** Bind a human approval to the complete current task and, when present, Git evidence. */
export function upgradeScope(
  run: TeamRun,
  task: TeamTask,
  evidence?: { paths: readonly string[]; diff: string },
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        goal: run.goal,
        title: task.title,
        instructions: task.instructions,
        acceptance: task.acceptance,
        files: task.files,
        target: task.target,
        ...(evidence
          ? { paths: [...evidence.paths].sort(), diff: evidence.diff }
          : {}),
      }),
    )
    .digest("hex");
}

/** Refusals never become an approval; asking uses the existing human-only task gate. */
export function guardUpgradeTask(
  ctx: OrchestratorContext,
  run: TeamRun,
  task: TeamTask,
  evidence?: { paths: readonly string[]; diff: string },
): string | null {
  if (!isUpgradeRun(run) || !WRITING_ROLES.has(task.role)) return null;
  const text = [
    run.goal,
    task.title,
    task.instructions,
    ...task.acceptance,
    evidence?.diff ?? "",
  ].join("\n");
  const paths =
    evidence?.paths ?? (task.files?.length ? task.files : undefined);
  const decision = evaluateUpgrade({
    text,
    ...(paths ? { paths } : {}),
    rules: ctx.store.rules(run.teamId).map((rule) => rule.text),
    usedToday: 0,
  });
  const scope = upgradeScope(run, task, evidence);
  if (
    decision.kind === "allow" ||
    (decision.kind === "ask" && task.upgradeGuard?.approvals?.includes(scope))
  ) {
    if (task.upgradeGuard)
      task.upgradeGuard = { approvals: task.upgradeGuard.approvals };
    return null;
  }
  const reason = redactSecrets(decision.reason);
  task.upgradeGuard = {
    approvals: task.upgradeGuard?.approvals ?? [],
    ...(decision.kind === "ask" ? { pending: scope } : { refusal: reason }),
  };
  task.state = decision.kind === "ask" ? "needs_human" : "failed";
  task.error = reason;
  task.gate =
    decision.kind === "ask" ? { kind: "approval", message: reason } : undefined;
  ctx.store.saveTask(task);
  ctx.say(run, {
    author: "cobble",
    kind: decision.kind === "ask" ? "gate" : "message",
    taskId: task.id,
    text: reason,
  });
  if (decision.kind === "ask")
    ctx.emit("attention", {
      runId: run.id,
      taskId: task.id,
      kind: "needs_you",
      message: reason,
      gate: { kind: "approval", taskId: task.id },
    });
  ctx.changed(run.id);
  return reason;
}
