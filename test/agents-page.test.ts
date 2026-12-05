import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { writeFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { CustomAgentsAdapter, loadCustomAgents, saveCustomAgentsFile, validCustomAgent } from "../src/core/team/custom-agents";

const first = { name: "first", command: "fake", args: ["a path", "--go"], readOnlyArgs: ["--dry"], fullAccessArgs: ["--full"], versionArgs: ["-v"], resumeArgs: ["{session}"], output: "json" as const, textPath: "text", sessionPath: "session" };
function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "cobble-agents-page-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, "agents.json") };
}
test("list, add, edit and remove full custom configurations", async (t) => {
  const { file } = fixture(t);
  assert.deepEqual(loadCustomAgents(file), { agents: [] });
  await saveCustomAgentsFile(file, [first]);
  assert.deepEqual(loadCustomAgents(file).agents, [first]);
  const second = { name: "second", command: "another", args: [], output: "text" };
  await saveCustomAgentsFile(file, [first, second]);
  const edited = { ...first, args: ["changed path"] };
  await saveCustomAgentsFile(file, [edited, second]);
  assert.deepEqual(loadCustomAgents(file).agents, [edited, second]);
  await saveCustomAgentsFile(file, [second]);
  assert.deepEqual(loadCustomAgents(file).agents, [second]);
});
test("invalid entries, duplicates and malformed files cannot overwrite saved data", async (t) => {
  const { file } = fixture(t);
  await saveCustomAgentsFile(file, [first]);
  const before = readFileSync(file, "utf8");
  for (const field of ["args", "readOnlyArgs"]) {
    for (const value of [42, {}, null]) {
      assert.throws(() => validCustomAgent({ ...first, [field]: value }), /list of short one-line texts/);
      await assert.rejects(saveCustomAgentsFile(file, [{ ...first, [field]: value }]), /list of short one-line texts/);
    }
  }
  await assert.rejects(saveCustomAgentsFile(file, [first, first]), /listed twice/);
  await assert.rejects(saveCustomAgentsFile(file, {}), /agents list/);
  assert.equal(readFileSync(file, "utf8"), before);
  writeFileSync(file, "{broken");
  assert.ok(loadCustomAgents(file).error);
  await assert.rejects(saveCustomAgentsFile(file, []), /Repair agents.json/);
  assert.equal(readFileSync(file, "utf8"), "{broken");
  await assert.rejects(saveCustomAgentsFile(undefined, []), /Choose a database/);
});
test("atomic writes use a unique sibling and preserve original on write or rename failure", async (t) => {
  const { dir, file } = fixture(t);
  await saveCustomAgentsFile(file, [first]);
  const before = readFileSync(file, "utf8");
  const temporary: string[] = [];
  await saveCustomAgentsFile(file, [], {
    writeFile: async (...args: Parameters<typeof writeFile>) => {
      const path = String(args[0]);
      temporary.push(path);
      assert.equal(dirname(path), dir);
      assert.notEqual(path, file);
      assert.equal(readFileSync(file, "utf8"), before);
      await writeFile(...args);
    },
    rename: async (...args: Parameters<typeof rename>) => {
      assert.equal(readFileSync(file, "utf8"), before);
      await rename(...args);
    }, rm,
  });
  assert.deepEqual(loadCustomAgents(file).agents, []);
  for (const fail of ["write", "rename"]) {
    const original = readFileSync(file, "utf8");
    await assert.rejects(saveCustomAgentsFile(file, [first], {
      writeFile: async (...args: Parameters<typeof writeFile>) => {
        temporary.push(String(args[0]));
        await writeFile(...args);
        if (fail === "write") throw new Error("write failed");
      },
      rename: async () => { throw new Error("rename failed"); }, rm,
    }), /failed/);
    assert.equal(readFileSync(file, "utf8"), original);
    assert.deepEqual(readdirSync(dir), ["agents.json"]);
  }
  assert.equal(new Set(temporary).size, temporary.length);
});
test("named detection tests only the saved selection; no-argument detection still tries all", async (t) => {
  const { file } = fixture(t);
  await saveCustomAgentsFile(file, [first, { name: "second", command: "fake2", args: [] }]);
  const calls: string[] = [];
  const adapter = new CustomAgentsAdapter(() => file, () => undefined, async (config) => {
    calls.push(config.name);
    return { agent: "custom", installed: config.name === "second", version: "fake version" };
  });
  assert.equal((await adapter.detect("first")).installed, false);
  assert.deepEqual(calls, ["first"]);
  calls.length = 0;
  assert.equal((await adapter.detect("second")).version, "fake version");
  assert.deepEqual(calls, ["second"]);
  calls.length = 0;
  assert.equal((await adapter.detect()).installed, true);
  assert.deepEqual(calls, ["first", "second"]);
  await assert.rejects(adapter.detect("missing"), /No custom agent named/);
});

test("service exposes full state, serializes saves and forwards selected detection", async (t) => {
  const { CobbleService } = await import("../src/core/service");
  const { file } = fixture(t);
  const service = Object.create(CobbleService.prototype) as InstanceType<typeof CobbleService>;
  Object.assign(service, { customAgentsSave: Promise.resolve(), customAgentsFile: () => file });
  const adding = service.saveCustomAgents([first]);
  const removing = service.saveCustomAgents([]);
  assert.deepEqual((await adding).agents, [first]);
  assert.deepEqual((await removing).agents, []);
  assert.equal(service.customAgents().file, file);
  await assert.rejects(service.saveCustomAgents([{ ...first, args: 5 } as never]), /list of short/);
  await service.saveCustomAgents([first]);
  const original = CustomAgentsAdapter.prototype.detect;
  let selected: string | undefined;
  CustomAgentsAdapter.prototype.detect = async function (name) {
    selected = name;
    return { agent: "custom", installed: true, version: "fake" };
  };
  try {
    assert.equal((await service.testCustomAgent("first")).version, "fake");
    assert.equal(selected, "first");
    await assert.rejects(service.testCustomAgent({} as never), /valid custom agent name/);
  } finally {
    CustomAgentsAdapter.prototype.detect = original;
  }
});

test("unknown values and sparse arrays reject before writing; secret arguments are refused", async (t) => {
  const { file } = fixture(t);
  await saveCustomAgentsFile(file, [first]);
  const original = readFileSync(file, "utf8");
  for (const entries of [new Array(1), [{ ...first, args: new Array(1) }], [{ ...first, name: {} }], [{ ...first, command: {} }], [{ ...first, args: ["password=private-value"] }]]) {
    await assert.rejects(saveCustomAgentsFile(file, entries));
    assert.equal(readFileSync(file, "utf8"), original);
  }
});
