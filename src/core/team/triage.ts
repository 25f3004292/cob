/**
 * Sorting a Your chat message when it arrives: is it a bug, a feature, a
 * change to work in progress, a question or just chat, and does it repeat
 * something already planned, being built or done?
 *
 * Rules decide first (instant, free). Only when they cannot tell, an optional
 * small local model (the Ollama helper) is asked for one word.
 */
import { stem } from "./project-memory";

export type MessageKind = "bug" | "feature" | "change" | "question" | "chat";
export interface Triage {
  kind: MessageKind;
  /** "rules" or "local model". */
  by: "rules" | "local model";
}

const BUG =
  /\b(bugs?|broken|not working|doesn'?t work|does not work|isn'?t working|stopped working|no longer|crash(es|ed|ing)?|errors?|fails?|failing|failed|wrong|stuck|freez(es|ing)|glitch|issue|problem|can'?t|cannot|unable|nothing happens|not (showing|opening|loading|saving|clearing|disappearing|closing|scrolling)|won'?t|keeps? (jumping|scrolling|showing)|stays|remains|still there|takes? (too long|\d+)|fix)\b/i;
const FEATURE =
  /\b(add|adding|i want|i'?d like|we need|it should|should (have|be able)|would be (nice|great|good)|feature|make it|let me|allow|support|build|create|implement|make|change|new (button|page|option|view|mode))\b/i;
const QUESTION_START =
  /^(what|why|how|when|where|who|which|is|are|was|were|do|does|did|can|could|will|would|should|have|has|any)\b/i;
const CHAT =
  /^(hi|hii+|hello|hey|yo|thanks|thank you|thx|ty|ok|okay|k|cool|nice|great|awesome|good (morning|night|evening|afternoon)|gn|bye|see you|lol|haha|sure|alright|fine)\b[\s!.,:)]*(cobble|there|bro|man|all)?[\s!.,:)]*$/i;

/** Rules only: what kind of message this is, or null when unsure. */
export function triageByRules(text: string): MessageKind | null {
  const clean = text.trim();
  if (!clean) return "chat";
  if (CHAT.test(clean)) return "chat";
  const asks = clean.endsWith("?") || QUESTION_START.test(clean);
  const bug = BUG.test(clean);
  const feature = FEATURE.test(clean);
  // "why is X broken?" is a bug report; "can you add Y?" is a feature.
  if (bug) return "bug";
  if (feature) return "feature";
  if (asks) return "question";
  return null;
}

export type TriageModel = (text: string) => Promise<string>;

/** Sorts a message: rules first; the local model only when rules cannot tell. */
export async function triageMessage(text: string, model?: TriageModel): Promise<Triage> {
  const ruled = triageByRules(text);
  if (ruled) return { kind: ruled, by: "rules" };
  if (model) {
    try {
      // The local model gets 4 seconds; the answer never waits longer for it.
      const answer = await Promise.race([
        model(text),
        new Promise<string>((resolve) => setTimeout(() => resolve(""), 4_000).unref?.()),
      ]);
      const word = answer.trim().toLowerCase().replace(/[^a-z]/g, "");
      if (["bug", "feature", "change", "question", "chat"].includes(word))
        return { kind: word as MessageKind, by: "local model" };
    } catch {
      /* The local model is optional. */
    }
  }
  return { kind: "change", by: "rules" };
}

const STOP = new Set(
  "the a an and or but to of in on at for with from by is are was were be been it its this that these those i you we they he she me my our your can could should would will just also then so if when there here not no yes please hey cobble claude codex team app make get got have has had do does did want need like any some all more very really thing things fix fixed fixes fixing issue issues bug bugs problem problems going still right now done add added work working option options feature features please able time".split(
    " ",
  ),
);
/** The words that carry meaning, stemmed. */
export function keyWords(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
      .filter((w) => !STOP.has(w))
      .map((w) => stem(w)),
  );
}

export interface WorkCandidate {
  /** What it is: a plan item id or a task key. */
  key: string;
  text: string;
  /** Plan item state or task state, for the answer. */
  state: string;
  /** Set when a run is building it right now. */
  runId?: string;
}
export interface WorkMatch extends WorkCandidate {
  score: number;
}

/**
 * The name of a piece of work: the part before its "done when" and, for a
 * long item, the part before its first colon ("Clean data export: ...").
 */
export function workTitle(text: string): string {
  const head = text.split(/ — done when:/)[0]!.replace(/^\(.*?\)\s*/, "");
  const colon = head.indexOf(": ");
  const title = colon > 0 && keyWords(head.slice(0, colon)).size >= 2 ? head.slice(0, colon) : head;
  return title.slice(0, 160);
}

/**
 * The planned, running or finished work a message most likely repeats.
 * Score: shared meaningful words over the geometric mean of both sides
 * (0 to 1), comparing with the work's name only; a match needs at least two
 * shared words and a score of 0.4.
 */
export function findSameWork(
  text: string,
  candidates: readonly WorkCandidate[],
  threshold = 0.4,
  /** Compare whole texts instead of the work's name (for lessons). */
  whole = false,
): WorkMatch | undefined {
  const words = keyWords(text);
  if (words.size < 2) return undefined;
  let best: WorkMatch | undefined;
  let bestShared = 0;
  for (const candidate of candidates) {
    const other = keyWords(whole ? candidate.text : workTitle(candidate.text));
    if (!other.size) continue;
    let shared = 0;
    for (const w of words) if (other.has(w)) shared++;
    const score = shared / Math.sqrt(words.size * other.size);
    // Ties go to the candidate sharing more words.
    if (shared >= 2 && score >= threshold && (!best || score > best.score || (score === best.score && shared > bestShared))) {
      best = { ...candidate, score };
      bestShared = shared;
    }
  }
  return best;
}
