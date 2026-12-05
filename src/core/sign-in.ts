/**
 * Sign in from Cobble: starts an agent's own sign-in command, takes the exact
 * sign-in link it prints, and reports when the agent is signed in. Cobble
 * never sees a password or a token: the provider's page handles those, and
 * the agent's CLI keeps its own login.
 *
 * Only the provider's own sign-in hosts may open in the side window.
 */
import { spawn, type ChildProcess } from "node:child_process";
export { signInAgentIn } from "../shared/sign-in-text";

export type SignInAgent = "claude" | "codex" | "gemini";

export const SIGN_IN_AGENTS: readonly SignInAgent[] = ["claude", "codex", "gemini"];

/** The command each agent uses to sign in. */
export const SIGN_IN_COMMANDS: Record<SignInAgent, { command: string; args: string[] }> = {
  claude: { command: "claude", args: ["auth", "login"] },
  codex: { command: "codex", args: ["login"] },
  gemini: { command: "gemini", args: [] },
};

/** Hosts each provider signs in on (a host matches itself and its subdomains). */
export const SIGN_IN_HOSTS: Record<SignInAgent, readonly string[]> = {
  claude: ["claude.ai", "claude.com", "anthropic.com", "accounts.google.com"],
  codex: ["openai.com", "chatgpt.com", "accounts.google.com", "login.microsoftonline.com", "login.live.com", "appleid.apple.com"],
  gemini: ["accounts.google.com", "google.com", "gstatic.com"],
};

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

export function hostAllowed(agent: SignInAgent, url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") {
    // The CLI's own callback on this PC finishes the sign-in.
    return parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
  }
  const host = parsed.hostname.toLowerCase();
  return SIGN_IN_HOSTS[agent].some((h) => host === h || host.endsWith(`.${h}`));
}

/** The sign-in link in an agent's output: the first https link on an allowed host. */
export function signInUrl(agent: SignInAgent, output: string): string | undefined {
  const text = output.replace(ANSI, "");
  for (const match of text.matchAll(/https:\/\/[^\s"'<>`]+/g)) {
    const url = match[0].replace(/[).,;\]]+$/, "");
    if (hostAllowed(agent, url)) return url;
  }
  return undefined;
}

export interface SignInSession {
  agent: SignInAgent;
  /** The exact sign-in link the agent printed. */
  url: string;
  /** Resolves true once the agent reports it is signed in. */
  done: Promise<boolean>;
  cancel(): void;
}

export interface SignInOptions {
  /** How long to wait for the link (default 30 s). */
  linkTimeoutMs?: number;
  /** How long the whole sign-in may take (default 15 min). */
  timeoutMs?: number;
  spawn?: (command: string, args: string[]) => ChildProcess;
}

/**
 * Starts an agent's sign-in and resolves with its link. The command's own
 * browser opening is turned off so the link opens in Cobble's side window.
 */
export function startSignIn(agent: SignInAgent, options: SignInOptions = {}): Promise<SignInSession> {
  const { command, args } = SIGN_IN_COMMANDS[agent];
  const child =
    options.spawn?.(command, args) ??
    spawn(command, args, {
      shell: process.platform === "win32",
      windowsHide: true,
      env: { ...process.env, BROWSER: process.platform === "win32" ? "echo" : "true", NO_BROWSER: "1", CI: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
  return new Promise((resolve, reject) => {
    let output = "";
    let found = false;
    let finished = false;
    let resolveDone: (ok: boolean) => void = () => undefined;
    const done = new Promise<boolean>((r) => (resolveDone = r));
    const stop = () => {
      if (child.exitCode === null && !child.killed) child.kill();
    };
    const overall = setTimeout(() => {
      stop();
      resolveDone(false);
    }, options.timeoutMs ?? 15 * 60_000);
    overall.unref?.();
    const linkTimer = setTimeout(() => {
      if (found) return;
      stop();
      reject(new Error(`${agent} did not print a sign-in link.${output.trim() ? ` It said: ${output.replace(ANSI, "").trim().slice(-300)}` : ""}`));
    }, options.linkTimeoutMs ?? 30_000);
    linkTimer.unref?.();
    const read = (chunk: Buffer | string) => {
      output = (output + chunk.toString()).slice(-20_000);
      if (found) return;
      const url = signInUrl(agent, output);
      if (!url) return;
      found = true;
      clearTimeout(linkTimer);
      resolve({ agent, url, done, cancel: () => { stop(); resolveDone(false); } });
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.on("error", (error) => {
      clearTimeout(linkTimer);
      clearTimeout(overall);
      if (!found) reject(new Error(`${agent} could not start its sign-in: ${error.message}`));
      resolveDone(false);
    });
    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(linkTimer);
      clearTimeout(overall);
      if (!found) reject(new Error(`${agent} ended its sign-in without a link.${output.trim() ? ` It said: ${output.replace(ANSI, "").trim().slice(-300)}` : ""}`));
      resolveDone(code === 0 && !/error|failed/i.test(output.slice(-400)));
    });
  });
}

/** The side window's layout: open or closed, its width, expanded to full size. */
export interface SignInPanelState {
  open: boolean;
  expanded: boolean;
  width: number;
  agent?: SignInAgent;
  url?: string;
}

export const SIGN_IN_PANEL_MIN = 360;

export function signInPanelBounds(state: SignInPanelState, window: { width: number; height: number }, top = 0) {
  if (!state.open) return null;
  const width = state.expanded ? window.width : Math.max(SIGN_IN_PANEL_MIN, Math.min(state.width, window.width - 240));
  return { x: window.width - width, y: top, width, height: Math.max(0, window.height - top) };
}

export function signInPanelAction(
  state: SignInPanelState,
  action: { kind: "open"; agent: SignInAgent; url: string } | { kind: "close" } | { kind: "expand" } | { kind: "restore" } | { kind: "resize"; width: number },
): SignInPanelState {
  switch (action.kind) {
    case "open":
      if (!hostAllowed(action.agent, action.url)) throw new Error("Only the provider's own sign-in page can open here.");
      return { ...state, open: true, agent: action.agent, url: action.url };
    case "close":
      return { open: false, expanded: false, width: state.width };
    case "expand":
      return { ...state, expanded: true };
    case "restore":
      return { ...state, expanded: false };
    case "resize":
      return { ...state, expanded: false, width: Math.max(SIGN_IN_PANEL_MIN, Math.round(action.width)) };
  }
}
