import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hostAllowed,
  signInAgentIn,
  signInPanelAction,
  signInPanelBounds,
  signInUrl,
  startSignIn,
  type SignInPanelState,
} from "../src/core/sign-in";
import { CobbleService } from "../src/core/service";
import { DEFAULT_BUDGET, type TeamRun } from "../src/core/team/types";

/** A fake CLI: prints its lines, waits, then exits with the given code. */
function fakeCli(dir: string, lines: string[], code = 0, waitMs = 150) {
  const file = join(dir, `cli-${Math.random().toString(36).slice(2)}.js`);
  writeFileSync(file, `${lines.map((l) => `console.log(${JSON.stringify(l)});`).join("\n")}\nsetTimeout(() => process.exit(${code}), ${waitMs});`);
  return () => spawn(process.execPath, [file], { stdio: ["pipe", "pipe", "pipe"] });
}

test("the exact sign-in link is taken from each agent's output", () => {
  const claudeLink = "https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz";
  assert.equal(signInUrl("claude", `\u001b[1mBrowser didn't open? Use the url below to sign in:\u001b[0m\n\n${claudeLink}\n`), claudeLink);
  const codexLink = "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_1&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback";
  assert.equal(signInUrl("codex", `Starting local login server on http://localhost:1455.\nIf your browser did not open, navigate to this URL to authenticate:\n\n${codexLink}.`), codexLink);
  assert.equal(signInUrl("gemini", "Visit https://accounts.google.com/o/oauth2/v2/auth?client_id=g to sign in"), "https://accounts.google.com/o/oauth2/v2/auth?client_id=g");
  assert.equal(signInUrl("claude", "see https://evil.example.com/claude.ai/login"), undefined, "another host is never taken");
});

test("only the provider's own sign-in hosts are allowed", () => {
  assert.ok(hostAllowed("claude", "https://claude.ai/login"));
  assert.ok(hostAllowed("claude", "https://console.anthropic.com/oauth"));
  assert.ok(hostAllowed("codex", "https://auth.openai.com/log-in"));
  assert.ok(hostAllowed("codex", "http://localhost:1455/auth/callback?code=1"), "the CLI's own callback on this PC");
  for (const [agent, url] of [
    ["claude", "https://claude.ai.evil.com/login"],
    ["claude", "https://auth.openai.com/"],
    ["codex", "http://openai.com/login"],
    ["gemini", "https://example.com"],
    ["codex", "javascript:alert(1)"],
  ] as const)
    assert.ok(!hostAllowed(agent, url), url);
  assert.throws(() => signInPanelAction({ open: false, expanded: false, width: 480 }, { kind: "open", agent: "claude", url: "https://example.com" }), /provider's own/);
});

test("chat lines that say an agent needs a sign-in get a Sign in button", () => {
  assert.equal(signInAgentIn("The planner (claude) needs you to sign in: run claude auth login"), "claude");
  assert.equal(signInAgentIn("Codex is signed out, so Claude is the coder for now"), "codex");
  assert.equal(signInAgentIn("Gemini: authentication required"), "gemini");
  assert.equal(signInAgentIn("Codex finished the export."), undefined);
  assert.equal(signInAgentIn("Claude is signed in; the work that waited for it carries on."), undefined);
});

test("the side window can be resized, expanded to full size and closed", () => {
  let s: SignInPanelState = { open: false, expanded: false, width: 480 };
  assert.equal(signInPanelBounds(s, { width: 1200, height: 800 }), null, "closed: nothing shown");
  s = signInPanelAction(s, { kind: "open", agent: "codex", url: "https://auth.openai.com/x" });
  assert.deepEqual(signInPanelBounds(s, { width: 1200, height: 800 }, 40), { x: 720, y: 40, width: 480, height: 760 });
  s = signInPanelAction(s, { kind: "resize", width: 100 });
  assert.equal(signInPanelBounds(s, { width: 1200, height: 800 })!.width, 360, "never narrower than usable");
  s = signInPanelAction(s, { kind: "resize", width: 5000 });
  assert.equal(signInPanelBounds(s, { width: 1200, height: 800 })!.width, 960, "the app stays visible beside it");
  s = signInPanelAction(s, { kind: "expand" });
  assert.deepEqual(signInPanelBounds(s, { width: 1200, height: 800 }, 40), { x: 0, y: 40, width: 1200, height: 760 });
  s = signInPanelAction(s, { kind: "restore" });
  assert.equal(s.expanded, false);
  s = signInPanelAction(s, { kind: "close" });
  assert.equal(s.open, false);
  assert.equal(s.url, undefined);
  s = signInPanelAction(s, { kind: "open", agent: "claude", url: "https://claude.ai/login" });
  assert.equal(s.open, true, "usable again after closing");
});

test("with a fake CLI: the link opens in the side window and the waiting task carries on after sign-in", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-sign-in-"));
  const service = new CobbleService(join(root, "c.sqlite"), undefined, { teamWorktreeRoot: join(root, "trees"), teamAdapters: {} });
  try {
    service.store.saveProfile("Owner", "");
    const team = service.store.createTeam("T", "Plan", root);
    service.store.set("activeTeamId", team.id);
    const now = new Date().toISOString();
    service.teamStore.saveRun({ id: "r1", teamId: team.id, state: "paused", pausedReason: "The planner (claude) needs you to sign in", goal: "Backlog item: X — done when: y", budget: DEFAULT_BUDGET, pendingNotes: [], createdAt: now, updatedAt: now, workspace: root } as unknown as TeamRun);
    const resumed: string[] = [];
    (service as unknown as { teamRunCommand: (id: string, c: string) => Promise<void> }).teamRunCommand = async (id, c) => void (c === "resume" && resumed.push(id));
    service.signedOut.add("claude");
    const link = "https://claude.ai/oauth/authorize?code=true&state=s1";
    service.signInOptions = { spawn: fakeCli(root, ["Opening browser to sign in…", link, "Login successful."]) };
    const opened: unknown[] = [];
    const done = new Promise<void>((r) => service.on("sign-in-done", () => r()));
    service.on("sign-in", (e) => opened.push(e));
    const started = await service.signInAgent("claude");
    assert.deepEqual(started, { agent: "claude", url: link });
    assert.deepEqual(opened, [{ agent: "claude", url: link }], "the side window is opened at the exact link");
    await done;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(service.signedOut.has("claude"), false);
    assert.deepEqual(resumed, ["r1"], "the waiting run carries on by itself");
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /Claude is signed in; the work that waited for it carries on\./);

    service.signInOptions = { spawn: fakeCli(root, ["Error: no network"], 1, 10), linkTimeoutMs: 2_000 };
    await assert.rejects(service.signInAgent("codex"), /codex ended its sign-in without a link\. It said: Error: no network/);
    await assert.rejects(service.signInAgent("free"), /signs in another way/);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed sign-in never marks the agent signed in", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-sign-in-"));
  try {
    const session = await startSignIn("codex", { spawn: fakeCli(root, ["https://auth.openai.com/oauth/authorize?x=1", "Login failed"], 1) });
    assert.equal(await session.done, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
