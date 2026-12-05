import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PageDriver, PageVisit } from "../src/core/stage/driver";
import { loadScenarios, parseScenarios, runScenario, scenarioFailure } from "../src/core/stage/scenarios";

/** A tiny in-memory app: a sign-up form that greets you after submitting. */
class FakeApp implements PageDriver {
  page = "";
  email = "";
  async open(url: string): Promise<PageVisit> {
    const path = new URL(url).pathname;
    this.page = path === "/signup" ? "Sign up" : path === "/" ? "Home" : "";
    return { url, status: this.page ? 200 : 404, loadMs: 5, consoleErrors: [], links: [], html: this.page };
  }
  async text() {
    return this.page;
  }
  async click(selector: string) {
    if (selector !== "button") throw new Error(`nothing matches ${selector}`);
    setTimeout(() => (this.page = `Welcome ${this.email}`), 120);
  }
  async type(selector: string, text: string) {
    if (selector !== "#email") throw new Error(`nothing matches ${selector}`);
    this.email = text;
  }
  async screenshot(file: string) {
    writeFileSync(file, "png");
    return true;
  }
  async close() {}
}

const signUp = {
  scenarios: [
    {
      name: "Sign up",
      steps: [{ visit: "/signup" }, { expectStatus: 200 }, { type: { selector: "#email", text: "a@example.com" } }, { click: "button" }, { waitForText: "Welcome", timeoutMs: 2000 }, { expectText: "Welcome a@example.com" }],
    },
  ],
};

test("a scenario that passes", async () => {
  const [scenario] = parseScenarios(signUp);
  const result = await runScenario(scenario!, { baseUrl: "http://127.0.0.1:1", driver: new FakeApp() });
  assert.equal(result.passed, true);
  assert.equal(result.failedStep, undefined);
});

test("a scenario that fails names the step and saves a screenshot", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-scenarios-"));
  try {
    const [scenario] = parseScenarios({ scenarios: [{ name: "Checkout", steps: [{ visit: "/" }, { click: "#buy" }] }] });
    const result = await runScenario(scenario!, { baseUrl: "http://127.0.0.1:1", driver: new FakeApp(), shotsDir: root });
    assert.equal(result.passed, false);
    assert.deepEqual(result.failedStep, { number: 2, step: "click #buy", reason: "nothing matches #buy" });
    assert.ok(result.screenshot && existsSync(result.screenshot));
    assert.equal(scenarioFailure(result), "Scenario “Checkout” failed at step 2 (click #buy): nothing matches #buy");
    const [slow] = parseScenarios({ scenarios: [{ name: "Wait", steps: [{ visit: "/" }, { waitForText: "Never", timeoutMs: 200 }] }] });
    assert.match((await runScenario(slow!, { baseUrl: "http://x", driver: new FakeApp() })).failedStep!.reason, /did not appear within 0 s/);
    const [status] = parseScenarios({ scenarios: [{ name: "Gone", steps: [{ visit: "/old" }, { expectStatus: 200 }] }] });
    assert.equal((await runScenario(status!, { baseUrl: "http://x", driver: new FakeApp() })).failedStep!.reason, "the page answered 404");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unknown step is refused with where it is", () => {
  assert.throws(() => parseScenarios({ scenarios: [{ name: "Bad", steps: [{ visit: "/" }, { hover: "#menu" }] }] }), /Scenario “Bad”, step 2: unknown step “hover”/);
  assert.throws(() => parseScenarios({ scenarios: [{ name: "Two", steps: [{ visit: "/", click: "a" }] }] }), /step 1: unknown step/);
  assert.throws(() => parseScenarios({ scenarios: [{ name: "Type", steps: [{ type: "#email" }] }] }), /type needs \{ selector, text \}/);
  assert.throws(() => parseScenarios({ steps: [] }), /needs a "scenarios" list/);
});

test("scenarios are read from .cobble/stage.json", () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-scenarios-"));
  try {
    assert.deepEqual(loadScenarios(root), [], "no file: no scenarios");
    mkdirSync(join(root, ".cobble"));
    writeFileSync(join(root, ".cobble", "stage.json"), JSON.stringify(signUp));
    assert.equal(loadScenarios(root)[0]!.steps.length, 6);
    writeFileSync(join(root, ".cobble", "stage.json"), "{ not json");
    assert.throws(() => loadScenarios(root), /not valid JSON/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
