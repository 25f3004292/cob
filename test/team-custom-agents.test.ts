import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomAgentsAdapter, loadCustomAgents, validCustomAgent } from "../src/core/team/custom-agents";
import { parseControlCommand } from "../src/core/team/control-commands";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cobble-custom-"));
  const text = join(dir, "text-agent.mjs");
  writeFileSync(
    text,
    `let input = ""; process.stdin.on("data", (d) => (input += d)); process.stdin.on("end", () => { console.log("TEXT " + process.argv.slice(2).join(",") + " :: " + input.trim().split("\\n")[0]); });`,
  );
  const json = join(dir, "json-agent.mjs");
  writeFileSync(
    json,
    `let input = ""; process.stdin.on("data", (d) => (input += d)); process.stdin.on("end", () => { console.log(JSON.stringify({ type: "start", session: "s-123" })); console.log("noise"); console.log(JSON.stringify({ type: "message", message: { content: "JSON reply to " + input.trim() } })); });`,
  );
  const file = join(dir, "file-agent.mjs");
  writeFileSync(
    file,
    `import { readFileSync } from "node:fs"; const at = process.argv.indexOf("--message-file"); console.log("FILE " + readFileSync(process.argv[at + 1], "utf8").trim());`,
  );
  const agents = join(dir, "agents.json");
  writeFileSync(
    agents,
    JSON.stringify({
      agents: [
        { name: "texty", command: "node", args: [text, "--go"], readOnlyArgs: ["--dry-run"] },
        { name: "jsony", command: "node", args: [json], output: "json", textPath: "message.content", sessionPath: "session" },
        { name: "filey", command: "node", args: [file, "--message-file", "{promptFile}"] },
      ],
    }),
  );
  return { dir, agents };
}

test("agents.json entries are checked and mistakes are explained plainly", () => {
  assert.throws(() => validCustomAgent({ name: "Bad Name", command: "x" }), /lower case letters/);
  assert.throws(() => validCustomAgent({ name: "codex", command: "x" }), /built-in agent name/);
  assert.throws(() => validCustomAgent({ name: "evil", command: "rm -rf / && x" }), /without shell symbols/);
  assert.throws(() => validCustomAgent({ name: "a1", command: "x", output: "xml" }), /"text" or "json"/);
  assert.deepEqual(validCustomAgent({ name: "aider", command: "aider", args: ["--yes"] }), { name: "aider", command: "aider", args: ["--yes"], output: "text" });
  const dir = mkdtempSync(join(tmpdir(), "cobble-custom-"));
  try {
    assert.deepEqual(loadCustomAgents(join(dir, "none.json")), { agents: [] }, "no file: no custom agents");
    writeFileSync(join(dir, "a.json"), JSON.stringify({ agents: [{ name: "x1", command: "x" }, { name: "x1", command: "y" }] }));
    assert.match(loadCustomAgents(join(dir, "a.json")).error!, /listed twice/);
    writeFileSync(join(dir, "b.json"), "{ not json");
    assert.ok(loadCustomAgents(join(dir, "b.json")).error);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("any command-line agent runs like a built-in one: text, JSON or a prompt file", async () => {
  const { dir, agents } = setup();
  try {
    let chosen: string | undefined = "texty";
    const adapter = new CustomAgentsAdapter(() => agents, () => chosen);
    const base = { cwd: dir, prompt: "Build the footer\nmore lines", readOnly: false, network: false, timeoutMs: 30_000 };
    const text = await adapter.run(base);
    assert.equal(text.exitCode, 0, text.finalText);
    assert.equal(text.finalText, "TEXT --go :: Build the footer", "the prompt arrives on standard input");
    const readOnly = await adapter.run({ ...base, readOnly: true });
    assert.match(readOnly.finalText, /--go,--dry-run ::/, "read-only arguments are added");
    const json = await adapter.run({ ...base, model: "jsony" });
    assert.equal(json.finalText, "JSON reply to Build the footer\nmore lines");
    assert.equal(json.sessionId, "s-123");
    const file = await adapter.run({ ...base, model: "filey" });
    assert.equal(file.finalText, "FILE Build the footer\nmore lines");
    chosen = undefined;
    await assert.rejects(adapter.run(base), /Several custom agents are listed; choose one/);
    await assert.rejects(adapter.run({ ...base, model: "nope" }), /No custom agent named "nope".*texty, jsony, filey/);
    const detected = await adapter.detect();
    assert.equal(detected.installed, true);
    assert.equal(detected.agent, "custom");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("chat picks a custom agent by its name for a role", () => {
  assert.deepEqual(parseControlCommand("make aider the coder"), { kind: "roles", agent: "custom", roles: ["coder"], customName: "aider" });
  assert.deepEqual(parseControlCommand("use opencode as reviewer"), { kind: "roles", agent: "custom", roles: ["reviewer"], customName: "opencode" });
  assert.deepEqual(parseControlCommand("make claude the planner"), { kind: "roles", agent: "claude", roles: ["planner"] }, "built-in names still win");
  assert.equal(parseControlCommand("make it the coder")?.kind === "roles", false);
});
