import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseControlCommand } from "../src/core/team/control-commands";
import { ACTION_COMMANDS, COMMAND_SCREENS, NOT_COMMANDS, READ_METHODS } from "../src/core/parity";
import { PALETTE_COMMANDS, PALETTE_SCREENS } from "../src/core/palette";

const commandKinds = [...new Set([...readFileSync("src/core/team/control-commands.ts", "utf8").split("export type ControlCommand")[1]!.split(/\nexport /)[0]!.matchAll(/kind: "([a-z-]+)"/g)].map((m) => m[1]!))];
const apiMethods = [...readFileSync("src/main/preload.ts", "utf8").matchAll(/^ {2}([a-zA-Z]+):/gm)].map((m) => m[1]!);
const kindOf = (text: string) => (parseControlCommand(text) as { kind?: string } | null)?.kind;

test("every chat command is listed, with a phrase the chat understands as it", () => {
  assert.ok(commandKinds.length > 40, "the command list was read");
  const missing = commandKinds.filter((k) => !COMMAND_SCREENS[k] && !NOT_COMMANDS.has(k));
  assert.deepEqual(missing, [], `chat commands with no screen listed in src/core/parity.ts: ${missing.join(", ")}`);
  const stale = Object.keys(COMMAND_SCREENS).filter((k) => !commandKinds.includes(k));
  assert.deepEqual(stale, [], "entries for commands that no longer exist");
  for (const [kind, { sample }] of Object.entries(COMMAND_SCREENS)) assert.equal(kindOf(sample), kind, `“${sample}” should be the ${kind} command`);
});

test("every chat command has a screen", () => {
  const tabs = new Set(PALETTE_SCREENS.map((s) => s.value));
  for (const [kind, { screen, sample }] of Object.entries(COMMAND_SCREENS)) {
    if (screen === "bell") continue;
    if (screen === "palette") {
      // On screen through Ctrl+K: sent as it is, or filled into the chat box to finish.
      const entry = PALETTE_COMMANDS.find((c) => (c.prefill ? sample.toLowerCase().startsWith(c.text.toLowerCase()) && kindOf(sample) === kind : kindOf(c.text) === kind));
      assert.ok(entry, `${kind} is said to be in the command palette, but no palette command leads to it`);
      continue;
    }
    assert.ok(tabs.has(screen), `${kind}: unknown screen ${screen}`);
  }
});

test("every palette command is one the chat understands", () => {
  for (const c of PALETTE_COMMANDS) {
    if (c.prefill) continue;
    const kind = kindOf(c.text);
    assert.ok(kind && kind !== "invalid", `palette “${c.label}” sends “${c.text}”, which the chat does not understand as a command`);
  }
});

test("every screen action has a chat command, or says why it stays on screen", () => {
  const unlisted = apiMethods.filter((m) => !(m in ACTION_COMMANDS) && !READ_METHODS.has(m));
  assert.deepEqual(unlisted, [], `desktop actions not listed in src/core/parity.ts: ${unlisted.join(", ")}`);
  const both = apiMethods.filter((m) => m in ACTION_COMMANDS && READ_METHODS.has(m));
  assert.deepEqual(both, [], "listed as both an action and a read");
  const stale = [...Object.keys(ACTION_COMMANDS), ...READ_METHODS].filter((m) => !apiMethods.includes(m));
  assert.deepEqual(stale, [], "entries for actions that no longer exist");
  for (const [method, entry] of Object.entries(ACTION_COMMANDS)) {
    if ("command" in entry) assert.ok(COMMAND_SCREENS[entry.command], `${method} points to an unknown command ${entry.command}`);
    else assert.ok(entry.screenOnly.length > 8, `${method} needs a reason to stay on screen only`);
  }
});
