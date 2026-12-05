/**
 * Agent health: one place showing each agent (installed, signed in, its
 * usage and limits, its last error and the roles it has) with one-click fixes.
 */

export type HealthAgent = "claude" | "codex" | "gemini" | "claude-api" | "free";

export const HEALTH_AGENTS: readonly HealthAgent[] = ["claude", "codex", "gemini", "claude-api", "free"];
export const HEALTH_NAMES: Record<HealthAgent, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  "claude-api": "Claude API",
  free: "Local model",
};

export type HealthFix =
  | { kind: "sign-in"; agent: HealthAgent; label: string }
  | { kind: "use-fallback"; agent: HealthAgent; to: HealthAgent; label: string }
  | { kind: "install"; agent: HealthAgent; label: string };

export interface AgentHealthRow {
  agent: HealthAgent;
  name: string;
  installed: boolean;
  /** undefined when the agent's sign-in cannot be checked. */
  signedIn?: boolean;
  usagePercent: number;
  atLimit: boolean;
  resetsAt?: string;
  lastError?: string;
  roles: string[];
  state: "ready" | "signed-out" | "at-limit" | "not-installed" | "error";
  summary: string;
  fixes: HealthFix[];
}

export interface AgentHealthInput {
  installed: Partial<Record<HealthAgent, boolean>>;
  signedOut: ReadonlySet<string>;
  usage: Partial<Record<HealthAgent, { percent: number; stopped: boolean; resetsAt?: string }>>;
  roles: Record<string, string | undefined>;
  lastErrors: Partial<Record<HealthAgent, string>>;
  fallback?: string;
  now?: number;
}

const SIGN_IN: readonly HealthAgent[] = ["claude", "codex", "gemini"];

function time(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function agentHealth(input: AgentHealthInput): AgentHealthRow[] {
  const usable = (a: HealthAgent) => input.installed[a] === true && !input.signedOut.has(a) && !input.usage[a]?.stopped;
  return HEALTH_AGENTS.map((agent) => {
    const installed = input.installed[agent] === true;
    const signedIn = SIGN_IN.includes(agent) && installed ? !input.signedOut.has(agent) : undefined;
    const usage = input.usage[agent] ?? { percent: 0, stopped: false };
    const roles = Object.entries(input.roles)
      .filter(([, a]) => a === agent)
      .map(([r]) => r);
    const lastError = input.lastErrors[agent]?.slice(0, 240);
    const state: AgentHealthRow["state"] = !installed
      ? "not-installed"
      : signedIn === false
        ? "signed-out"
        : usage.stopped
          ? "at-limit"
          : lastError
            ? "error"
            : "ready";
    const fixes: HealthFix[] = [];
    const name = HEALTH_NAMES[agent];
    if (state === "signed-out") fixes.push({ kind: "sign-in", agent, label: `Sign in to ${name}` });
    if (state === "not-installed" && SIGN_IN.includes(agent)) fixes.push({ kind: "install", agent, label: `How to install ${name}` });
    if ((state === "signed-out" || state === "at-limit" || state === "not-installed") && roles.length) {
      const to = ([input.fallback, "codex", "claude", "gemini", "claude-api", "free"] as (string | undefined)[]).find(
        (a): a is HealthAgent => !!a && a !== agent && (HEALTH_AGENTS as readonly string[]).includes(a) && usable(a as HealthAgent),
      );
      if (to) fixes.push({ kind: "use-fallback", agent, to, label: `Give its roles to ${HEALTH_NAMES[to]}` });
    }
    const summary =
      state === "not-installed"
        ? "Not installed."
        : state === "signed-out"
          ? "Signed out: it cannot take work until you sign in."
          : state === "at-limit"
            ? `At its usage limit${usage.resetsAt ? `; resets at ${time(usage.resetsAt)}` : ""}.`
            : state === "error"
              ? `Ready; its last task failed: ${lastError}`
              : `Ready${roles.length ? "" : " (no role yet)"}.`;
    return {
      agent,
      name,
      installed,
      ...(signedIn !== undefined ? { signedIn } : {}),
      usagePercent: Math.max(0, Math.round(usage.percent)),
      atLimit: usage.stopped,
      ...(usage.resetsAt ? { resetsAt: usage.resetsAt } : {}),
      ...(lastError ? { lastError } : {}),
      roles,
      state,
      summary,
      fixes,
    };
  });
}

export function agentHealthText(rows: readonly AgentHealthRow[]): string {
  return rows
    .filter((r) => r.installed || r.roles.length)
    .map((r) => `- ${r.name}${r.roles.length ? ` (${r.roles.join(", ")})` : ""}: ${r.summary}${r.installed && r.usagePercent ? ` Usage ${r.usagePercent}%.` : ""}`)
    .join("\n");
}
