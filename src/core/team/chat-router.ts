/**
 * The cheapest way to answer each Your chat message well:
 * - "status": a short question about planned work ("is the Pebble fix
 *   done?") is answered from the work record at once, with no AI call.
 * - "light": small talk ("thanks!", "good night") gets a short prompt
 *   without the project context, so it costs a fraction of a full answer.
 * - "full": everything else gets the full prompt with the project context.
 * Repeated questions within a few minutes, with nothing changed, come from
 * a cache.
 */
import { findSameWork, type MessageKind, type WorkCandidate, type WorkMatch } from "./triage";

export type ChatRoute = "status" | "light" | "full";

const STATUS =
  /\b(done|fixed|finished|ready|working on|work on|status|progress|started|start|eta|update on|happening|where (are|is)|when (will|are|is|do)|how long|still|yet|any news|coming)\b/i;

/** Whether a message asks where some work stands. */
export function asksAboutStatus(text: string): boolean {
  return STATUS.test(text) && (/\?\s*$/.test(text.trim()) || /^(is|are|did|has|have|when|where|what|how|any)\b/i.test(text.trim()));
}

/** A message split into its parts, so "fix X and Y" can match two items. */
export function clauses(text: string): string[] {
  const parts = text
    .split(/[.?!\n;]+|\b(?:and also|also|and|plus|as well as)\b|,/i)
    .map((p) => p.trim())
    .filter((p) => p.split(/\s+/).length >= 2);
  return [...new Set([text.trim(), ...parts])];
}

/** The planned or running work a message is about (up to 3, best first). */
export function matchWork(text: string, candidates: readonly WorkCandidate[]): WorkMatch[] {
  const found = new Map<string, WorkMatch>();
  for (const part of clauses(text)) {
    const match = findSameWork(part, candidates);
    if (match && (!found.has(match.key) || found.get(match.key)!.score < match.score))
      found.set(match.key, match);
  }
  return [...found.values()].sort((a, b) => b.score - a.score).slice(0, 3);
}

/** Which route a message takes. */
export function routeMessage(
  text: string,
  kind: MessageKind,
  matches: readonly WorkMatch[],
): ChatRoute {
  const clean = text.trim();
  if (kind === "chat" && clean.length <= 60) return "light";
  // Only a short, single question about known work skips the AI: anything
  // longer may ask something else too.
  if (
    matches.length &&
    kind !== "bug" &&
    asksAboutStatus(clean) &&
    clean.length <= 140 &&
    clean.split(/[.?!]\s+\S/).length === 1
  )
    return "status";
  return "full";
}

/** Recent answers to the same question while nothing changed. */
export class AnswerCache {
  private readonly entries = new Map<string, { at: number; text: string }>();
  constructor(
    private readonly ttlMs = 10 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}
  static key(question: string, fingerprint: string): string {
    return `${question.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()}\n${fingerprint}`;
  }
  get(key: string): string | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (this.now() - hit.at > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return hit.text;
  }
  set(key: string, text: string): void {
    if (this.entries.size >= 200) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { at: this.now(), text });
  }
}
