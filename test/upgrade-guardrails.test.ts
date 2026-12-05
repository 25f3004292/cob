import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_DAILY_UPGRADE_LIMIT, evaluateUpgrade, type UpgradeRisk } from "../src/core/research/upgrade-guardrails";

const ordinary = { text: "Improve the search empty state", rules: [], usedToday: 0 };

test("daily quota permits the last available upgrade and refuses the next", () => {
  assert.equal(DEFAULT_DAILY_UPGRADE_LIMIT, 3);
  for (const usedToday of [0, 1, 2]) assert.equal(evaluateUpgrade({ ...ordinary, usedToday }).kind, "allow");
  for (const usedToday of [3, 4]) assert.equal(evaluateUpgrade({ ...ordinary, usedToday }).kind, "blocked");
  assert.equal(evaluateUpgrade({ ...ordinary, dailyLimit: 1 }).kind, "allow");
  assert.equal(evaluateUpgrade({ ...ordinary, dailyLimit: 1, usedToday: 1 }).kind, "blocked");
  assert.equal(evaluateUpgrade({ ...ordinary, dailyLimit: 0 }).kind, "blocked");
  for (const usedToday of [-1, NaN, Infinity]) assert.equal(evaluateUpgrade({ ...ordinary, usedToday }).kind, "blocked");
});

test("protected literal files and directory descendants are refused with path boundaries", () => {
  for (const rule of ["Never touch `src/payments/`", "Do not edit src/payments/", "Keep \"src/payments\" untouched", "Protect `src/payments`"]) {
    for (const path of ["src/payments", "src/payments/charge.ts", ".\\SRC\\payments\\nested\\..\\charge.ts"]) {
      assert.equal(evaluateUpgrade({ ...ordinary, rules: [rule], paths: [path] }).kind, "blocked", `${rule}: ${path}`);
    }
    assert.equal(evaluateUpgrade({ ...ordinary, rules: [rule], paths: ["src/payments-ui/card.ts"] }).kind, "allow");
    assert.equal(evaluateUpgrade({ ...ordinary, rules: [rule], paths: ["src/payments/../search.ts"] }).kind, "allow");
  }
  assert.equal(evaluateUpgrade({ ...ordinary, rules: ["Never change `src/config.ts`"], paths: ["src/config.ts"] }).kind, "blocked");
  assert.equal(evaluateUpgrade({ ...ordinary, rules: ["Never change `src/config.ts`"], paths: ["src/config.tsx"] }).kind, "allow");
  assert.equal(evaluateUpgrade({ ...ordinary, rules: ["Do not edit C:\\repo\\secrets\\"], paths: ["c:/repo/secrets/key.ts"] }).kind, "blocked");
});

test("protected globs match root files, descendants and single-segment wildcards", () => {
  const cases = [
    ["Never edit `src/**/*.secret.ts`", "src/key.secret.ts", "src/deep/key.secret.ts", "src/key.ts"],
    ["Do not modify `config/*.json`", "config/a.json", "config/b.json", "config/nested/a.json"],
    ["Protect `src/file?.ts`", "src/file1.ts", "src/filea.ts", "src/file10.ts"],
  ];
  for (const [rule, first, second, outside] of cases) {
    assert.equal(evaluateUpgrade({ ...ordinary, rules: [rule!], paths: [first!] }).kind, "blocked");
    assert.equal(evaluateUpgrade({ ...ordinary, rules: [rule!], paths: [second!] }).kind, "blocked");
    assert.equal(evaluateUpgrade({ ...ordinary, rules: [rule!], paths: [outside!] }).kind, "allow");
  }
});

test("unknown scope and ambiguous natural-language protections cannot authorize work", () => {
  assert.equal(evaluateUpgrade({ ...ordinary, rules: ["Never touch `src/payments/`"] }).kind, "blocked");
  assert.equal(evaluateUpgrade({ ...ordinary, rules: ["Never touch the payments code"], paths: ["src/search.ts"] }).kind, "blocked");
  assert.equal(evaluateUpgrade({ ...ordinary, text: "Improve src/payments/charge.ts", rules: ["Never touch `src/payments/`"] }).kind, "blocked");
  assert.equal(evaluateUpgrade({ ...ordinary, rules: ["Always run tests", "Never skip tests"], paths: ["src/search.ts"] }).kind, "allow");
});

test("each risky kind asks before changes, including after the daily quota is exhausted", () => {
  const cases: [UpgradeRisk, string, string[]][] = [
    ["dependencies", "Upgrade the npm dependencies", []],
    ["dependencies", "Refresh the project configuration", ["package.json"]],
    ["dependencies", "Refresh the lockfile", ["nested\\pnpm-lock.yaml"]],
    ["security", "Disable authentication for local users", []],
    ["security", "Change security settings", []],
    ["security", "Refresh configuration", [".env.production"]],
    ["data-deletion", "Delete old user records", []],
    ["data-deletion", "Drop the unused database tables", []],
    ["deploy", "Deploy the app to production", []],
    ["deploy", "Publish the package", []],
    ["deploy", "Refresh configuration", [".github/workflows/release.yml"]],
  ];
  for (const [risk, text, paths] of cases) {
    for (const usedToday of [0, 3]) {
      const result = evaluateUpgrade({ ...ordinary, text, paths, usedToday });
      assert.equal(result.kind, "ask", text);
      if (result.kind === "ask") assert.ok(result.risks.includes(risk), `${text}: ${risk}`);
    }
  }
});

test("protected paths take precedence over risky changes and reasons never echo input", () => {
  const result = evaluateUpgrade({ ...ordinary, text: "Upgrade dependencies secret-value", paths: ["package.json"], rules: ["Never edit `package.json`"], usedToday: 3 });
  assert.equal(result.kind, "blocked");
  if (result.kind === "blocked") assert.doesNotMatch(result.reason, /secret-value|package\.json/);
});

test("ordinary tests, documentation and explanations mentioning risks remain eligible", () => {
  for (const text of [
    "Add a test mentioning deployment failures",
    "Explain security settings in the help page",
    "Improve the security explanation",
    "Test that deployment errors display clearly",
    "Document the dependency graph",
    "Delete an unused CSS selector",
    "Remove the empty state component",
  ]) assert.equal(evaluateUpgrade({ ...ordinary, text }).kind, "allow", text);
});

test("multiple risks are stable and the policy does not mutate its input", () => {
  const input = Object.freeze({ text: "Upgrade dependencies; disable authentication; delete stored data; deploy the app", paths: Object.freeze(["package.json"]), rules: Object.freeze([]), usedToday: 0 });
  const result = evaluateUpgrade(input);
  assert.equal(result.kind, "ask");
  if (result.kind === "ask") assert.deepEqual(result.risks, ["dependencies", "security", "data-deletion", "deploy"]);
  assert.deepEqual(evaluateUpgrade(input), result);
});


test("package installation intent and explicit package manager commands ask", () => {
  for (const text of [
    "Install axios", "Run npm install axios", "npm i axios", "pnpm add axios",
    "yarn add axios", "bun add axios", "pip install requests", "uv install requests",
    "cargo add serde", "go get example.com/library",
  ]) {
    const result = evaluateUpgrade({ ...ordinary, text });
    assert.equal(result.kind, "ask", text);
    if (result.kind === "ask") assert.ok(result.risks.includes("dependencies"), text);
  }
});

test("proper noun deployment targets ask while deployment documentation stays eligible", () => {
  for (const text of ["Deploy Cobble to production", "Publish Cobble", "Release Cobble", "Redeploy Cobble"]) {
    const result = evaluateUpgrade({ ...ordinary, text });
    assert.equal(result.kind, "ask", text);
    if (result.kind === "ask") assert.ok(result.risks.includes("deploy"), text);
  }
  for (const text of ["Deploy documentation examples", "Publish Documentation", "Publish deployment documentation", "Add tests for deploying Cobble", "Improve deployment documentation for Cobble"]) {
    assert.equal(evaluateUpgrade({ ...ordinary, text }).kind, "allow", text);
  }
});

test("citations and incidental filenames cannot establish unprotected affected scope", () => {
  const rules = ["Never touch `src/payments/`"];
  for (const text of [
    "Improve search. Source: https://example.com/search.ts",
    "Improve search using https://example.com/src/search.ts as a source",
    "Improve search. Source: `src/search.ts`",
    "Improve search (see src/search.ts)",
    "Improve search; for example `unrelated.ts` illustrates the layout",
    "Improve search with an example named unrelated.ts",
    "Improve search; for example edit unrelated.ts",
    'Improve "the search experience"',
    "Improve https://example.com/search.ts",
  ]) assert.equal(evaluateUpgrade({ ...ordinary, text, rules }).kind, "blocked", text);
  assert.equal(evaluateUpgrade({ ...ordinary, text: "Improve src/search.ts", rules }).kind, "allow");
  assert.equal(evaluateUpgrade({ ...ordinary, text: "Edit `src/payments/charge.ts`", rules }).kind, "blocked");
});

test("explicit affected paths are authoritative including an explicitly unknown scope", () => {
  const rules = ["Never touch `src/payments/`"];
  assert.equal(evaluateUpgrade({ ...ordinary, text: "Improve src/search.ts", paths: [], rules }).kind, "blocked");
  assert.equal(evaluateUpgrade({ ...ordinary, text: "Improve src/search.ts", paths: ["src/payments/charge.ts"], rules }).kind, "blocked");
  assert.equal(evaluateUpgrade({ ...ordinary, text: "Improve search; source: src/payments/charge.ts", paths: ["src/search.ts"], rules }).kind, "allow");
});
