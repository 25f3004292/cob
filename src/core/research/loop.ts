/**
 * Continuous research: while "keep researching" is on, the researcher works
 * through the topic queue one round at a time, next to the team's building.
 * A round answers one topic with cited findings (sources and confidence),
 * may suggest improvements and new topics, and says when it found nothing
 * new. A small daily budget of rounds per project keeps the cost down.
 */
import { cleanText } from "../team/clean-data";
import type { DatabaseSync } from "node:sqlite";
import type { AgentAdapter } from "../team/adapters";
import type { TeamAgentId } from "../team/types";
import { currentFindings, queueFindingRechecks } from "./freshness";
import { findingContent, addTopic, findings as recentFindings, saveFinding, setTopicStatus, topics, type ResearchFinding, type ResearchTopic } from "./topics";

export const RESEARCH_DEFAULTS = { roundsPerDay: 6, timeoutMs: 8 * 60_000 };

export interface ParsedRound {
  findings: { text: string; sources: string[]; confidence: number }[];
  proposals: string[];
  newTopics: string[];
  nothingNew: boolean;
}

export function researchPrompt(topic: ResearchTopic, context: string): string {
  return [
    "You are the RESEARCHER of a software team coordinated by Cobble. Research ONE question for this project, read-only: you may read the code and the context below, and search the web if your tools allow it. Never edit files.",
    `Question: ${topic.question}`,
    topic.why ? `Why it matters: ${topic.why}` : "",
    "Answer with findings that each cite their sources: files with lines (src/a.ts:12), dataset rows (dataset:orders), plan items, or web links. A claim without a source is your own reasoning: leave it out or mark it as such. Give each finding a confidence from 0 to 1. Do not repeat what the earlier findings below already say.",
    "If the findings point to a worthwhile change, suggest it as a build-plan line \"- [ ] <what> — done when: <test>\" (at most 2). Add follow-up questions worth researching (at most 2). If you found nothing new, say so.",
    'End with a ```cobble-research block containing JSON: {"findings":[{"text":"...","sources":["..."],"confidence":0.7}],"proposals":["- [ ] ... — done when: ..."],"newTopics":["..."],"nothingNew":false}',
    "Project context:",
    context.slice(0, 14_000),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Reads a research reply; findings without a source are dropped. */
export function parseRound(text: string): ParsedRound {
  const block = /```cobble-research\s*\n([\s\S]*?)```/i.exec(text)?.[1];
  const empty: ParsedRound = { findings: [], proposals: [], newTopics: [], nothingNew: true };
  if (!block) return empty;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(block) as Record<string, unknown>;
  } catch {
    return empty;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
  const strings = (v: unknown, n: number, len: number) =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && !!s.trim()).map((s) => cleanText(s).trim().slice(0, len)).slice(0, n) : [];
  const found = (Array.isArray(raw.findings) ? raw.findings : [])
    .map(findingContent)
    .filter((f): f is NonNullable<typeof f> => f !== null)
    .map(({ text, sources, confidence }) => ({ text, sources, confidence }))
    .slice(0, 8);
  return {
    findings: found,
    proposals: (found.length ? strings(raw.proposals, 2, 600) : []).filter((p) => /— done when:|-- done when:|done when:/i.test(p)),
    newTopics: strings(raw.newTopics, 2, 400),
    nothingNew: raw.nothingNew === true || !found.length,
  };
}

/** Rounds used today, and whether another is allowed. */
export function budgetLeft(used: { day: string; rounds: number } | null, roundsPerDay: number, now = new Date()): { day: string; rounds: number; left: number } {
  const day = now.toISOString().slice(0, 10);
  const rounds = used?.day === day ? used.rounds : 0;
  return { day, rounds, left: Math.max(0, roundsPerDay - rounds) };
}

export interface RoundResult {
  topic: ResearchTopic;
  findings: ResearchFinding[];
  proposals: string[];
  newTopics: number;
  nothingNew: boolean;
}

/** One research round on the most important open topic; null when there is none. */
export async function researchRound(
  db: DatabaseSync,
  teamId: string,
  deps: {
    researcher: { agent: TeamAgentId; adapter: AgentAdapter };
    context: (topic: ResearchTopic) => Promise<string>;
    cwd: string;
    signal?: AbortSignal;
  },
): Promise<RoundResult | null> {
  queueFindingRechecks(db, teamId);
  const topic = topics(db, teamId).find((t) => t.status === "open");
  if (!topic) return null;
  setTopicStatus(db, topic.id, "researching");
  try {
    const earlier = currentFindings(recentFindings(db, teamId, 200)).filter((f) => f.topicId === topic.id);
    const context = `${await deps.context(topic)}${earlier.length ? `\n\nEarlier findings on this question:\n${earlier.map((f) => `- ${f.text} (confidence ${f.confidence}; sources: ${f.sources.join(", ")})`).join("\n")}` : ""}`;
    const reply = await deps.researcher.adapter.run({
      cwd: deps.cwd,
      prompt: researchPrompt(topic, context),
      readOnly: true,
      network: true,
      timeoutMs: RESEARCH_DEFAULTS.timeoutMs,
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
    if (reply.exitCode !== 0 || reply.rateLimited || reply.authRequired) {
      setTopicStatus(db, topic.id, "open");
      throw new Error(
        reply.rateLimited
          ? "the researcher is at its usage limit"
          : reply.authRequired
            ? "the researcher needs a sign-in"
            : `the researcher's turn failed (${reply.timedOut ? "it ran out of time" : `exit ${reply.exitCode}`}${reply.finalText.trim() ? `: ${reply.finalText.replace(/\s+/g, " ").trim().slice(-200)}` : ""})`,
      );
    }
    const parsed = parseRound(reply.finalText);
    const saved = parsed.findings.map((f, i) =>
      saveFinding(db, teamId, { topicId: topic.id, ...f, ...(i === 0 ? { proposals: parsed.proposals } : {}) }),
    );
    let newTopics = 0;
    for (const question of parsed.newTopics) {
      try {
        if (addTopic(db, teamId, { question, why: `Raised while researching: ${topic.question.slice(0, 120)}`, origin: "research" }).added) newTopics++;
      } catch {
        /* A follow-up that is too short is skipped. */
      }
    }
    setTopicStatus(db, topic.id, saved.length || !recentFindings(db, teamId, 200).some((f) => f.topicId === topic.id) ? "done" : "open");
    return { topic, findings: saved, proposals: parsed.proposals, newTopics, nothingNew: parsed.nothingNew };
  } catch (error) {
    if (topics(db, teamId, true).find((t) => t.id === topic.id)?.status === "researching") setTopicStatus(db, topic.id, "open");
    throw error;
  }
}
