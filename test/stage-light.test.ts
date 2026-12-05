import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canReuseBuild, PageMemory, rememberBuild, sourceKey } from "../src/core/stage/light";
import { StageRunner } from "../src/core/stage/runner";

function repo() {
  const root = mkdtempSync(join(tmpdir(), "cobble-light-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: "ignore" });
  git("init", "-q");
  writeFileSync(join(root, "app.js"), "console.log(1)\n");
  writeFileSync(join(root, ".gitignore"), "dist/\n.cobble/\n");
  git("add", ".");
  git("commit", "-qm", "init");
  return { root, git };
}

test("the build is reused when nothing changed, and redone after a change", () => {
  const { root, git } = repo();
  const state = join(root, ".cobble", "build.json");
  try {
    assert.equal(canReuseBuild(state, root), false, "never built");
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist", "app.js"), "built");
    rememberBuild(state, root);
    assert.equal(canReuseBuild(state, root), true, "nothing changed: reuse");
    writeFileSync(join(root, "app.js"), "console.log(2)\n");
    assert.equal(canReuseBuild(state, root), false, "an uncommitted change needs a new build");
    git("commit", "-qam", "two");
    const key = sourceKey(root);
    rememberBuild(state, root, key);
    assert.equal(canReuseBuild(state, root), true);
    rmSync(join(root, "dist"), { recursive: true });
    assert.equal(canReuseBuild(state, root), false, "the output was removed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unchanged pages skip their screenshot, across stage runs", () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-pages-"));
  const file = join(root, "pages.json");
  try {
    const first = new PageMemory(file);
    assert.equal(first.needsScreenshot("http://127.0.0.1:5000/", "<h1>Hi</h1>"), true);
    assert.equal(first.needsScreenshot("http://127.0.0.1:5000/about", "<p>About</p>"), true);
    first.save();
    const second = new PageMemory(file);
    assert.equal(second.needsScreenshot("http://127.0.0.1:6123/", "<h1>Hi</h1>\n"), false, "same page on a new port, only whitespace changed");
    assert.equal(second.needsScreenshot("http://127.0.0.1:6123/about", "<p>About us</p>"), true, "changed page");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stage left running by a crashed Cobble is stopped the next time", async () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-leftover-"));
  writeFileSync(join(root, "server.js"), 'require("node:http").createServer((q, s) => s.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");');
  const crashed = new StageRunner(join(root, ".cobble"));
  const next = new StageRunner(join(root, ".cobble"));
  try {
    const info = await crashed.start({ workspace: root, command: "node server.js" });
    // Cobble "crashes": the runner is dropped without stopping its stage.
    assert.equal(next.stopLeftover(), true);
    await new Promise((r) => setTimeout(r, 500));
    await assert.rejects(fetch(info.url, { signal: AbortSignal.timeout(1500) }), "the leftover server is gone");
    assert.equal(next.stopLeftover(), false, "nothing left now");
  } finally {
    crashed.stop("closed");
    rmSync(root, { recursive: true, force: true });
  }
});
