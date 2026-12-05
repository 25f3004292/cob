/**
 * Instant answers from Cobble's own data, with no AI call: who has which
 * role, who is on the team, what has been finished. They work even when no
 * AI model is available.
 */
import { shortItemName } from "./project-memory";

export type FactQuestion =
  | { topic: "role"; roles: string[]; asked: string }
  | { topic: "team" }
  | { topic: "done" }
  | { topic: "plan" };

const ROLE_WORDS: Record<string, string[]> = {
  planner: ["planner"],
  manager: ["planner"],
  lead: ["planner"],
  coder: ["coder"],
  developer: ["coder", "generator"],
  builder: ["coder", "generator"],
  generator: ["generator"],
  reviewer: ["reviewer"],
  researcher: ["researcher"],
  deployer: ["deployer"],
  debugger: ["debugger"],
};

export function parseFactQuestion(text: string): FactQuestion | null {
  const t = text
    .trim()
    .toLowerCase()
    .replace(/^(?:hey|hi|hello|ok|okay)[,!]?\s+(?:cobble[,!]?\s+)?/, "")
    .replace(/^(?:@?planner|cobble)[,:]?\s+/, "")
    .replace(/^(?:can you |could you )?(?:tell me |show me )?/, "")
    .replace(/[?.!]+$/, "")
    .trim();
  const role = /^who(?:'s| is| are)\s+(?:the\s+|our\s+|my\s+)?(planner|manager|lead|coder|developer|builder|generator|reviewer|researcher|deployer|debugger)s?(?:\s+(?:right now|now|today))?$/.exec(t);
  if (role) return { topic: "role", roles: ROLE_WORDS[role[1]!]!, asked: role[1]! };
  if (
    /^(?:who(?:'s| is| are)\s+(?:on|in)\s+(?:the|my|our)\s+team|who are the agents|which agents (?:do we have|are on the team|are there)|(?:list|show)?\s*(?:the\s+)?team members|who is on the team|team roster|roles)$/.test(t)
  )
    return { topic: "team" };
  // Only questions: "add dark mode to the build plan" is work for Cobble.
  const asks =
    t.length <= 200 &&
    (/\?\s*$/.test(text) || /^(?:what|which|show|list|give|tell|where|so what|and what|ok what|okay what)\b/.test(t));
  if (
    asks &&
    /(?:\bbuild plan\b|\broad ?map\b|\bwhat(?:'s| is| are)? (?:left|remaining|pending|next|still to do)\b|\bwhat(?: features)? (?:are|is)? ?(?:you |we |the team )?(?:working on|building|going to (?:work on|build|add)|adding)(?: next| now| right now)?\b|\bwhat will you (?:build|work on|add)\b|\bfeatures? (?:are |is )?(?:left|remaining|pending|not (?:yet )?(?:done|completed|finished))\b|\bnot (?:yet )?(?:done|completed|finished) (?:from|in) (?:the|our) (?:build )?plan\b|\bwhat(?:'s| is) (?:the )?plan\b)/.test(
      t,
    )
  )
    return { topic: "plan" };
  if (
    /^(?:what(?:'s| is| have we| did we| has been)\s+(?:done|finished|completed|built)(?:\s+so far)?|what did we (?:finish|complete|build)(?:\s+(?:today|so far|this week|recently))?|what is done|what's been done)$/.test(t)
  )
    return { topic: "done" };
  return null;
}

const AGENT: Record<string, string> = {
  codex: "Codex",
  claude: "Claude",
  gemini: "Gemini",
  free: "the local model",
  "claude-api": "the Claude API",
  teammate: "a teammate's agent",
};
const agentName = (agent: string) => AGENT[agent] ?? agent;

export interface PlanFacts {
  running: { label: string }[];
  next: { label: string }[];
  attention: { label: string; note?: string }[];
  done: { label: string }[];
}
export interface FactData {
  /** The build plan from the backlog (what runs, what is next). */
  plan?: PlanFacts;
  members: { name: string; role: string; agent: string; backup?: string | null }[];
  /** Finished backlog items (full lines without the "- [x]"), oldest first. */
  doneItems: string[];
  /** Runs that finished recently: goal and finish time. */
  doneRuns: { goal: string; updatedAt: string }[];
}

export function factAnswer(q: FactQuestion, data: FactData): string {
  if (q.topic === "role") {
    const people = data.members.filter((m) => q.roles.includes(m.role));
    if (!people.length)
      return `Nobody has the ${q.asked} role yet. Give it to an agent with, for example, “make claude the ${q.roles[0]}”.`;
    return people
      .map(
        (m) =>
          `${m.role[0]!.toUpperCase()}${m.role.slice(1)}: ${m.name}, ${agentName(m.agent)}${m.backup ? ` (backup: ${agentName(m.backup)})` : ""}.`,
      )
      .join("\n");
  }
  if (q.topic === "team") {
    if (!data.members.length) return "No agents are on the team yet.";
    return [
      `${data.members.length} agent${data.members.length === 1 ? "" : "s"} on the team:`,
      ...data.members.map((m) => `- ${m.name}: ${m.role}, ${agentName(m.agent)}${m.backup ? ` (backup: ${agentName(m.backup)})` : ""}`),
    ].join("\n");
  }
  if (q.topic === "plan") {
    const p = data.plan;
    if (!p || (!p.running.length && !p.next.length && !p.attention.length))
      return `Everything in the build plan is done${p?.done.length ? ` (${p.done.length} items)` : ""}. Tell me what to build next, or say \u201cauto mode on\u201d and the team keeps improving the product by itself.`;
    return [
      p.running.length
        ? `Working on now: ${p.running.map((i) => i.label).join("; ")}.`
        : "Nothing is being built this minute.",
      ...(p.next.length
        ? [`Next in the build plan (${p.next.length}): ${p.next.slice(0, 8).map((i, n) => `${n + 1}. ${i.label}`).join("  ")}${p.next.length > 8 ? `  \u2026and ${p.next.length - 8} more` : ""}.`]
        : []),
      ...(p.attention.length
        ? [`Needs attention: ${p.attention.map((i) => (i.note ? `${i.label} (${i.note})` : i.label)).join("; ")}.`]
        : []),
      `Done so far: ${p.done.length} item${p.done.length === 1 ? "" : "s"}.`,
    ].join("\n");
  }
  const items = data.doneItems.slice(-8).map(shortItemName).reverse();
  const runs = data.doneRuns
    .slice(0, 5)
    .map((r) => `${r.goal.split(/\r?\n/)[0]!.replace(/^Backlog item:\s*/, "").slice(0, 90)} (${r.updatedAt.slice(0, 10)})`);
  if (!items.length && !runs.length) return "Nothing has been finished yet.";
  return [
    ...(items.length ? [`Finished (newest first): ${items.join("; ")}.`] : []),
    ...(runs.length ? [`Recent finished runs: ${runs.join("; ")}.`] : []),
    `${data.doneItems.length} item${data.doneItems.length === 1 ? "" : "s"} done in total.`,
  ].join("\n");
}
