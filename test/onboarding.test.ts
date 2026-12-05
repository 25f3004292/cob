import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { onboardingView } from "../src/core/onboarding";
import { OnboardingGuideView } from "../src/renderer/onboarding-guide";
import { CobbleService } from "../src/core/service";

const fake = (id: "claude" | "codex" | "gemini") => ({ id, detect: async () => ({ agent: id, installed: true }), run: async () => ({ exitCode: 0, durationMs: 1, finalText: "" }) });
const noop = { check() {}, signIn() {}, openProject() {}, startDemo() {}, finish() {} };

test("each step shows what to do next", () => {
  const none = onboardingView({ agents: [], hasProject: false, demoStarted: false, finished: false });
  assert.equal(none.current, "agents");
  assert.match(none.steps[0]!.detail, /Install one, then press Check again/);
  const signedOut = onboardingView({ agents: [{ agent: "claude", name: "Claude", installed: true, signedIn: false }], hasProject: false, demoStarted: false, finished: false });
  assert.equal(signedOut.current, "sign-in");
  let html = renderToStaticMarkup(React.createElement(OnboardingGuideView, { view: signedOut, actions: noop }));
  assert.match(html, /✓ <!-- -->Your coding agents|✓ Your coding agents/);
  assert.match(html, /<button type="button">Sign in to Claude<\/button><button type="button">I signed in<\/button>/);
  const ready = onboardingView({ agents: [{ agent: "claude", name: "Claude", installed: true, signedIn: true }], hasProject: false, demoStarted: false, finished: false });
  assert.equal(ready.current, "project");
  html = renderToStaticMarkup(React.createElement(OnboardingGuideView, { view: ready, actions: noop }));
  assert.match(html, /Start or open a project/);
  assert.match(html, /Skip for now/);
  const done = onboardingView({ agents: [{ agent: "codex", name: "Codex", installed: true }], hasProject: true, demoStarted: true, finished: false });
  assert.equal(done.current, "done");
  assert.equal(done.needed, false, "finished steps: the guide closes");
  assert.equal(onboardingView({ agents: [], hasProject: false, demoStarted: false, finished: true }).needed, false, "skipped: never shown again");
});

test("the first run, with fake agents, goes from no project to a started demo plan", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-onboarding-"));
  const project = join(root, "shop");
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: { claude: fake("claude"), codex: fake("codex") } });
  try {
    service.store.saveProfile("New user", "");
    (service as unknown as { signInCheckedAt: number }).signInCheckedAt = Date.now();
    service.signedOut.add("claude");
    service.signedOut.add("codex");
    let view = await service.onboarding();
    assert.equal(view.needed, true, "a new user sees the guide");
    assert.equal(view.current, "sign-in", "both agents are installed but signed out");

    // Sign in through the side window: a fake Codex prints its link and finishes.
    const cli = join(root, "codex-login.js");
    writeFileSync(cli, 'console.log("https://auth.openai.com/oauth/authorize?x=1"); setTimeout(() => process.exit(0), 100);');
    service.signInOptions = { spawn: () => spawn(process.execPath, [cli], { stdio: ["pipe", "pipe", "pipe"] }) };
    const signedIn = new Promise<void>((r) => service.on("sign-in-done", () => r()));
    const started = await service.signInAgent("codex");
    assert.match(started.url, /^https:\/\/auth\.openai\.com\//);
    await signedIn;
    view = await service.onboarding();
    assert.equal(view.current, "project");

    // A first project is registered (the New project dialog does the same through setupProject).
    execFileSync("git", ["init", "-q", project]);
    await service.action({ type: "createTeam", name: "Shop", plan: "A small shop", workspace: project } as never);
    const team = service.store.teams()[0]!;
    service.store.set("activeTeamId", team.id);
    view = await service.onboarding();
    assert.equal(view.current, "demo");

    // Start the demo plan: one item at the front of the plan, Keep building on.
    const added: unknown[][] = [];
    (service.autopilot as unknown as { addRoadmap: (...a: unknown[]) => Promise<unknown> }).addRoadmap = async (...a: unknown[]) => (added.push(a), { commit: "c", added: a[3] });
    (service as unknown as { setKeepBuilding: (on: boolean) => Promise<string> }).setKeepBuilding = async () => "on";
    const items = await service.startDemoPlan();
    assert.equal(items.length, 1);
    assert.match(String(items[0]), /Working with Cobble/);
    assert.deepEqual((added[0]![4] as { front?: boolean }).front, true, "the demo goes first");
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /The demo plan is in/);
    view = await service.onboarding();
    assert.equal(view.current, "done");
    assert.equal(view.needed, false);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("people who already had a project never see the guide", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-onboarding-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("Old", "Plan", root);
    service.store.set("activeTeamId", team.id);
    assert.equal((await service.onboarding()).needed, false);
    service.store.set("onboardingFinished", false);
    service.finishOnboarding();
    assert.equal((await service.onboarding()).needed, false, "finished or skipped stays closed");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
