import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";

/** Docs that stay public at the top of docs/; everything else is internal notes. */
const PUBLIC_DOCS = /^(BACKLOG|BUILD-PLAN-V2|DEMO|ARCHITECTURE|IDE-DETECTION|INTERNET-RELAY|TWO-PC-TEST|RELEASE-[\d.]+|TECHNICAL-RELEASE-[\d.]+)\.md$/;

test("internal notes live in docs/internal; docs/ keeps only public documents", () => {
  const top = readdirSync("docs", { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  const stray = top.filter((n) => n.endsWith(".md") && !PUBLIC_DOCS.test(n));
  assert.deepEqual(stray, [], `move these to docs/internal: ${stray.join(", ")}`);
  assert.ok(readdirSync("docs/internal").some((n) => /HANDOFF|DELIVERY|AUDIT/.test(n)), "the handoff and delivery notes are in docs/internal");
  assert.ok(!existsSync("cobble-full-build-spec.md"), "the old build spec is with the internal notes");
  assert.ok(existsSync("docs/BACKLOG.md"), "the build plan stays where Cobble reads it");
});

test("no link points at a moved note's old place", () => {
  const moved = readdirSync("docs/internal");
  for (const file of ["README.md", "AGENTS.md", "CONTRIBUTING.md", ...readdirSync("docs").filter((n) => n.endsWith(".md") && n !== "BACKLOG.md").map((n) => `docs/${n}`)]) {
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    for (const name of moved) assert.ok(!text.includes(`docs/${name}`), `${file} still links docs/${name}`);
  }
});

test("a contributing guide and an architecture overview exist", () => {
  const contributing = readFileSync("CONTRIBUTING.md", "utf8");
  for (const section of ["## Get it running", "## Checks before a pull request", "## House rules", "## Licence"]) assert.ok(contributing.includes(section), section);
  assert.match(contributing, /docs\/ARCHITECTURE\.md/);
  const architecture = readFileSync("docs/ARCHITECTURE.md", "utf8");
  for (const part of ["src/core", "src/main", "src/renderer", "## Flow of a plan item", "parity.ts", "window-safety.ts"]) assert.ok(architecture.includes(part), part);
});

/** The top-level sections of a simple YAML file, as text. */
function sections(yaml: string): Record<string, string> {
  const out: Record<string, string> = {};
  let key = "";
  for (const line of yaml.split(/\r?\n/)) {
    const top = /^([A-Za-z]\w*):/.exec(line);
    if (top) key = top[1]!;
    if (key) out[key] = `${out[key] ?? ""}${line}\n`;
  }
  return out;
}
const targets = (section = "") => [...section.matchAll(/- target: (\w+)/g)].map((m) => m[1]);

test("packaging lists Windows, Mac and Linux targets; Windows-only parts are only in the Windows build", () => {
  const config = sections(readFileSync("electron-builder.yml", "utf8"));
  assert.deepEqual(targets(config.win), ["nsis"]);
  assert.deepEqual(targets(config.mac), ["dmg", "zip"]);
  assert.match(config.mac!, /- target: dmg\s+arch: \[x64, arm64\]/, "Intel and Apple silicon Macs");
  assert.deepEqual(targets(config.linux), ["AppImage", "deb"]);
  assert.doesNotMatch(config.extraResources!, /\.exe|resources\/(git|redist)/, "no Windows programs in the Mac and Linux builds");
  assert.match(config.win!, /from: dist\/review-guard\.exe\n/);
  assert.match(config.win!, /from: resources\/git\n/);
});
