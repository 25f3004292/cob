import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeScanText, refactorItems, scanCode } from "../src/core/research/code-scan";
import { parseControlCommand } from "../src/core/team/control-commands";

test("the plain code scan finds long files and functions, deep nesting, copied blocks and unused exports", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-scan-"));
  try {
    mkdirSync(join(root, "src"));
    const body = Array.from({ length: 160 }, (_, i) => `  const v${i} = ${i} + 1;`).join("\n");
    writeFileSync(join(root, "src", "big.ts"), `export function huge() {\n${body}\n}\n` + "export const x = 1;\n".repeat(1600));
    const copied = ["const alpha = load();", "const beta = parse(alpha);", "if (!beta) throw new Error('no');", "const gamma = beta.items;", "for (const g of gamma) save(g);", "log('saved');", "notify(gamma.length);", "return gamma.length;"].join("\n");
    writeFileSync(join(root, "src", "a.ts"), `import { used } from "./b";\nexport function first() {\n${copied}\n}\n`);
    writeFileSync(join(root, "src", "b.ts"), `export function used() {}\nexport function lonely() {}\nexport function second() {\n${copied}\n}\n${["function deep() {", ..."abcdefg".split("").map((c) => `if (${c}) {`), "x();", ...Array(8).fill("}")].join("\n")}\n`);
    const scan = await scanCode(root);
    assert.equal(scan.largestFiles[0]!.file, "src/big.ts");
    assert.deepEqual(scan.longFunctions.map((f) => [f.name, f.file, f.line, f.lines]), [["huge", "src/big.ts", 1, 162]]);
    assert.ok(scan.deepNesting.some((d) => d.file === "src/b.ts" && d.depth >= 7));
    assert.ok(scan.duplicates.some((d) => d.places.some((p) => p.file === "src/a.ts") && d.places.some((p) => p.file === "src/b.ts")));
    assert.ok(scan.unusedExports.some((u) => u.name === "lonely" && u.file === "src/b.ts" && u.line === 2));
    assert.ok(!scan.unusedExports.some((u) => u.name === "used"), "used exports are not reported");
    assert.match(codeScanText(scan), /^Largest files: src\/big\.ts \(\d+ lines\)/);
    const items = refactorItems(scan);
    assert.match(items[0]!, /^- \[ \] Proposed by research: split src\/big\.ts \(\d+ lines, found by the code scan\).*— done when: .*under 1,500 lines\.$/);
    assert.match(items[1]!, /break up huge at src\/big\.ts:1 \(162 lines\)/);
    assert.deepEqual(parseControlCommand("scan the code"), { kind: "scan-code" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
