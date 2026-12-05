import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CobbleService } from "../src/core/service";
import { exportSettings, importSettings, withoutSecrets } from "../src/core/settings-move";
import { addSource, listSources } from "../src/core/data-sources/registry";
import { parseControlCommand } from "../src/core/team/control-commands";

const KEY = "sk-ant-" + "a".repeat(40);
const GH = "ghp_" + "b".repeat(36);

function service(root: string, name: string) {
  return new CobbleService(join(root, `${name}.sqlite`), undefined, { teamWorktreeRoot: join(root, `${name}-trees`), teamAdapters: {} });
}

test("secrets are removed from anything exported", () => {
  const cleaned = withoutSecrets({ apiKey: "x", nested: { token: "y", note: `use ${KEY}`, keep: "fine" }, list: [`Bearer ${"c".repeat(30)}`], json: JSON.stringify({ password: "p", ok: 1 }) }) as Record<string, unknown>;
  assert.equal(JSON.stringify(cleaned).includes(KEY), false);
  assert.equal("apiKey" in cleaned, false);
  assert.deepEqual((cleaned.nested as Record<string, unknown>).keep, "fine");
  assert.equal("token" in (cleaned.nested as Record<string, unknown>), false);
  assert.deepEqual(JSON.parse(cleaned.json as string), { ok: 1 });
});

test("export and import into a fresh database restores everything, with no secrets in the file", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-move-"));
  const from = service(root, "from");
  let to: CobbleService | undefined;
  try {
    from.store.saveProfile("Owner", "");
    const team = from.store.createTeam("Shop", "Plan", root);
    from.store.set("activeTeamId", team.id);
    from.setTeamRole("planner", "codex");
    from.store.set(`teamKeepBuilding:${team.id}`, true);
    from.store.set(`teamLimitFallback:${team.id}`, "claude");
    from.store.set("modelWorkers", { claudeApi: { model: "claude-opus-5-5", apiKey: KEY } });
    from.store.set("teamPhoneNotify", { topic: "secret-topic" });
    from.store.set("network-session", { token: GH });
    from.teamStore.learn(team.id, ["The relay test is slow on this PC."], "you");
    from.teamStore.learn(team.id, [`Never print ${KEY} in logs`], "you");
    addSource(from.store.db, team.id, "orders", "api", { url: "https://example.com/orders", headers: { Authorization: "ORDERS_API_KEY" } });
    const { addRule } = await import("../src/core/team/user-rules");
    addRule(from.store.db, team.id, "Always ask before deploying.");

    const file = join(root, "move.json");
    writeFileSync(file, JSON.stringify(exportSettings(from.store.db)));
    const text = readFileSync(file, "utf8");
    for (const secret of [KEY, GH, "secret-topic"]) assert.equal(text.includes(secret), false, `no ${secret.slice(0, 8)} in the file`);
    assert.doesNotMatch(text, /network-session|teamPhoneNotify|agentUsage/, "this PC's state stays behind");

    to = service(root, "to");
    const result = await to.importSettingsFrom(file);
    assert.ok(result.settings >= 3);
    assert.equal(result.rows.teams, 1);
    const moved = to.store.teams().find((t) => t.id === team.id);
    assert.equal(moved?.name, "Shop");
    to.store.set("activeTeamId", team.id);
    assert.equal(to.teamStore.roles(team.id).planner, "codex");
    assert.equal(to.store.setting(`teamKeepBuilding:${team.id}`, false), true);
    assert.equal(to.store.setting(`teamLimitFallback:${team.id}`, null), "claude");
    assert.deepEqual(to.store.setting<Record<string, unknown>>("modelWorkers", {}), { claudeApi: { model: "claude-opus-5-5" } }, "the key stays behind");
    assert.match(to.teamStore.lessons(team.id), /relay test is slow/);
    assert.doesNotMatch(to.teamStore.lessons(team.id), /sk-ant/);
    assert.deepEqual(listSources(to.store.db, team.id).map((s) => s.name), ["orders"]);
    assert.match(JSON.stringify(to.store.db.prepare("SELECT * FROM team_user_rules").all()), /Always ask before deploying/);

    const again = await to.importSettingsFrom(file);
    assert.equal(again.settings, 0, "importing twice changes nothing");
    assert.equal(again.rows.teams, 0);
    writeFileSync(join(root, "bad.json"), JSON.stringify({ format: "other" }));
    await assert.rejects(to.importSettingsFrom(join(root, "bad.json")), /not a Cobble settings file/);
    writeFileSync(join(root, "leak.json"), JSON.stringify({ format: "cobble-settings", version: 1, settings: { profile: KEY }, tables: {} }));
    await assert.rejects(to.importSettingsFrom(join(root, "leak.json")), /looks like a secret/);
    assert.deepEqual(importSettings(to.store.db, { format: "cobble-settings", version: 1, settings: { agentUsageLedger: 1 }, tables: {} }).skipped, ["setting agentUsageLedger"]);
  } finally {
    await from.close();
    await to?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("export and import can be asked for in chat", () => {
  assert.deepEqual(parseControlCommand("export settings"), { kind: "export-settings" });
  assert.deepEqual(parseControlCommand("import settings from C:\\Users\\me\\Cobble-settings.json"), { kind: "import-settings", path: "C:\\Users\\me\\Cobble-settings.json" });
});
