import { parseFactQuestion, type FactQuestion } from "./facts";
import { formatCostParts, type AgentCostPart } from "../../shared/cost-label";

export type ProposalReplyAction = "start" | "add" | "dismiss";

export function parseProposalReply(text: string): ProposalReplyAction | null {
  const reply = text.trim().replace(/[.!?]+$/, "").trim().toLowerCase();
  if (/^(yes|go ahead|start it|do it|build it)$/.test(reply)) return "start";
  if (/^(add it|add it to the backlog|save it for later)$/.test(reply)) return "add";
  if (/^(no|skip it|not now)$/.test(reply)) return "dismiss";
  return null;
}

export type ControlCommand =
  | { kind: "status"; details?: boolean }
  | { kind: "limits" }
  | { kind: "add"; idea: string }
  | { kind: "retry"; target: string }
  | { kind: "review-later"; runId: string }
  | { kind: "needs-you" }
  | { kind: "logs"; runId: string }
  | { kind: "queue" }
  | { kind: "help" }
  | { kind: "stop" }
  | { kind: "continue" }
  | { kind: "autopilot"; parallel: number }
  | { kind: "pilot"; until: string }
  | { kind: "promote" }
  | { kind: "priority"; text: string }
  | { kind: "review-policy"; policy: "always" | "risky" | "never" }
  | { kind: "helpers"; model: string }
  | { kind: "roles"; agent: RoleAgent; roles: ChatRole[]; customName?: string }
  | { kind: "push"; url: string; branch?: string }
  | { kind: "work" }
  /** What to do when an agent runs out of usage: switch to another agent, or ask. */
  | { kind: "limit-fallback"; to: RoleAgent | null }
  /** Continuous research. */
  | { kind: "research-mode"; on: boolean }
  | { kind: "add-topic"; question: string }
  | { kind: "topics" }
  | { kind: "drop-topic"; number: number }
  | { kind: "findings" }
  | { kind: "scan-code" }
  /** Data sources and the data they bring in. */
  | { kind: "data-sources" }
  | { kind: "add-data-source"; text: string }
  | { kind: "remove-data-source"; number: number }
  | { kind: "datasets" }
  | { kind: "sync-data"; number?: number }
  /** Your standing rules. */
  | { kind: "rules" }
  | { kind: "add-rule"; text: string }
  | { kind: "forget-rule"; number: number }
  /** What the team has learned about the project. */
  | { kind: "lessons" }
  | { kind: "flaky-tests" }
  | { kind: "data-health" }
  | { kind: "run-stage" }
  | { kind: "agent-health" }
  | { kind: "whats-new" }
  | { kind: "export-settings" }
  | { kind: "import-settings"; path: string }
  | { kind: "forget-lesson"; number: number }
  | { kind: "add-lesson"; text: string }
  /** Git and GitHub from the chat. */
  | { kind: "git" }
  | { kind: "prs" }
  | { kind: "open-pr"; head?: string; base?: string }
  | { kind: "pr-comments"; number: number }
  | { kind: "fix-ci"; number?: number }
  | { kind: "push-pr-fix"; number: number }
  /** "fix the build", "fix the tests", "fix: npm run lint". */
  | { kind: "fix"; text: string; explicit: boolean }
  | { kind: "keep-building"; on: boolean }
  | { kind: "auto-mode"; on: boolean }
  | { kind: "facts"; fact: FactQuestion }
  | { kind: "invalid"; command: string; reason: string };

export const CHAT_ROLES = [
  "planner",
  "coder",
  "generator",
  "reviewer",
  "researcher",
  "deployer",
] as const;
export type ChatRole = (typeof CHAT_ROLES)[number];
export type RoleAgent = "claude" | "codex" | "gemini" | "free" | "claude-api" | "custom";

const NOT_AGENT_NAMES = new Set(["it", "this", "that", "them", "him", "her", "me", "us", "one", "someone", "everyone", "sure", "the", "a", "an", "custom"]);
const AGENT_WORDS =
  "claude api|claude-api|claude|codex|gemini|ollama|local model|local|free model|free|custom";
function roleAgent(word: string): RoleAgent {
  const w = word.toLowerCase();
  if (w === "claude api" || w === "claude-api") return "claude-api";
  if (w === "ollama" || w.startsWith("local") || w.startsWith("free"))
    return "free";
  return w as RoleAgent;
}
/** Role names in a phrase like "the coder as well as the planner"; null if anything else is in it. */
function roleList(text: string): ChatRole[] | null {
  const rest = text
    .replace(/\b(?:the|our|a|both|and|as well as|also|too|plus|role|roles|for|of|as|all)\b|[,.&!]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const found: ChatRole[] = [];
  for (const word of rest) {
    const role = word.replace(/s$/, "") as ChatRole;
    if (!CHAT_ROLES.includes(role)) return null;
    if (!found.includes(role)) found.push(role);
  }
  return found.length ? found : null;
}
/**
 * "make claude the coder and the planner", "use gemini as reviewer",
 * "set planner to claude", "switch the coder to ollama".
 */
export function parseRoleChange(command: string): ControlCommand | null {
  const text = command
    .toLowerCase()
    .replace(/^(?:@?planner[,:]?\s*|hey[,!]?\s+(?:cobble[,!]?\s+)?|cobble[,:]?\s+)/, "")
    .replace(/^(?:please|can you|could you)\s+/, "")
    .replace(/[?.!]+$/, "")
    .trim();
  const agentFirst = new RegExp(
    `^(?:make|set|use|assign|put)\\s+(${AGENT_WORDS})\\s+(?:as|to|for|on)?\\s*(.+)$`,
  ).exec(text);
  if (agentFirst) {
    const roles = roleList(agentFirst[2]!);
    if (roles) return { kind: "roles", agent: roleAgent(agentFirst[1]!), roles };
  }
  // A custom agent from agents.json by its own name: "make aider the coder".
  const custom = /^(?:make|set|use|assign|put)\s+([a-z][a-z0-9-]{1,31})\s+(?:as|to|for|on)?\s*(.+)$/.exec(text);
  if (custom && !NOT_AGENT_NAMES.has(custom[1]!)) {
    const roles = roleList(custom[2]!);
    if (roles) return { kind: "roles", agent: "custom", roles, customName: custom[1]! };
  }
  const roleFirst = new RegExp(
    `^(?:set|switch|change|move)\\s+(.+?)\\s+(?:to|=|over to)\\s+(${AGENT_WORDS})$`,
  ).exec(text);
  if (roleFirst) {
    const roles = roleList(roleFirst[1]!);
    if (roles) return { kind: "roles", agent: roleAgent(roleFirst[2]!), roles };
  }
  return null;
}

const ROLE_AGENT_NAMES: Record<RoleAgent, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  free: "the local model",
  "claude-api": "the Claude API",
  custom: "your custom agent",
};
export function roleChangeText(agent: RoleAgent, roles: readonly string[], customName?: string): string {
  const list =
    roles.length > 1
      ? `${roles.slice(0, -1).join(", ")} and ${roles[roles.length - 1]}`
      : roles[0]!;
  return `${agent === "custom" && customName ? customName : ROLE_AGENT_NAMES[agent]} as ${list}`;
}

/**
 * "push the code to https://github.com/me/repo", "upload everything into
 * <link> on branch dev", "put all the work in the repo <link>".
 */
export function parsePushCommand(raw: string): ControlCommand | null {
  const text = raw
    .trim()
    .replace(/^(?:@?planner[,:]?\s*|hey[,!]?\s+(?:cobble[,!]?\s+)?|cobble[,:]?\s+)/i, "")
    .replace(/^(?:please|can you|could you)\s+/i, "");
  if (!/^(?:push|upload|put|send|publish|commit and push)\b/i.test(text)) return null;
  const url = /(https:\/\/[^\s"'<>]+|git@[^\s"'<>]+)/.exec(text)?.[1]?.replace(/[.,!?)]+$/, "");
  if (!url) return null;
  const branch = /\bbranch\s+([A-Za-z0-9][\w./-]*)/i.exec(text)?.[1]?.replace(/[.,!?]+$/, "");
  return { kind: "push", url, ...(branch ? { branch } : {}) };
}

export function parseControlCommand(text: string): ControlCommand | null {
  const raw = text.trim();
  // "who is the planner?", "who's on the team?", "what's done?": instant answers.
  const fact = parseFactQuestion(raw);
  if (fact) return { kind: "facts", fact };
  // Before the generic "add <idea>": adding a data source.
  if (/^add (?:a )?data source\s+\S/i.test(raw)) return { kind: "add-data-source", text: raw };
  const argument = /^(add|retry|review[ -]later|logs)(?:\s+([\s\S]*))?$/i.exec(
    raw,
  );
  if (argument) {
    const verb = argument[1].toLowerCase().replace(" ", "-");
    const value = (argument[2] ?? "").trim();
    if (verb === "logs" && !value) return { kind: "logs", runId: "" };
    if (!value || (verb !== "add" && !/^[\w./:-]+$/.test(value)))
      return {
        kind: "invalid",
        command: raw,
        reason: `Use ${verb} with ${verb === "add" ? "a feature idea" : "one run or task identifier"}.`,
      };
    if (verb === "add") return { kind: "add", idea: value };
    if (verb === "retry") return { kind: "retry", target: value };
    if (verb === "logs") return { kind: "logs", runId: value };
    return { kind: "review-later", runId: value };
  }
  if (
    /^(what needs me|what needs me\?|needs-you|needs me|what's waiting|what is waiting)$/i.test(
      raw,
    )
  )
    return { kind: "needs-you" };
  // A standing rule for usage limits.
  const fallback = /^(?:from now on,?\s*)?(?:when|if|whenever)\s+(?:codex|claude|gemini|an agent|any agent|an ai|someone|it)?\s*(?:is out(?: of usage)?|runs out(?: of usage)?|hits (?:its|the|a) (?:usage )?limit|reaches (?:its|the|a) (?:usage )?limit),?\s+(?:then\s+)?(?:use|switch to|move (?:the )?work to)\s+(claude api|claude-api|claude|codex|gemini|ollama|the local model|local model)[.!]?$/i.exec(raw);
  if (fallback) return { kind: "limit-fallback", to: roleAgent(fallback[1]!.replace(/^the /i, "")) };
  if (/^(?:from now on,?\s*)?(?:when|if|whenever)\s+.{0,30}(?:is out|runs out|hits .{0,15}limit|reaches .{0,15}limit),?\s+(?:just\s+)?ask me[.!]?$/i.test(raw))
    return { kind: "limit-fallback", to: null };
  // Continuous research.
  const researchSwitch = /^(?:turn\s+)?(?:keep researching|research mode|continuous research)\s+(on|off)[.!]?$/i.exec(raw) ?? /^(start|stop) researching[.!]?$/i.exec(raw);
  if (researchSwitch) return { kind: "research-mode", on: /^(on|start)$/i.test(researchSwitch[1]!) };
  const topic = /^research\s*:\s*(.{8,500})$/i.exec(raw);
  if (topic) return { kind: "add-topic", question: topic[1]!.trim() };
  if (/^(?:research topics|topics|what are you researching|show (?:the )?research topics)\??$/i.test(raw)) return { kind: "topics" };
  const dropTopic = /^(?:drop|remove|forget) topic #?(\d{1,3})$/i.exec(raw);
  if (dropTopic) return { kind: "drop-topic", number: Number(dropTopic[1]) };
  if (/^(?:scan (?:the )?code|code (?:quality )?scan|check (?:the )?code quality)[.!?]?$/i.test(raw)) return { kind: "scan-code" };
  if (/^(?:findings|research findings|what did (?:the )?research find|what have you found)\??$/i.test(raw)) return { kind: "findings" };
  // Data sources.
  if (/^(?:data sources|show (?:the )?data sources|where does (?:our|the) data come from)\??$/i.test(raw)) return { kind: "data-sources" };
  const removeSource = /^(?:remove|delete) data source #?(\d{1,3})$/i.exec(raw);
  if (removeSource) return { kind: "remove-data-source", number: Number(removeSource[1]) };
  if (/^(?:datasets|what data do we have|show (?:the )?data(?:sets)?)\??$/i.test(raw)) return { kind: "datasets" };
  const sync = /^(?:sync|refresh|fetch|pull) (?:the )?data(?: source #?(\d{1,3}))?$/i.exec(raw);
  if (sync) return { kind: "sync-data", ...(sync[1] ? { number: Number(sync[1]) } : {}) };
  // Your standing rules.
  if (/^(?:rules|my rules|show (?:my |the )?rules|what are my rules)\??$/i.test(raw)) return { kind: "rules" };
  const rule = /^(?:rule|rules|add (?:a )?rule)\s*:\s*(.{8,300})$/i.exec(raw);
  if (rule) return { kind: "add-rule", text: rule[1]!.trim() };
  const forgetRule = /^(?:forget|remove|delete) rule #?(\d{1,3})$/i.exec(raw);
  if (forgetRule) return { kind: "forget-rule", number: Number(forgetRule[1]) };
  // The team's memory of the project.
  if (/^(?:export|save|back ?up) (?:my |the )?settings(?: (?:and data|to move))?\??$/i.test(raw)) return { kind: "export-settings" };
  {
    const m = raw.match(/^import (?:my |the )?settings from\s+["']?(.+?)["']?$/i);
    if (m) return { kind: "import-settings", path: m[1]!.trim() };
  }
  if (/^(?:what'?s new|what is new|release notes|show (?:the )?release notes)\??$/i.test(raw)) return { kind: "whats-new" };
  if (/^(?:agent health|(?:how are|check) (?:the |my )?agents|are (?:the |my )?agents (?:ok|working|signed in))\??$/i.test(raw)) return { kind: "agent-health" };
  if (/^(?:run|start|check)(?: (?:the|a))? (?:local )?stage|test (?:it|the app|the project) (?:locally|on (?:this|my) pc)\??$/i.test(raw)) return { kind: "run-stage" };
  if (/^(?:data health|database (?:size|health)|how big is (?:the|your) (?:data(?:base)?|storage))\??$/i.test(raw)) return { kind: "data-health" };
  if (/^(?:(?:show |list )?(?:the )?flaky tests|which tests are flaky)\??$/i.test(raw)) return { kind: "flaky-tests" };
  if (/^(?:lessons|what have you learned|what has the team learned|show (?:the )?lessons)\??$/i.test(raw)) return { kind: "lessons" };
  const forget = /^forget lesson #?(\d{1,3})$/i.exec(raw);
  if (forget) return { kind: "forget-lesson", number: Number(forget[1]) };
  const lesson = /^(?:remember|lesson)\s*:\s*(.{10,300})$/i.exec(raw);
  if (lesson) return { kind: "add-lesson", text: lesson[1]!.trim() };
  // Git and GitHub.
  if (/^(?:git status|git|what changed|what'?s changed|show (?:the )?branches|recent commits)\??$/i.test(raw)) return { kind: "git" };
  if (/^(?:prs|pull requests|show (?:my |the )?(?:prs|pull requests)|open prs|ci status|how is (?:the )?ci)\??$/i.test(raw)) return { kind: "prs" };
  const openPr = /^(?:please\s+)?open (?:a )?(?:pr|pull request)(?: from ([A-Za-z0-9][\w./-]*))?(?: (?:to|into) ([A-Za-z0-9][\w./-]*))?[.!]?$/i.exec(raw);
  if (openPr) return { kind: "open-pr", ...(openPr[1] ? { head: openPr[1] } : {}), ...(openPr[2] ? { base: openPr[2] } : {}) };
  const comments = /^(?:please\s+)?(?:fix|address|handle|answer) (?:the )?(?:review )?comments on (?:pr|pull request) #?(\d+)[.!]?$/i.exec(raw);
  if (comments) return { kind: "pr-comments", number: Number(comments[1]) };
  const pushFix = /^(?:please\s+)?push (?:the )?fix(?:es)? (?:to|for|on) (?:pr|pull request) #?(\d+)[.!]?$/i.exec(raw);
  if (pushFix) return { kind: "push-pr-fix", number: Number(pushFix[1]) };
  const ci = /^(?:please\s+)?fix (?:the )?ci(?: on (?:pr|pull request) #?(\d+))?[.!]?$/i.exec(raw);
  if (ci) return { kind: "fix-ci", ...(ci[1] ? { number: Number(ci[1]) } : {}) };
  // The error fix loop: run the failing command, put the fix first.
  if (/^fix\s*:\s*\S/i.test(raw)) return { kind: "fix", text: raw, explicit: true };
  if (/^(?:please\s+)?fix\s+(?:the\s+)?(?:build|tests?|typecheck|types|lint)(?:\s+errors?)?[.!]?$/i.test(raw))
    return { kind: "fix", text: raw, explicit: false };
  // A repository link makes a push request long; check it before the limit.
  const push = parsePushCommand(raw);
  if (push) return push;
  if (text.length > 80) return null;
  let command = text
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .trim();
  if (command === "?") return { kind: "help" };
  const strip = (s: string) =>
    s.replace(/^[\s.,!?;:"'()]+|[\s.,!?;:"'()]+$/g, "").trim();
  command = strip(command).replace(/\s+/g, " ");
  // Remove only surrounding courtesy phrases; never discard unknown words.
  let previous: string;
  do {
    previous = command;
    command = strip(
      command.replace(/^(?:please\b|hey cobble\b|cobble\b)[,\s]*/, ""),
    ).replace(/\s+(?:please|now)$/, "");
  } while (command !== previous);
  const status =
    /^(?:(full|detailed) )?(status|state|progress|what's the status|how are we doing)(?: (details|in detail|full))?$/.exec(
      command,
    );
  if (status) return { kind: "status", details: !!(status[1] || status[3]) };
  if (/^details$/.test(command)) return { kind: "status", details: true };
  // "Which agents are at their limit?", "usage", "limits": answered from
  // Cobble's usage data at once.
  const aboutLimits = command
    .replace(/^(?:hey|hi|hello|ok|okay)\b[,!]?\s*/, "")
    .replace(/^@?planner\b[,:]?\s*/, "");
  if (
    /^(?:limits?|usage|usage limits?|ai usage|show (?:usage|limits))$/.test(aboutLimits) ||
    (/\b(?:limits?|usage|quota)\b/.test(aboutLimits) &&
      /^(?:which|who|what|how|are|is|show|check|tell me|any)\b/.test(aboutLimits))
  )
    return { kind: "limits" };
  // "What is Codex working on?", "@planner what are the agents doing",
  // "planner codex is working on what": answered from stored data at once,
  // so a status question never waits for a busy or rate-limited planner.
  const asked = command
    .replace(/^(?:hey|hi|hello|ok|okay)\b[,!]?\s*/, "")
    .replace(/^@?planner\b[,:]?\s*/, "")
    .replace(/^(?:can you |could you )?(?:tell|show) me\s*/, "");
  if (
    /^(?:what(?:'s| is| are)? )?(?:(?:the )?(?:codex|claude|gemini|planner|agents?|team|coders?|you|they|everyone)\b ?)*(?:is |are )?(?:doing|working on)(?: what| right now| right| now)?$/.test(
      asked,
    ) ||
    /^what(?:'s| is) (?:happening|going on)(?: right now| now)?$/.test(asked) ||
    /^who(?:'s| is) working(?: right now| now)?$/.test(asked)
  )
    return { kind: "status", details: false };
  if (/^(queue|backlog|what's next|show queue)$/.test(command))
    return { kind: "queue" };
  if (/^(help|commands)$/.test(command)) return { kind: "help" };
  // "turn on autopilot", "keep building", "start working", "autopilot off" ...
  const keep = command.replace(/[.!]+$/, "").replace(/^(?:please |can you |could you )/, "");
  if (
    /^(?:turn on|switch on|start|enable)\s+(?:the\s+)?auto ?pilot(?:\s+mode)?$|^auto ?pilot\s+on$|^(?:keep|start|continue)\s+(?:building|working)(?:\s+on your own)?$|^(?:start|turn on)\s+keep building$|^keep building on$/.test(keep)
  )
    return { kind: "keep-building", on: true };
  if (
    /^(?:turn off|switch off|disable)\s+(?:the\s+)?auto ?pilot(?:\s+mode)?$|^auto ?pilot\s+off$|^(?:stop|pause)\s+building$|^keep building off$/.test(keep)
  )
    return { kind: "keep-building", on: false };
  const auto = /^(?:turn |switch )?auto(?:[- ]?mode|pilot mode)?\s+(on|off)$|^(?:turn |switch )(on|off)\s+auto[- ]?mode$/.exec(
    command.replace(/[.!]+$/, ""),
  );
  if (auto) return { kind: "auto-mode", on: (auto[1] ?? auto[2]) === "on" };
  if (
    /^(?:who(?:'s| is| are)? (?:working on|doing) what|what is everyone (?:doing|working on)|what(?:'s| is) everyone (?:doing|working on)|work map|team work|who is working on what right now)$/.test(
      command.replace(/[?.!]+$/, ""),
    )
  )
    return { kind: "work" };
  const roles = parseRoleChange(command);
  if (roles) return roles;
  const review = /^(?:set )?review(?:s| policy)?(?: to)?:? (always|risky|never)$/.exec(
    command,
  );
  if (review)
    return { kind: "review-policy", policy: review[1] as "always" | "risky" | "never" };
  // Model names keep their case: "helpers qwen2.5-coder:1.5b".
  const helpers = /^(?:local )?helpers?(?: model)?:?\s+([\w.:/-]+)$/i.exec(raw);
  if (helpers) {
    const value = helpers[1]!;
    return {
      kind: "helpers",
      model: /^(on|off)$/i.test(value) ? value.toLowerCase() : value,
    };
  }
  // "priority: …", "new priorities: …", "set the priority to …"
  const priority =
    /^(?:@?planner[,:]?\s*)?(?:(?:set|change|update|new)\s+)?(?:the\s+|my\s+|session\s+)?priorit(?:y|ies)\s*(?::|-|—|\bto\b|\bis\b|\bare\b)\s*([\s\S]+)$/i.exec(
      raw,
    );
  if (priority) {
    const text = priority[1]!.trim();
    return text.length >= 3 && text.length <= 600
      ? { kind: "priority", text }
      : {
          kind: "invalid",
          command: raw,
          reason: "Say what to build next in a sentence or two, for example: priority: dark mode and a settings page.",
        };
  }
  if (/^(stop|pause|halt)( (all|everything|autopilot|pilot))?$/.test(command))
    return { kind: "stop" };
  if (/^(continue|resume|unpause|carry on)$/.test(command))
    return { kind: "continue" };
  if (/^(promote|self-check|merge)$/.test(command)) return { kind: "promote" };
  const autopilot =
    /^(?:start autopilot|run autopilot|autopilot start)(?: (?:([-+]?\d+(?:\.\d+)?) at a time|x([-+]?\d+(?:\.\d+)?)|with ([-+]?\d+(?:\.\d+)?)|([-+]?\d+(?:\.\d+)?)))?$/.exec(
      command,
    );
  if (autopilot) {
    const parallel = Number(
      autopilot[1] ?? autopilot[2] ?? autopilot[3] ?? autopilot[4] ?? 1,
    );
    return Number.isInteger(parallel) && parallel >= 1 && parallel <= 4
      ? { kind: "autopilot", parallel }
      : {
          kind: "invalid",
          command,
          reason: "Autopilot accepts 1 to 4 items at a time.",
        };
  }
  const pilot = /^(?:start )?pilot (?:until|till) (\d{4}-\d{2}-\d{2})$/.exec(
    command,
  );
  if (pilot) {
    const until = pilot[1];
    const date = new Date(`${until}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 10) === until
      ? { kind: "pilot", until }
      : {
          kind: "invalid",
          command,
          reason: "Use a valid pilot date in YYYY-MM-DD format.",
        };
  }
  return null;
}

export function needsConfirmation(command: ControlCommand): boolean {
  // A command you typed yourself ("fix: <command>") is shown before it runs.
  if (command.kind === "fix") return command.explicit;
  // Opening a pull request is visible to others: always shown first.
  if (command.kind === "open-pr" || command.kind === "push-pr-fix") return true;
  return ["stop", "continue", "autopilot", "pilot", "promote", "roles", "push"].includes(
    command.kind,
  );
}

export function describeControlCommand(command: ControlCommand): string {
  switch (command.kind) {
    case "open-pr":
      return `Open a pull request${command.head ? ` from ${command.head}` : " from the current branch"}${command.base ? ` into ${command.base}` : ""} on GitHub?`;
    case "push-pr-fix":
      return `Push the team's fixes to pull request #${command.number} on GitHub?`;
    case "limit-fallback":
      return command.to ? `When an agent runs out of usage, use ${roleChangeText(command.to, ["its roles"]).replace(/ as its roles$/, "")}` : "When an agent runs out of usage, ask me";
    case "research-mode":
      return command.on ? "Keep researching" : "Stop researching";
    case "add-topic":
      return `Research: ${command.question}`;
    case "topics":
      return "Research topics";
    case "drop-topic":
      return `Drop topic ${command.number}`;
    case "findings":
      return "Research findings";
    case "scan-code":
      return "Scan the code";
    case "data-sources":
      return "Data sources";
    case "add-data-source":
      return command.text;
    case "remove-data-source":
      return `Remove data source ${command.number}`;
    case "datasets":
      return "Datasets";
    case "sync-data":
      return command.number ? `Sync data source ${command.number}` : "Sync all data sources";
    case "rules":
      return "Your rules";
    case "add-rule":
      return `Rule: ${command.text}`;
    case "forget-rule":
      return `Forget rule ${command.number}`;
    case "lessons":
      return "Lessons";
    case "flaky-tests":
      return "Flaky tests";
    case "data-health":
      return "Data health";
    case "run-stage":
      return "Run the local stage";
    case "agent-health":
      return "Agent health";
    case "whats-new":
      return "What's new";
    case "export-settings":
      return "Export settings";
    case "import-settings":
      return `Import settings from ${command.path}`;
    case "forget-lesson":
      return `Forget lesson ${command.number}`;
    case "add-lesson":
      return `Remember: ${command.text}`;
    case "git":
      return "Git status";
    case "prs":
      return "Pull requests";
    case "pr-comments":
      return `Fix the review comments on pull request #${command.number}`;
    case "fix-ci":
      return command.number ? `Fix CI on pull request #${command.number}` : "Fix CI";
    case "fix":
      return command.explicit
        ? `Run \`${command.text.replace(/^fix\s*:\s*/i, "")}\` and put a fix for its errors first?`
        : command.text;
    case "add":
      return `Plan: ${command.idea}`;
    case "retry":
      return `Retry ${command.target}`;
    case "review-later":
      return `Review later: ${command.runId}`;
    case "logs":
      return `Recent events: ${command.runId}`;
    case "needs-you":
      return "What needs you";
    case "status":
      return "Show status";
    case "limits":
      return "Show usage limits";
    case "queue":
      return "Show backlog";
    case "help":
      return "Show commands";
    case "stop":
      return "Stop Autopilot and Pilot and pause running runs?";
    case "continue":
      return "Continue the stopped session?";
    case "autopilot":
      return `Start Autopilot, ${command.parallel} items at a time?`;
    case "pilot":
      return `Start Pilot until ${command.until}? This resets the session spend window.`;
    case "promote":
      return "Run the self-check promotion?";
    case "priority":
      return `Set the session priority: ${command.text}`;
    case "review-policy":
      return `Review policy: ${command.policy}`;
    case "helpers":
      return command.model === "off" ? "Turn the local helper off" : `Local helper: ${command.model}`;
    case "roles":
      return `Use ${roleChangeText(command.agent, command.roles, command.customName)}?`;
    case "work":
      return "Who is working on what";
    case "keep-building":
      return command.on ? "Keep building: on" : "Keep building: off";
    case "auto-mode":
      return command.on ? "Turn auto mode on" : "Turn auto mode off";
    case "facts":
      return "Answer from Cobble's data";
    case "push":
      return `Push the project's current branch to ${command.url}${command.branch ? ` (branch ${command.branch})` : ""}? Nothing is force-pushed.`;
    case "invalid":
      return command.reason;
  }
}

export const CONTROL_HELP = `Commands:
status \u2014 what is happening, in a few plain lines
status details \u2014 every run, task, merge and token count
limits \u2014 which AI agents are near or at their usage limit
queue \u2014 show the open backlog
stop \u2014 stop Autopilot/Pilot and pause runs (confirmation required)
continue \u2014 restore the stopped session (confirmation required)
start autopilot [N|N at a time|xN|with N] \u2014 N is 1-4 (confirmation required)
pilot until YYYY-MM-DD \u2014 reset the session spend window (confirmation required)
priority: <what to build next> \u2014 Pilot plans its work toward it
review always|risky|never \u2014 when finished work gets an AI review (default risky)
helpers on|off|<model> \u2014 the optional small local Ollama helper
auto mode on|off \u2014 when the plan is done, keep improving the product until the end date
make <agent> the <role> [and <role>] \u2014 e.g. make claude the planner and coder (confirmation required)
push the code to <repo link> [on branch <name>] \u2014 send the project to a repository (confirmation required)
promote / self-check / merge \u2014 run promotion (confirmation required)
add <idea> / retry <target> / review later <run> / logs [run] / what needs me
help \u2014 show commands
Gate approvals, deployment and sign-in cannot be authorised through chat commands.`;

export interface ControlStatusInput {
  /** Pebble's one-line summary of active work across the team, by area. */
  team?: string;
  runs: {
    id: string;
    state: string;
    goal: string;
    gate?: { message: string } | null;
    pausedReason?: string;
    /** Set while the run waits for a usage limit; it resumes on its own. */
    retryAt?: string;
    tasks: {
      id: string;
      title: string;
      state: string;
      agent?: string;
      gate?: { message: string } | null;
    }[];
  }[];
  autopilot: {
    active: boolean;
    pilot?: boolean;
    parallel?: number;
    stoppedReason?: string;
    currentItem?: string;
  };
  daemon: { running: boolean; pid: number | null };
  queue: string[];
  lastMerges: string[];
  usage?: {
    tokens?: number;
    costUsd?: number;
    costParts?: AgentCostPart[];
  } | null;
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
/** A backlog item or run goal as a short label: its name (text before the first ":" or " — ") capped at 90 characters. */
export const shortLabel = (text: string, max = 90): string => {
  const flat = oneLine(text).replace(/^Backlog item:\s*/i, "");
  const cut = flat.search(/:\s| — /);
  const name = cut > 0 && cut <= max ? flat.slice(0, cut) : flat;
  return name.length > max ? `${name.slice(0, max - 1).trimEnd()}…` : name;
};

const LIMIT_NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  "claude-api": "Claude API",
  free: "Free model",
  teammate: "Teammate",
};

/**
 * A plain answer to "which agents are at their limit?": one line per agent
 * the team uses (or that has usage), stopped ones first.
 */
export function controlLimitsText(
  view: {
    stopAt: number;
    agents: {
      agent: string;
      percent: number | null;
      source: "reported" | "estimated";
      windowHours: number | null;
      resetsAt: string | null;
      stopped: boolean;
    }[];
  },
  usedAgents: string[],
  now: number = Date.now(),
): string {
  const time = (iso: string | null) => {
    const at = iso ? new Date(iso) : null;
    return at && Number.isFinite(at.getTime()) && at.getTime() > now
      ? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : null;
  };
  const rows = view.agents
    .filter((a) => usedAgents.includes(a.agent) || (a.percent ?? 0) > 0)
    .sort((a, b) => Number(b.stopped) - Number(a.stopped));
  if (!rows.length) return "No usage recorded for your agents yet.";
  const lines = rows.map((a) => {
    const name = LIMIT_NAMES[a.agent] ?? a.agent;
    const window = a.windowHours ? ` of its ${a.windowHours}-hour limit` : "";
    const pct =
      a.percent === null
        ? "no limit data yet"
        : a.source === "estimated"
          ? `about ${Math.round(a.percent)}%${window} by Cobble's estimate (an estimate only; it never pauses work)`
          : `${Math.round(a.percent)}%${window} (reported by its CLI)`;
    const until = time(a.resetsAt);
    return a.stopped
      ? `${name}: at its limit${a.source === "reported" && a.percent !== null ? `, ${pct}` : " (it said so)"}. New work waits${until ? ` until ${until}` : " for the reset"}.`
      : `${name}: ${pct}${until && (a.percent ?? 0) > 0 && a.source === "reported" ? `, resets at ${until}` : ""}.`;
  });
  const stopped = rows.filter((a) => a.stopped).length;
  return [
    stopped
      ? `${stopped === 1 ? "1 agent is" : `${stopped} agents are`} at the limit.`
      : "No agent is at its limit.",
    ...lines,
    "Cobble pauses an agent only when it says its limit is reached, or its CLI reports it.",
  ].join("\n");
}

export function controlQueueText(items: string[]): string {
  return items.length
    ? items
        .slice(0, 15)
        .map((item, index) => `${index + 1}. ${shortLabel(item)}`)
        .join("\n")
    : "The backlog has no open items.";
}

const AGENT_NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  "claude-api": "Claude API",
  free: "the free model",
  teammate: "a teammate's agent",
};
const ENDED_RUN = ["done", "failed", "stopped"];
const short = (text: string, max = 70) => {
  const flat = oneLine(text);
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}\u2026` : flat;
};

/**
 * `status` for people: at most five short lines in plain English (what is
 * being worked on, what waits for you, automation, what is next, problems).
 * No ids or token counts; `status details` keeps the full report.
 */
export function controlStatusPlain(input: ControlStatusInput): string {
  const live = input.runs.filter((run) => !ENDED_RUN.includes(run.state));
  const working = live.flatMap((run) =>
    run.tasks
      .filter((task) => task.state === "running")
      .map(
        (task) =>
          `${AGENT_NAMES[task.agent ?? ""] ?? "An agent"} is working on \u201c${short(task.title, 60)}\u201d`,
      ),
  );
  const lines: string[] = [];
  lines.push(
    working.length
      ? `Working: ${working.slice(0, 2).join("; ")}${working.length > 2 ? ` and ${working.length - 2} more` : ""}.`
      : live.some((run) => run.state === "running")
        ? "Working: the planner is deciding the next step."
        : "Working: nothing right now.",
  );
  const waits = [
    ...live.filter((run) => run.gate?.message).map((run) => run.gate!.message),
    ...live.flatMap((run) =>
      run.tasks
        .filter((task) => task.state === "needs_human" && task.gate?.message)
        .map((task) => task.gate!.message),
    ),
  ];
  lines.push(
    waits.length
      ? `Waiting for you: ${short(waits[0]!, 90)}${waits.length > 1 ? ` (and ${waits.length - 1} more)` : ""}`
      : "Waiting for you: nothing.",
  );
  if (input.team)
    lines.push(
      `Across the team: ${input.team} (say \u201cwho is working on what\u201d for the full list).`,
    );
  const a = input.autopilot;
  lines.push(
    a.pilot
      ? "Automation: Pilot is on and picks its own next work."
      : a.active
        ? `Automation: Autopilot is on, ${a.parallel ?? 1} ${(a.parallel ?? 1) === 1 ? "item" : "items"} at a time.`
        : input.queue.length || live.length
          ? "Automation: off. Say \u201cstart autopilot\u201d to work through the backlog."
          : "Automation: off, and everything in the backlog is done. Tell Cobble what to build next (\u201cpriority: \u2026\u201d), then say \u201cpilot until YYYY-MM-DD\u201d.",
  );
  lines.push(
    input.queue.length
      ? `Next: ${shortLabel(input.queue[0]!, 70)}${input.queue.length > 1 ? ` (${input.queue.length} items waiting)` : ""}.`
      : "Next: the backlog is empty.",
  );
  const problems: string[] = [];
  const paused = live.filter((run) => run.state === "paused" && !run.retryAt);
  if (paused.length)
    problems.push(
      `${paused.length === 1 ? "1 run is" : `${paused.length} runs are`} paused (say \u201ccontinue\u201d)`,
    );
  const waiting = live.filter((run) => run.state === "paused" && run.retryAt);
  if (waiting.length) {
    const next = waiting
      .map((run) => new Date(run.retryAt!))
      .filter((at) => Number.isFinite(at.getTime()))
      .sort((a, b) => a.getTime() - b.getTime())[0];
    problems.push(
      `${waiting.length === 1 ? "1 run waits" : `${waiting.length} runs wait`} for a usage limit${next ? ` until ${next.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""} and ${waiting.length === 1 ? "resumes on its own" : "resume on their own"}`,
    );
  }
  if (live.some((run) => run.state === "running") && !input.daemon.running && !a.active)
    problems.push("nothing is driving the running work (say \u201ccontinue\u201d)");
  const failed = input.runs.filter((run) => run.state === "failed").length;
  if (failed && !live.length)
    problems.push(`the last run failed (say \u201cstatus details\u201d)`);
  lines.push(problems.length ? `Problems: ${problems.join("; ")}.` : "Problems: none.");
  return lines.join("\n");
}

export function controlStatusText(input: ControlStatusInput): string {
  const a = input.autopilot;
  const lines = [
    `Autopilot: ${a.active ? "active" : "inactive"}; Pilot: ${a.pilot ? "active" : "inactive"}; parallel: ${a.parallel ?? 1}${a.stoppedReason ? `; ${oneLine(a.stoppedReason)}` : ""}${a.currentItem ? `; item: ${shortLabel(a.currentItem)}` : ""}`,
    `Daemon: ${input.daemon.running ? "running" : "stopped"}; pid: ${input.daemon.pid ?? "unknown"}`,
    `Backlog: ${input.queue.length} open items${
      input.queue.length
        ? `; next: ${input.queue
            .slice(0, 3)
            .map((item) => shortLabel(item))
            .join("; ")}`
        : ""
    }`,
    `Last merges: ${input.lastMerges.length ? input.lastMerges.slice(0, 3).map(oneLine).join("; ") : "none"}`,
    `Usage: tokens ${input.usage?.tokens ?? "unknown"}; ${formatCostParts(input.usage?.costParts ?? (input.usage?.costUsd === undefined ? [] : [{ loginType: "unknown", valueUsd: input.usage.costUsd }]))}`,
  ];
  if (!input.runs.length) lines.push("Runs: none");
  for (const run of input.runs) {
    if (lines.length >= 15) break;
    lines.push(
      `Run ${oneLine(run.id)}: ${oneLine(run.state)} \u2014 ${shortLabel(run.goal)}`,
    );
    for (const task of run.tasks) {
      if (lines.length >= 15) break;
      lines.push(
        `  ${oneLine(task.id)}: ${oneLine(task.state)} \u2014 ${oneLine(task.title)}`,
      );
    }
  }
  return lines.join("\n");
}
