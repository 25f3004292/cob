import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { largestBundleParts, leanReport, unusedDependencies } from "../src/core/bundle-check";

test("unused dependencies are listed; imports, scripts and type packages count as use", () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-lean-"));
  try {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        dependencies: { react: "1", "left-pad": "1", "@scope/tool": "1", chokidar: "1" },
        devDependencies: { typescript: "5", "@types/react": "1", "@types/left-pad": "1", "@types/node": "1", vite: "5", "never-used": "1" },
        scripts: { build: "vite build", typecheck: "tsc --noEmit" },
      }),
    );
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.tsx"), 'import React from "react";\nconst t = await import("@scope/tool/sub");\n');
    writeFileSync(join(root, "src", "b.cjs"), 'const c = require("chokidar");\n');
    const report = unusedDependencies(root);
    assert.deepEqual(report.unused, ["@types/left-pad", "left-pad", "never-used"]);
    assert.equal(report.checked, 10);
    assert.match(leanReport(root, join(root, "dist")), /Unused dependencies \(3 of 10\): @types\/left-pad, left-pad, never-used\nNo built app found/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the largest parts of the built app are listed", () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-lean-"));
  try {
    mkdirSync(join(root, "assets"));
    writeFileSync(join(root, "assets", "big.js"), "x".repeat(5000));
    writeFileSync(join(root, "assets", "small.css"), "x".repeat(10));
    writeFileSync(join(root, "index.html"), "x".repeat(100));
    assert.deepEqual(largestBundleParts(root, 2), [
      { file: "assets/big.js", bytes: 5000 },
      { file: "index.html", bytes: 100 },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rarely used screens load on demand", () => {
  const panel = readFileSync("src/renderer/team-panel.tsx", "utf8");
  for (const [file, name] of [["git-panel", "GitPanel"], ["whats-new-panel", "WhatsNewPanel"], ["agent-health-panel", "AgentHealthPanel"], ["logs-panel", "LogsPanel"]]) {
    assert.ok(panel.includes(`const ${name} = lazy(() => import("./${file}")`), `${name} is loaded when first opened`);
    assert.ok(!new RegExp(`^import \\{[^}]*\\b${name}\\b[^}]*\\} from "\\./${file}"`, "m").test(panel), `${name} is not in the first bundle`);
    assert.match(panel, new RegExp(`return <${name}\\b`), `${name} opens from the panel nav bar`);
  }
  // The open panel shows a short loading note while its code loads.
  assert.match(panel, /<Suspense fallback=\{<p>Loading…<\/p>\}>\s*<TeamPanelBody\b/);
  // Cobble's own dependencies stay lean.
  assert.deepEqual(unusedDependencies(".").unused, []);
});
