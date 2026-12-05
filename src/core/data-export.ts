import type { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { redactSecrets } from "./team/project-memory";

const columns = [
  "projectId",
  "name",
  "role",
  "agent",
  "backup",
  "fullAccess",
  "model",
];
const descriptions: Record<string, string> = {
  id: "Source row identifier (string).",
  projectId: "Project identifier, referencing teams.id (string).",
  runId: "Parent team_runs.id (string); null for Your chat.",
  source: "Chat source: your = team_project_chat; team = team_chat (string).",
  sequence: "Stored chat seq, not a renumbered position (number).",
  data: "Parsed historical source JSON payload (object); fields are retained recursively.",
  name: "Agent Team member name (string).",
  role: "Assigned member role (string).",
  agent: "Configured agent identifier (string).",
  backup: "Optional backup agent identifier; empty when absent (string).",
  fullAccess: "Member full_access flag, rendered true or false (boolean).",
  model:
    "Optional model from settings teamMemberModel:<projectId>:<name>; empty when absent (string).",
};

// These descriptions refer to schema paths, never stored values or unsanitized keys.
const payloadFields: Record<string, Record<string, string>> = {};
function describe(
  files: string[],
  prefix: string,
  fields: Record<string, string>,
) {
  for (const file of files) {
    const schema = (payloadFields[file] ??= {});
    for (const [field, description] of Object.entries(fields))
      schema[`${prefix}.${field}`] = description;
  }
}
const jsonFiles = [
  "runs.jsonl",
  "tasks.jsonl",
  "decisions.jsonl",
  "chat.jsonl",
];
describe(jsonFiles, "data", {
  id: "Payload record identifier; corresponds to the source row identifier.",
  runId: "Parent run identifier referencing runs.jsonl id.",
  createdAt: "Record creation timestamp in ISO 8601 format.",
});
describe(["runs.jsonl"], "data", {
  teamId: "Project identifier referencing teams.id and wrapper projectId.",
  goal: "User goal assigned to this run.",
  state: "Run lifecycle state.",
  fullAccessMembers: "Names of members granted full access for this run.",
  daemonHandoff: "Daemon handoff marker for background run ownership.",
  plannerSessionId: "Planner agent session identifier.",
  plannerTurns: "Number of planner turns used.",
  planVersion: "Version number of the run plan.",
  budget: "Execution limits for this run.",
  policy: "Deployment and approval policy for this run.",
  baseBranch: "Git branch from which the run branches.",
  runBranch: "Git branch collecting run changes.",
  fullAccessRoles: "Worker roles granted full access by user opt-in.",
  summary: "Run outcome summary.",
  approvals:
    "Legacy approvals retained for compatibility; no longer used for gating.",
  productionApprovals:
    "Count of unused approvals, each permitting one production task.",
  unmerged: "Identifiers of finished tasks not merged into the run branch.",
  plannerUsage: "Planner token counts and reported costs.",
  plannerAgent: "Current planner agent identifier.",
  plannerSwitchedFrom: "Planner agent replaced after a usage limit.",
  invalidPlannerReplies: "Count of invalid planner replies.",
  pausedReason: "Reason execution paused.",
  retryAfterMinutes: "Automatic resume delay in minutes.",
  autoRetries: "Count of automatic resumes already used.",
  retryAt: "Scheduled automatic resume timestamp in ISO 8601 format.",
  retryKind: "Trigger category for scheduled retry.",
  retryPausedAt: "Retry pause timestamp in ISO 8601 format.",
  retryWaitMs: "Legacy retry waiting duration in milliseconds.",
  idleMs:
    "Accumulated closed idle duration in milliseconds, excluded from wall-clock budget.",
  idleSince: "Start timestamp of current idle span in ISO 8601 format.",
  pendingNotes: "Messages queued for the planner's next wake-up.",
  wakeRequested:
    "Whether planner wake-up is requested without a finished task.",
  userWaiting: "Whether Team Chat has a user message awaiting the planner.",
  workspace: "Repository workspace path used to create worktrees.",
  ownerId: "Identifier of the process holding the run lease.",
  ownerSeen: "Last lease confirmation timestamp in ISO 8601 format.",
  brief: "Architecture brief shared with workers.",
  briefVersion: "Architecture brief version number.",
  checkCommand: "User check command executed against task changes.",
  shareDependencies: "Whether task worktrees share workspace dependencies.",
  baseRef: "Starting Git reference when different from workspace HEAD.",
  updatedAt: "Last run update timestamp in ISO 8601 format.",
});
describe(["runs.jsonl"], "data.budget", {
  maxCostUsd:
    "API list-price spending cap in US dollars; absent means uncapped.",
  maxTasks: "Maximum number of tasks.",
  maxPlannerTurns: "Maximum planner turn count.",
  maxParallel: "Maximum concurrent worker count.",
  maxAttempts: "Maximum attempts per task.",
  wallClockMs: "Run active wall-clock limit in milliseconds.",
  taskTimeoutMs: "Per-task timeout in milliseconds.",
});
describe(["runs.jsonl"], "data.policy", {
  autoPreviewDeploy: "Whether preview deployments run automatically.",
  requireApprovalForProduction:
    "Whether production, push, paid or destructive actions require approval.",
});
describe(["tasks.jsonl"], "data", {
  member: "Assigned team member name.",
  role: "Assigned worker role.",
  agent: "Assigned coding agent identifier.",
  title: "Task title.",
  instructions: "Planner instructions for the worker.",
  acceptance: "Criteria required to complete the task.",
  files: "Relevant repository file paths identified by the planner.",
  dependsOn: "Identifiers of prerequisite tasks in tasks.jsonl.",
  target: "Deployment target category: preview or production.",
  state: "Task lifecycle state.",
  attempt: "Task attempt count.",
  worktree: "Task Git worktree filesystem path.",
  branch: "Task Git branch.",
  base: "Git commit from which the task worktree started.",
  sessionId: "Worker agent session identifier.",
  report: "Structured worker completion or escalation report.",
  drift: "Plan-drift assessment of task changes.",
  merged: "Whether task changes merged into the run branch.",
  error: "Task failure explanation.",
  delivered: "Whether the planner has received the terminal result.",
  resumeNote: "User note supplied when clearing the task gate.",
  accepted:
    "Whether planner accepted a failed worker result after checks passed.",
  switchedFrom: "Original agent before a backup took over.",
  usage: "Task agent token counts and costs.",
  debuggerUsage:
    "Repair worker usage attributed separately within task totals.",
  approved: "Whether user approved production deployment for this task.",
  reviews: "Identifier of the task being reviewed.",
  reviewSkipped: "Reason review was skipped under policy.",
  autoReview: "Identifier of the review task queued for this task.",
  question: "Open question awaiting a planner or teammate decision.",
  questions: "Count of questions asked by this task.",
  diffStat: "Bounded Git diff statistics for task changes.",
  check: "Result of the configured check command in the task worktree.",
  startedAt: "Task start timestamp in ISO 8601 format.",
  finishedAt: "Task finish timestamp in ISO 8601 format.",
});
describe(["tasks.jsonl"], "data.report", {
  status: "Worker completion or escalation status.",
  question: "Decision requested by the worker.",
  options: "Suggested decision choices.",
  to: "Member or role asked to answer the decision.",
  suggestions: "Worker-proposed improvements.",
  verdict: "Reviewer approval or change request.",
  summary: "Worker result summary.",
  files: "File paths changed by the worker.",
  notes: "Additional implementation and validation notes.",
  needsHuman: "Human intervention details.",
  outputs: "Named output artifact links; keys are worker-defined.",
});
describe(["tasks.jsonl"], "data.report.needsHuman", {
  service: "Service needing human intervention.",
  hint: "Suggested action or command for the human.",
});
describe(["tasks.jsonl"], "data.drift", {
  blocked: "Blocked paths or actions.",
  classification: "Drift classification.",
  alert: "Whether drift requires attention.",
  explanation: "Reason for drift classification.",
  paths: "Repository paths assessed for drift.",
});
describe(["tasks.jsonl"], "data.question", {
  text: "Question sent to planner or teammate.",
  options: "Proposed answer choices.",
  delivered: "Whether the question has been delivered.",
  to: "Target teammate name or role.",
});
describe(["tasks.jsonl"], "data.check", {
  command: "Executed verification command.",
  passed: "Whether verification succeeded.",
  output: "Captured command output.",
  timedOut: "Whether command exceeded its timeout.",
  condensed: "Shortened failing output used in prompts.",
});
describe(["tasks.jsonl"], "data.debuggerUsage[]", {
  member: "Repair worker member name.",
  usage: "Repair worker token counts and costs.",
});
for (const file of ["runs.jsonl", "tasks.jsonl"]) {
  describe([file], "data.gate", {
    kind: "Human intervention category.",
    message: "Explanation of required human action.",
  });
}
describe(["runs.jsonl"], "data.gate", {
  questions: "Ordered intake questions for the user.",
});
describe(["runs.jsonl"], "data.gate.questions[]", {
  question: "Intake question text.",
  why: "Reason the planner needs this answer.",
  options: "Suggested answer choices.",
});
describe(["decisions.jsonl"], "data", {
  question: "Decision question considered by the planner.",
  choice: "Selected decision.",
  why: "Rationale for the selected decision.",
});
describe(["chat.jsonl"], "data", {
  member: "Authoring team member name.",
  proposal: "Proposed goal or backlog items and their run relationships.",
  control: "Control command card and execution result.",
  author: "Author category: user, agent or cobble.",
  agent: "Authoring coding agent identifier.",
  role: "Authoring worker role.",
  taskId: "Related task identifier referencing tasks.jsonl id.",
  to: "Recipient member, role or task addressed by the user.",
  memberName: "Shared-room user display name.",
  agentLabel: "Agent display label.",
  kind: "Message category such as message, report, gate or control.",
  text: "Chat message text.",
});
describe(["chat.jsonl"], "data.proposal", {
  goal: "Proposed run goal.",
  items: "Proposed backlog items.",
  itemRunIds: "Map from backlog item to associated run identifier.",
  status: "Proposal lifecycle status.",
  runId: "Associated run identifier referencing runs.jsonl id.",
});
describe(["chat.jsonl"], "data.control", {
  command: "Requested control command.",
  status: "Control execution status.",
  result: "Control command result explanation.",
});
describe(["chat.jsonl"], "data.control.command", {
  kind: "Requested control operation category.",
  details: "Whether detailed status is requested.",
  idea: "Backlog idea to add.",
  target: "Task or member targeted for retry.",
  runId: "Referenced run identifier in runs.jsonl.",
  parallel: "Requested maximum concurrent worker count.",
  until: "Condition or time for pilot mode.",
  text: "Priority instruction text.",
  policy: "Requested review policy.",
  model: "Requested helper model identifier.",
  agent: "Agent assigned to roles.",
  roles: "Roles to configure.",
  url: "Remote repository destination URL.",
  branch: "Requested remote branch.",
  on: "Whether the requested automation mode is enabled.",
  fact: "Structured factual question about project state.",
  command: "Unrecognized control command text.",
  reason: "Reason a control command is invalid.",
});
describe(["chat.jsonl"], "data.control.command.fact", {
  topic: "Category of project fact requested.",
  roles: "Roles included in the factual query.",
  asked: "Original role wording in the query.",
});
for (const [file, prefix] of [
  ["runs.jsonl", "data.plannerUsage"],
  ["tasks.jsonl", "data.usage"],
  ["tasks.jsonl", "data.debuggerUsage[].usage"],
]) {
  describe([file], prefix, {
    loginType:
      "Authentication provenance: subscription, api or unknown; contains no credential.",
    costParts: "Reported cost components grouped by authentication provenance.",
    calls: "Number of agent calls.",
    inputTokens: "Input token count.",
    outputTokens: "Output token count.",
    cacheReadTokens: "Cached input token count read.",
    cacheWriteTokens: "Token count written to cache.",
    costUsd:
      "API-model list-price cost in US dollars, counted toward the API spending cap.",
    unpriced: "Whether an API model lacked a known price.",
    unknownCalls: "Calls with unknown token counts, rather than zero tokens.",
    cliCostUsd:
      "CLI-reported cost in US dollars, excluded from the API spending cap.",
  });
  describe([file], `${prefix}.costParts[]`, {
    loginType: "Authentication provenance of this cost component.",
    valueUsd: "Reported cost component in US dollars.",
  });
}
function fieldDescription(file: string, path: string): string {
  if (!path.startsWith("data."))
    return descriptions[path] ?? "Unrecognized historical field.";
  const schema = payloadFields[file] ?? {};
  if (schema[path]) return schema[path];
  if (file === "chat.jsonl" && /^data\.proposal\.itemRunIds\.[^.]+$/.test(path))
    return "Run identifier referencing runs.jsonl id for the backlog item named by this map key.";
  if (file === "tasks.jsonl" && /^data\.report\.outputs\.[^.]+$/.test(path))
    return "Output artifact URL named by this worker-defined map key.";
  if (path.endsWith("[]") && schema[path.slice(0, -2)])
    return `Array element of: ${schema[path.slice(0, -2)]}`;
  return "Unrecognized historical field or array element retained for compatibility.";
}

function sanitizer(home: string) {
  const normalized = home.replace(/\\/g, "/").replace(/\/+$/, "");
  const escaped = normalized
    .split("/")
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[/\\\\]");
  const homePattern = normalized
    ? new RegExp(
        `(?<![\\w/\\\\.-])${escaped}(?=$|[/\\\\]|[\\s\"'<>),;])`,
        /^[a-z]:/i.test(normalized) || process.platform === "win32"
          ? "gi"
          : "g",
      )
    : null;
  const text = (value: string): string => {
    // JSON embedded in a string needs the same field-sensitive treatment.
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed !== null && typeof parsed === "object")
        return JSON.stringify(clean(parsed));
    } catch {
      /* ordinary text */
    }
    const sanitized = (homePattern ? value.replace(homePattern, "~") : value)
      .replace(
        /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
        "[redacted]",
      )
      .replace(
        /\b((?:api[ _-]?key|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret|password|passwd|pwd|secret|token|authorization|bearer)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi,
        "$1[redacted]",
      )
      .replace(/\b(Bearer\s+)\S+/gi, "$1[redacted]");
    return redactSecrets(sanitized);
  };
  const clean = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(clean);
    if (value !== null && typeof value === "object") {
      const entries = Object.entries(value).map(([key, child]) => ({
        key,
        child,
        sanitizedKey: text(key),
      }));
      // Reserve every natural sanitized name before allocating suffixes, even
      // when that name occurs later in source order.
      const reserved = new Set(entries.map(({ sanitizedKey }) => sanitizedKey));
      const used = new Set<string>();
      return Object.fromEntries(
        entries.map(({ key, child, sanitizedKey }) => {
          let outputKey = sanitizedKey;
          let suffix = 2;
          while (used.has(outputKey)) {
            outputKey = `${sanitizedKey}__${suffix++}`;
            while (reserved.has(outputKey))
              outputKey = `${sanitizedKey}__${suffix++}`;
          }
          used.add(outputKey);
          const sensitive =
            /(?:apikey|token|password|passwd|secret|authorization|credential|privatekey|accesskey)|^pwd$/i.test(
              key.replace(/[^a-z0-9]/gi, ""),
            );
          return [
            outputKey,
            sensitive &&
            child !== null &&
            typeof child !== "boolean" &&
            typeof child !== "number"
              ? "[redacted]"
              : clean(child),
          ];
        }),
      );
    }
    return value;
  };
  return clean;
}

/** Export one project without taking ownership of the caller's connection. */
export async function exportProjectData(input: {
  db: DatabaseSync;
  projectId: string;
  outDir: string;
  homeDir?: string;
}): Promise<void> {
  const { db, projectId, outDir } = input;
  const clean = sanitizer(input.homeDir ?? homedir());
  const files: Record<string, string> = {};
  const dictionary = new Map<string, Set<string>>();
  const observe = (file: string, path: string, value: unknown): void => {
    const key = `${file}: ${path}`;
    const types = dictionary.get(key) ?? new Set<string>();
    types.add(
      value === null ? "null" : Array.isArray(value) ? "array" : typeof value,
    );
    dictionary.set(key, types);
    if (typeof value === "string") {
      try {
        const parsed: unknown = JSON.parse(value);
        if (parsed !== null && typeof parsed === "object") {
          observe(file, `${path}{json}`, parsed);
        }
      } catch {
        /* ordinary text */
      }
    }
    if (Array.isArray(value))
      value.forEach((item) => observe(file, `${path}[]`, item));
    else if (value !== null && typeof value === "object")
      Object.entries(value).forEach(([key, child]) =>
        observe(file, `${path}.${key}`, child),
      );
  };
  // A savepoint also works when the caller already has a transaction open.
  db.exec("SAVEPOINT cobble_data_export");
  try {
    if (!db.prepare("SELECT id FROM teams WHERE id = ?").get(projectId))
      throw new Error("Project not found.");
    const rows = (sql: string) => db.prepare(sql).all(projectId);
    const payload = (value: unknown): unknown => {
      try {
        return JSON.parse(String(value));
      } catch {
        throw new Error("Invalid stored export JSON.");
      }
    };
    const sources: Record<string, unknown[]> = {
      "runs.jsonl": rows(
        "SELECT id, team_id, data FROM team_runs WHERE team_id = ? ORDER BY updated_at, id",
      ).map((r) => ({ id: r.id, projectId: r.team_id, data: payload(r.data) })),
      "tasks.jsonl": rows(
        "SELECT t.id, t.run_id, t.data FROM team_tasks t JOIN team_runs r ON r.id = t.run_id WHERE r.team_id = ? ORDER BY t.run_id, t.seq, t.id",
      ).map((r) => ({ id: r.id, runId: r.run_id, data: payload(r.data) })),
      "decisions.jsonl": rows(
        "SELECT d.id, d.run_id, d.data FROM team_decisions d JOIN team_runs r ON r.id = d.run_id WHERE r.team_id = ? ORDER BY d.created_at, d.id",
      ).map((r) => ({ id: r.id, runId: r.run_id, data: payload(r.data) })),
      "chat.jsonl": [
        ...rows(
          "SELECT seq, data FROM team_project_chat WHERE team_id = ? ORDER BY seq",
        ).map((r) => ({
          source: "your",
          projectId,
          runId: null,
          sequence: r.seq,
          data: payload(r.data),
        })),
        ...rows(
          "SELECT c.run_id, c.seq, c.data FROM team_chat c JOIN team_runs r ON r.id = c.run_id WHERE r.team_id = ? ORDER BY c.run_id, c.seq",
        ).map((r) => ({
          source: "team",
          projectId,
          runId: r.run_id,
          sequence: r.seq,
          data: payload(r.data),
        })),
      ],
    };
    for (const [file, source] of Object.entries(sources)) {
      const sanitized = source.map(clean);
      sanitized.forEach((row) => {
        Object.entries(row as Record<string, unknown>).forEach(([key, value]) =>
          observe(file, key, value),
        );
      });
      files[file] = sanitized.map((row) => JSON.stringify(row) + "\n").join("");
    }
    const csv = (value: unknown) => {
      const str = String(clean(value ?? ""));
      return /[",\r\n]/.test(str) ? `"${str.replaceAll('"', '""')}"` : str;
    };
    const members = rows(
      "SELECT m.team_id, m.name, m.role, m.agent, m.backup, m.full_access, s.value AS model FROM team_members m LEFT JOIN settings s ON s.key = 'teamMemberModel:' || m.team_id || ':' || m.name WHERE m.team_id = ? ORDER BY m.seq, m.name",
    );
    files["members.csv"] =
      [
        columns.join(","),
        ...members.map((r) =>
          [
            r.team_id,
            r.name,
            r.role,
            r.agent,
            r.backup,
            !!r.full_access,
            r.model == null ? "" : payload(r.model),
          ]
            .map(csv)
            .join(","),
        ),
      ].join("\r\n") + "\r\n";
    db.exec("RELEASE SAVEPOINT cobble_data_export");
  } catch (error) {
    db.exec(
      "ROLLBACK TO SAVEPOINT cobble_data_export; RELEASE SAVEPOINT cobble_data_export",
    );
    if (
      error instanceof Error &&
      ["Project not found.", "Invalid stored export JSON."].includes(
        error.message,
      )
    )
      throw error;
    throw new Error("Unable to read project export snapshot.");
  }
  const wrappers: Record<string, string[]> = {
    "runs.jsonl": ["id", "projectId", "data"],
    "tasks.jsonl": ["id", "runId", "data"],
    "decisions.jsonl": ["id", "runId", "data"],
    "chat.jsonl": ["source", "projectId", "runId", "sequence", "data"],
    "members.csv": columns,
  };
  files["README.md"] = [
    "# Project data export",
    "",
    "All files use UTF-8. JSONL contains one JSON object per source row and one line per object; empty sources have empty files. members.csv uses a header, CRLF records and standard double-quote escaping for commas, quotes and line breaks. Absent optional member values are empty.",
    "",
    "runs.jsonl contains team_runs ordered by updated_at,id. tasks.jsonl contains their team_tasks ordered by run_id,seq,id. decisions.jsonl contains their team_decisions ordered by created_at,id. chat.jsonl contains all Your chat (team_project_chat) ordered by seq, followed by Team chat (team_chat) ordered by run_id,seq. members.csv contains team_members ordered by seq,name. Only the selected project's records are included. Parent identifiers link tasks, decisions and Team chat to runs; projectId links to teams.id. README.md is this dictionary.",
    "",
    "Strings and payload keys are recursively sanitized, including embedded JSON strings. Known secret patterns, sensitive field values and emails are replaced with [redacted]; the actual home-directory path prefix becomes ~. Nulls, numbers and booleans are preserved. Detection is heuristic and cannot guarantee removal of every possible secret or personal detail. Historical payload fields vary by version. No example values are included here.",
    "",
    "Within each object, the first occurrence of a sanitized key keeps its name. Later collisions append __2, __3, and so on in source order, skipping all naturally occurring sanitized names and already allocated names. Only sanitized names are used in suffixes; every retained subtree uses its resulting path in this dictionary.",
    "",
    "## Wrapper fields and CSV columns",
    "",
    ...Object.entries(wrappers).flatMap(([file, fields]) =>
      fields.map((field) => `- ${file}: ${field} — ${descriptions[field]}`),
    ),
    "",
    "## Observed payload paths and types",
    "",
    "Paths use dots for object fields and [] for array elements (including nested arrays). Each entry describes a field retained from that file's stored historical payload, or its wrapper. Types list all observed sanitized types. Embedded JSON strings remain strings; {json} marks paths inside their decoded objects or arrays.",
    "",
    ...[...dictionary]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([path, types]) =>
          `- ${JSON.stringify(path)} ? ${fieldDescription(path.split(": ")[0], path.slice(path.indexOf(": ") + 2))} Observed type: ${[...types].sort().join(" | ")}; source: ${path.split(": ")[0]} stored row.`,
      ),
    "",
  ].join("\n");
  const handles = new Map<string, FileHandle>();
  try {
    await mkdir(outDir, { recursive: true });
    // Preflight every name, including dangling symlinks, before creating any file.
    for (const file of Object.keys(files)) {
      try {
        await lstat(join(outDir, file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      throw new Error("Destination export files already exist.");
    }
    for (const file of Object.keys(files))
      handles.set(file, await open(join(outDir, file), "wx", 0o600));
    for (const [file, handle] of handles)
      await handle.writeFile(files[file], "utf8");
  } catch {
    await Promise.allSettled(
      [...handles.values()].map((handle) => handle.close()),
    );
    await Promise.allSettled(
      [...handles.keys()].map((file) => unlink(join(outDir, file))),
    );
    throw new Error(
      "Unable to write export: destination must be writable and export files must not already exist.",
    );
  } finally {
    await Promise.allSettled(
      [...handles.values()].map((handle) => handle.close()),
    );
  }
}
