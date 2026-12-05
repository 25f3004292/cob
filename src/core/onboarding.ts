/**
 * Onboarding for new users: the first run asks which agents they have, signs
 * them in through the side window, picks or imports a first project, and
 * starts a tiny demo plan, in under five minutes.
 */

export type OnboardingStepId = "agents" | "sign-in" | "project" | "demo";

export interface OnboardingStep {
  id: OnboardingStepId;
  title: string;
  done: boolean;
  detail: string;
}

export interface OnboardingAgent {
  agent: string;
  name: string;
  installed: boolean;
  signedIn?: boolean;
}

export interface OnboardingView {
  /** Whether the guide should show (a new user who has not finished or skipped it). */
  needed: boolean;
  steps: OnboardingStep[];
  /** The first step not done yet. */
  current: OnboardingStepId | "done";
  agents: OnboardingAgent[];
}

/** A tiny plan that shows the whole flow on the user's own project without touching its code. */
export const DEMO_PLAN_GOAL = "Getting started with Cobble";
export const DEMO_PLAN_ITEMS = [
  "Add a short “Working with Cobble” section to the README that says how to ask the team for work in Your chat -- done when: README.md has the section and nothing else changed",
];

const CODING_AGENTS = new Set(["claude", "codex", "gemini"]);

export function onboardingView(input: {
  agents: OnboardingAgent[];
  hasProject: boolean;
  demoStarted: boolean;
  finished: boolean;
}): OnboardingView {
  const coding = input.agents.filter((a) => CODING_AGENTS.has(a.agent));
  const installed = coding.filter((a) => a.installed);
  const ready = installed.filter((a) => a.signedIn !== false);
  const steps: OnboardingStep[] = [
    {
      id: "agents",
      title: "Your coding agents",
      done: installed.length > 0,
      detail: installed.length
        ? `Found ${installed.map((a) => a.name).join(", ")}.`
        : "Cobble works with the Claude Code, Codex or Gemini command-line tools. Install one, then press Check again.",
    },
    {
      id: "sign-in",
      title: "Sign in",
      done: ready.length > 0,
      detail: ready.length
        ? `${ready.map((a) => a.name).join(", ")} ${ready.length === 1 ? "is" : "are"} signed in.`
        : installed.length
          ? "Sign in to at least one agent. Its own sign-in page opens beside Cobble; your password never passes through Cobble."
          : "Install an agent first.",
    },
    {
      id: "project",
      title: "Your first project",
      done: input.hasProject,
      detail: input.hasProject ? "Your project is set up." : "Start a new project or open one you already have (a folder or a GitHub link).",
    },
    {
      id: "demo",
      title: "A tiny demo plan",
      done: input.demoStarted,
      detail: input.demoStarted
        ? "The team is working on the demo plan. Watch it in Your chat."
        : "One small plan item, so you can watch the team plan, build, check and merge it.",
    },
  ];
  const current = steps.find((s) => !s.done)?.id ?? "done";
  return { needed: !input.finished && current !== "done", steps, current, agents: coding };
}
