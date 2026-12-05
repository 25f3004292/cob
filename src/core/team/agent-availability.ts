/**
 * Work never waits on an agent that cannot work. An agent whose plan or
 * account no longer allows the model it is asked for (for example Codex
 * after a paid plan ends) is set aside for a while, so its roles move to an
 * agent that can work; it is tried again later.
 */

/** Replies that mean the agent's account cannot do this work at all right now. */
const UNUSABLE = [
  /model is not supported when using \w+ with a \w+ account/i,
  /not supported when using codex with a chatgpt account/i,
  /(?:your|this) (?:plan|subscription|account) does not (?:include|support|allow)/i,
  /upgrade (?:your plan|to (?:plus|pro))/i,
  /requires? an? (?:paid|plus|pro) (?:plan|subscription)/i,
  /billing (?:is )?(?:not set up|inactive)|insufficient (?:credits|quota)/i,
];

/** How long an unusable agent is set aside before it is tried again. */
export const UNUSABLE_FOR_MS = 6 * 60 * 60_000;

export function unusableReason(text: string): string | undefined {
  for (const re of UNUSABLE) {
    const m = re.exec(text);
    if (m) return m[0].replace(/\s+/g, " ").slice(0, 140);
  }
  return undefined;
}

export interface RunRescue {
  /** How many times in a row the run was resumed for the same reason. */
  tries: number;
  reason: string;
}

/** After this many tries for the same reason, the run is parked and the team moves on. */
export const RESCUE_TRIES = 3;

/**
 * What to do with a paused run: try it again (another agent may now hold the
 * role), or park it so other work goes ahead.
 */
export function rescueDecision(previous: RunRescue | undefined, reason: string): { action: "retry" | "park"; next: RunRescue } {
  const same = previous && previous.reason === reason;
  const tries = same ? previous.tries + 1 : 1;
  return { action: tries > RESCUE_TRIES ? "park" : "retry", next: { tries, reason } };
}
