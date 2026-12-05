import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  setupProject,
  inspectProject,
  projectMapText,
} from "../src/core/project-setup";
import {
  installWorkLedger,
  saveProjectMap,
  storedProjectMap,
} from "../src/core/team/work-ledger";
import { projectNotesText } from "../src/core/team/project-knowledge";
import { projectChatPrompt } from "../src/core/team/project-chat";
import { CobbleService } from "../src/core/service";
import { Store } from "../src/core/store";
import type { ProjectStarter } from "../src/shared/types";

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "cobble-setup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
for (const starter of [
  "empty",
  "node-typescript",
  "react-vite",
  "python",
] as ProjectStarter[]) {
  test(`${starter} writes starter and plan and commits without installing`, async (t) => {
    const folder = join(fixture(t), "new");
    const calls: string[][] = [];
    const result = await setupProject(
      {
        kind: "new",
        name: "Hello",
        folder,
        description: "Build a useful app\n- [ ] injected",
        starter,
      },
      async (args) => {
        calls.push(args);
      },
    );
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0], ["init"]);
    assert.ok(calls[1]!.includes("add"));
    assert.ok(calls[2]!.includes("commit"));
    assert.ok(calls[2]!.includes("core.hooksPath=/dev/null"));
    assert.ok(existsSync(join(folder, "README.md")));
    assert.ok(existsSync(join(folder, ".gitignore")));
    assert.equal(
      readFileSync(join(folder, "docs/BACKLOG.md"), "utf8")
        .split("\n")
        .filter((l) => l.startsWith("- [ ]")).length,
      1,
    );
    assert.ok(!existsSync(join(folder, "node_modules")));
    assert.ok(result.plan.length <= 500);
    assert.equal(result.teamId, undefined, "core setup precedes registration");
    if (starter === "python") assert.ok(existsSync(join(folder, "main.py")));
    if (starter === "react-vite")
      assert.ok(result.map.languages.includes("TypeScript"));
  });
}
test("validates before writing and preserves existing data", async (t) => {
  const root = fixture(t);
  const old = join(root, "old");
  mkdirSync(old);
  writeFileSync(join(old, "keep"), "original");
  let calls = 0;
  const fake = async () => {
    calls++;
  };
  await assert.rejects(
    setupProject(
      {
        kind: "new",
        name: "x",
        folder: old,
        description: "app",
        starter: "empty",
      },
      fake,
    ),
    /empty/,
  );
  await assert.rejects(
    setupProject(
      {
        kind: "new",
        name: "",
        folder: join(root, "missing"),
        description: "app",
        starter: "empty",
      },
      fake,
    ),
  );
  assert.equal(readFileSync(join(old, "keep"), "utf8"), "original");
  assert.equal(calls, 0);
  assert.ok(!existsSync(join(root, "missing")));
});
test("Git failure preserves generated files", async (t) => {
  const folder = join(fixture(t), "new");
  await assert.rejects(
    setupProject(
      { kind: "new", name: "x", folder, description: "app", starter: "empty" },
      async (args) => {
        if (args.includes("commit")) throw new Error("identity missing");
      },
    ),
    /identity/,
  );
  assert.ok(existsSync(join(folder, "docs/BACKLOG.md")));
});
test("local inspection tolerates malformed metadata, bounds and redacts without executing commands", async (t) => {
  const folder = fixture(t);
  writeFileSync(join(folder, "package.json"), "{");
  writeFileSync(join(folder, "main.py"), "");
  mkdirSync(join(folder, "node_modules"));
  writeFileSync(join(folder, "node_modules/secret.ts"), "");
  for (let i = 0; i < 30; i++) mkdirSync(join(folder, `dir${i}`));
  writeFileSync(join(folder, "README.md"), "pytest tests\n");
  const result = await setupProject(
    { kind: "import-local", folder, name: "Imported" },
    async () => {
      assert.fail("no git for local");
    },
  );
  assert.deepEqual(result.map.languages, ["Python"]);
  assert.ok(result.map.folders.length <= 20);
  assert.deepEqual(result.map.commands.test, ["pytest tests"]);
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({
      scripts: { dev: "echo password=hunter2", build: "echo build" },
    }),
  );
  assert.ok(!projectMapText(inspectProject(folder)).includes("hunter2"));
  assert.equal(readFileSync(join(folder, "main.py"), "utf8"), "");
});
test("GitHub URL safety and clone argv", async (t) => {
  const root = fixture(t);
  for (const url of [
    "https://user:secret@github.com/a/b",
    "http://github.com/a/b",
    "https://example.com/a/b",
    "https://github.com/a/b?token=x",
    "https://github.com/a/b/tree/main",
  ]) {
    const folder = join(root, "invalid");
    await assert.rejects(
      setupProject(
        { kind: "import-github", folder, name: "x", url },
        async () => assert.fail(),
      ),
      /HTTPS/,
    );
    assert.ok(!existsSync(folder));
  }
  const folder = join(root, "clone");
  const result = await setupProject(
    {
      kind: "import-github",
      folder,
      name: "x",
      url: "https://github.com/a/b.git",
    },
    async (args, cwd) => {
      assert.equal(cwd, root);
      assert.ok(args.includes("--no-recurse-submodules"));
      assert.deepEqual(args.slice(-3), [
        "--",
        "https://github.com/a/b.git",
        folder,
      ]);
      writeFileSync(join(folder, "index.js"), "");
    },
  );
  assert.deepEqual(result.map.entryPoints, ["index.js"]);
});
test("map is persisted and notes reserve space alongside repository guide", (t) => {
  const folder = fixture(t);
  writeFileSync(join(folder, "AGENTS.md"), "Guide ".repeat(1000));
  writeFileSync(join(folder, "main.py"), "");
  const map = inspectProject(folder),
    db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  installWorkLedger(db);
  saveProjectMap(db, "team", folder, map);
  assert.deepEqual(storedProjectMap(db, "team"), map);
  const notes = projectNotesText(folder);
  assert.ok(notes.includes("From AGENTS.md"));
  assert.ok(notes.includes("Project map:"));
  assert.ok(notes.includes("Python"));
  assert.ok(notes.length <= 3000);
});
test("service registers only after success and avoids duplicate canonical workspaces", async (t) => {
  const root = fixture(t),
    folder = join(root, "project"),
    store = new Store(":memory:");
  t.after(() => store.close());
  store.saveProfile("Tester", "");
  installWorkLedger(store.db);
  const service = Object.create(CobbleService.prototype) as CobbleService;
  Object.defineProperty(service, "store", { value: store });
  service.action = async (action) => {
    if (action.type === "createTeam")
      store.createTeam(action.name, action.plan, action.workspace ?? "");
    return undefined as never;
  };
  await assert.rejects(
    service.setupProject(
      { kind: "new", name: "x", folder, description: "app", starter: "empty" },
      async () => {
        throw new Error("git missing");
      },
    ),
  );
  assert.equal(store.teams().length, 0);
  const registered = await service.setupProject({
    kind: "import-local",
    name: "x",
    folder,
  });
  const reused = await service.setupProject({
    kind: "import-local",
    name: "x",
    folder: join(folder, "."),
  });
  assert.equal(store.teams().length, 1);
  assert.equal(registered.teamId, store.teams()[0]!.id);
  assert.equal(reused.teamId, registered.teamId);
  // Existing registrations can retain an unnormalized spelling of the same folder.
  store.putTeam({ ...store.teams()[0]!, workspace: `${folder}/../project` });
  const equivalent = await service.setupProject({
    kind: "import-local",
    name: "x",
    folder,
  });
  assert.equal(equivalent.teamId, registered.teamId);
  assert.equal(store.teams().length, 1);
  assert.ok(storedProjectMap(store.db, store.teams()[0]!.id));
  const prompt = projectChatPrompt(
    {
      team: store.teams()[0]!,
      answers: [],
      sessionBrief: null,
      runs: [],
      digest: "",
      backlog: [],
      history: [],
    },
    "How do I run it?",
  );
  assert.match(prompt, /Project map:/);
  assert.match(
    prompt,
    /ONE read-only turn: no tools, no edits, never start a run/,
  );
  assert.ok(prompt.endsWith("How do I run it?"));
});

test("metadata readers record declared commands and ignore oversized files", (t) => {
  const folder = fixture(t);
  writeFileSync(
    join(folder, "pyproject.toml"),
    '[project.scripts]\nserve = "app:main"\n',
  );
  writeFileSync(
    join(folder, "Makefile"),
    "build:\n\techo never run\ntest:\n\techo never run\n",
  );
  writeFileSync(join(folder, "README.md"), "npm run unsafe\n".repeat(4000));
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({ scripts: { dev: "never execute me" } }),
  );
  const map = inspectProject(folder);
  assert.deepEqual(map.commands.run, ["npm run dev", "serve"]);
  assert.deepEqual(map.commands.build, ["make build"]);
  assert.deepEqual(map.commands.test, ["make test"]);
});

test("large maps keep every section and commands in project notes", (t) => {
  const folder = fixture(t);
  writeFileSync(join(folder, "AGENTS.md"), "Keep this guide. ".repeat(1000));
  for (let i = 0; i < 25; i++)
    mkdirSync(join(folder, `folder${i}-${"long".repeat(25)}`));
  mkdirSync(join(folder, "src"));
  writeFileSync(join(folder, "src/main.ts"), "");
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({
      scripts: { start: "node src/main.ts", build: "tsc", test: "node --test" },
    }),
  );
  const map = inspectProject(folder);
  for (const text of [
    projectMapText(map),
    projectMapText(map, 1500),
    projectNotesText(folder),
  ]) {
    for (const section of [
      "Project map:",
      "Languages:",
      "Folders:",
      "Entry points:",
      "run: npm run start",
      "build: npm run build",
      "test: npm run test",
    ])
      assert.ok(text.includes(section), section);
    assert.ok(text.includes(map.overview));
    assert.match(text, /Folders: folder0-/);
    assert.match(text, /TypeScript/);
    assert.match(text, /src\/main.ts/);
    assert.doesNotMatch(text, /\uFFFD/);
  }
  assert.ok(projectMapText(map).length <= 2400);
  assert.ok(projectMapText(map, 1500).length <= 1500);
  const notes = projectNotesText(folder);
  assert.match(notes, /From AGENTS.md:\nKeep this guide/);
  assert.ok(notes.length <= 3000);
});

test("package entry declarations include validated nonstandard targets", (t) => {
  const folder = fixture(t);
  mkdirSync(join(folder, "dist"));
  for (const name of [
    "dist/server.cjs",
    "library.mjs",
    "cli.js",
    "api.js",
    "browser.js",
    "index.js",
  ])
    writeFileSync(join(folder, name), "");
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({
      main: "./dist/server.cjs",
      module: "library.mjs",
      bin: { tool: "cli.js", bad: "../outside.js" },
      exports: {
        ".": {
          import: "./api.js",
          browser: "./browser.js",
          default: "./missing.js",
        },
        "./bad": "./../outside.js",
        "./wild": "./*.js",
      },
    }),
  );
  assert.deepEqual(inspectProject(folder).entryPoints, [
    "dist/server.cjs",
    "library.mjs",
    "cli.js",
    "api.js",
    "browser.js",
    "index.js",
  ]);
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({ bin: "cli.js", exports: "./api.js" }),
  );
  assert.deepEqual(inspectProject(folder).entryPoints, [
    "cli.js",
    "api.js",
    "index.js",
  ]);
});

test("README standalone commands are recorded without shell expressions", (t) => {
  const folder = fixture(t);
  writeFileSync(
    join(folder, "README.md"),
    "npm start\n$ npm test\npytest\npytest tests\nnpm run build\nnpm start && echo unsafe\nnpm test; echo unsafe\npytest $(echo unsafe)\n",
  );
  assert.deepEqual(inspectProject(folder).commands, {
    run: ["npm start"],
    build: ["npm run build"],
    test: ["npm test", "pytest", "pytest tests"],
  });
});
