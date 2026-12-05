/**
 * Stage scenarios: a flow described once in `.cobble/stage.json` and checked
 * on every stage run, by a plain runner (no AI).
 *
 * {
 *   "scenarios": [
 *     { "name": "Sign up", "steps": [
 *       { "visit": "/signup" },
 *       { "type": { "selector": "#email", "text": "a@example.com" } },
 *       { "click": "button[type=submit]" },
 *       { "waitForText": "Welcome", "timeoutMs": 5000 },
 *       { "expectText": "Welcome" },
 *       { "expectStatus": 200 }
 *     ] }
 *   ]
 * }
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PageDriver } from "./driver";

export type ScenarioStep =
  | { visit: string }
  | { click: string }
  | { type: { selector: string; text: string } }
  | { waitForText: string; timeoutMs?: number }
  | { expectText: string }
  | { expectStatus: number };

export interface Scenario {
  name: string;
  steps: ScenarioStep[];
}

export interface ScenarioResult {
  name: string;
  passed: boolean;
  /** The failing step, 1-based, and what it was. */
  failedStep?: { number: number; step: string; reason: string };
  screenshot?: string;
  ms: number;
}

const STEP_KEYS = ["visit", "click", "type", "waitForText", "expectText", "expectStatus"] as const;

export function describeStep(step: ScenarioStep): string {
  if ("visit" in step) return `visit ${step.visit}`;
  if ("click" in step) return `click ${step.click}`;
  if ("type" in step) return `type into ${step.type.selector}`;
  if ("waitForText" in step) return `wait for “${step.waitForText}”`;
  if ("expectText" in step) return `expect “${step.expectText}”`;
  return `expect status ${step.expectStatus}`;
}

function stepError(scenario: string, n: number, why: string): Error {
  return new Error(`Scenario “${scenario}”, step ${n}: ${why}`);
}

/** Checks a steps file; unknown steps and wrong shapes are refused with where they are. */
export function parseScenarios(raw: unknown): Scenario[] {
  const list = (raw as { scenarios?: unknown })?.scenarios;
  if (!Array.isArray(list)) throw new Error('The stage file needs a "scenarios" list.');
  if (list.length > 50) throw new Error("At most 50 scenarios.");
  return list.map((s, i) => {
    const name = typeof (s as { name?: unknown })?.name === "string" && (s as { name: string }).name.trim() ? (s as { name: string }).name.trim().slice(0, 100) : `Scenario ${i + 1}`;
    const steps = (s as { steps?: unknown })?.steps;
    if (!Array.isArray(steps) || !steps.length) throw new Error(`Scenario “${name}” has no steps.`);
    if (steps.length > 100) throw new Error(`Scenario “${name}” has more than 100 steps.`);
    return {
      name,
      steps: steps.map((step, j) => {
        const n = j + 1;
        if (!step || typeof step !== "object" || Array.isArray(step)) throw stepError(name, n, "each step is an object like { \"visit\": \"/\" }");
        const keys = Object.keys(step).filter((k) => k !== "timeoutMs");
        if (keys.length !== 1 || !(STEP_KEYS as readonly string[]).includes(keys[0]!))
          throw stepError(name, n, `unknown step “${keys.join(", ")}”; use one of ${STEP_KEYS.join(", ")}`);
        const value = (step as Record<string, unknown>)[keys[0]!];
        const key = keys[0] as (typeof STEP_KEYS)[number];
        if (key === "type") {
          const t = value as { selector?: unknown; text?: unknown };
          if (typeof t?.selector !== "string" || typeof t?.text !== "string") throw stepError(name, n, "type needs { selector, text }");
          return { type: { selector: t.selector, text: t.text } };
        }
        if (key === "expectStatus") {
          if (typeof value !== "number" || !Number.isInteger(value) || value < 100 || value > 599) throw stepError(name, n, "expectStatus needs a status code");
          return { expectStatus: value };
        }
        if (typeof value !== "string" || !value.trim()) throw stepError(name, n, `${key} needs text`);
        if (key === "waitForText") {
          const timeoutMs = (step as { timeoutMs?: unknown }).timeoutMs;
          return { waitForText: value, ...(typeof timeoutMs === "number" && timeoutMs > 0 ? { timeoutMs: Math.min(timeoutMs, 60_000) } : {}) };
        }
        return { [key]: value } as ScenarioStep;
      }),
    };
  });
}

export function scenarioFile(workspace: string): string {
  return join(workspace, ".cobble", "stage.json");
}

/** The project's scenarios, or none when it has no steps file. */
export function loadScenarios(workspace: string): Scenario[] {
  const file = scenarioFile(workspace);
  if (!existsSync(file)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(".cobble/stage.json is not valid JSON.");
  }
  return parseScenarios(raw);
}

export async function runScenario(
  scenario: Scenario,
  options: { baseUrl: string; driver: PageDriver; shotsDir?: string; now?: () => number },
): Promise<ScenarioResult> {
  const now = options.now ?? Date.now;
  const started = now();
  let status = 0;
  for (const [i, step] of scenario.steps.entries()) {
    try {
      if ("visit" in step) status = (await options.driver.open(new URL(step.visit, options.baseUrl).href)).status;
      else if ("click" in step) await options.driver.click(step.click);
      else if ("type" in step) await options.driver.type(step.type.selector, step.type.text);
      else if ("expectStatus" in step) {
        if (status !== step.expectStatus) throw new Error(`the page answered ${status}`);
      } else if ("expectText" in step) {
        if (!(await options.driver.text()).includes(step.expectText)) throw new Error("the text is not on the page");
      } else {
        const end = now() + (step.timeoutMs ?? 5_000);
        for (;;) {
          if ((await options.driver.text()).includes(step.waitForText)) break;
          if (now() >= end) throw new Error(`it did not appear within ${Math.round((step.timeoutMs ?? 5_000) / 1000)} s`);
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    } catch (error) {
      let screenshot: string | undefined;
      if (options.shotsDir) {
        mkdirSync(options.shotsDir, { recursive: true });
        const file = join(options.shotsDir, `${scenario.name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60)}-step${i + 1}.png`);
        if (await options.driver.screenshot(file).catch(() => false)) screenshot = file;
      }
      return {
        name: scenario.name,
        passed: false,
        failedStep: { number: i + 1, step: describeStep(step), reason: String(error instanceof Error ? error.message : error).slice(0, 200) },
        ...(screenshot ? { screenshot } : {}),
        ms: now() - started,
      };
    }
  }
  return { name: scenario.name, passed: true, ms: now() - started };
}

export function scenarioFailure(r: ScenarioResult): string {
  return `Scenario “${r.name}” failed at step ${r.failedStep!.number} (${r.failedStep!.step}): ${r.failedStep!.reason}`;
}
