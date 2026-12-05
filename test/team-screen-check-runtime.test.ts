import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createScreenCheck,
  screenCheckPath,
} from "../src/core/team-screen-check";

for (const mode of ["pass", "missing", "exit", "timeout"] as const) {
  test(`desktop launcher ${mode}: validates persistence and bounds completion`, async () => {
    const root = mkdtempSync(join(tmpdir(), "cobble-screen-launch-"));
    const input = { commit: "abcdef0123456789", dataFolder: root };
    const screenshot = screenCheckPath(input);
    assert.equal(screenshot, join(root, "screens", `${input.commit}.png`));
    mkdirSync(join(root, "dist", "main"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ main: "dist/main/main.cjs" }),
    );
    writeFileSync(
      join(root, "dist", "main", "main.cjs"),
      `
      const fs = require('node:fs');
      const path = require('node:path');
      if (process.env.COBBLE_SMOKE_TEST !== '1' || process.env.ELECTRON_RUN_AS_NODE || process.env.COBBLE_RENDERER_URL) process.exit(9);
      const mode = ${JSON.stringify(mode)};
      if (mode === 'pass') fs.writeFileSync(path.join(process.env.COBBLE_SCREEN_CHECK_DATA_FOLDER, 'screens', process.env.COBBLE_SCREEN_CHECK_COMMIT + '.png'), Buffer.from([137,80,78,71,13,10,26,10,0]));
      if (mode === 'exit') { console.error('renderer failed'); process.exit(3); }
      if (mode === 'timeout') {
        fs.writeFileSync(path.join(process.env.COBBLE_SCREEN_CHECK_DATA_FOLDER, 'child.pid'), String(process.pid));
        process.on('SIGTERM', () => {});
        setTimeout(() => fs.writeFileSync(path.join(process.env.COBBLE_SCREEN_CHECK_DATA_FOLDER, 'screens', process.env.COBBLE_SCREEN_CHECK_COMMIT + '.png'), 'late screenshot'), 1000);
        setInterval(() => {}, 1000);
      }
    `,
    );
    try {
      const check = createScreenCheck({
        executable: process.execPath,
        appRoot: root,
        timeoutMs: mode === "timeout" ? 500 : 5000,
      });
      if (mode === "pass") {
        assert.deepEqual(await check(input), { screenshot });
        assert.equal(existsSync(screenshot), true);
      } else {
        await assert.rejects(
          check(input),
          mode === "timeout"
            ? /timed out/
            : mode === "exit"
              ? /exited 3.*renderer failed/s
              : /ENOENT/,
        );
        assert.equal(existsSync(screenshot), false);
        if (mode === "timeout") {
          const pid = Number(readFileSync(join(root, "child.pid"), "utf8"));
          assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
