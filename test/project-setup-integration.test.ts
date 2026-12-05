import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import React from "react";
import ts from "typescript";
import { redactSecrets } from "../src/core/team/project-memory";

function host(
  api: any,
  picker = async (): Promise<string | null> => "/project",
) {
  const state: any[] = [];
  let cursor = 0,
    closed = 0;
  function load(file: string) {
    const exports: any = {};
    runInNewContext(
      ts.transpileModule(readFileSync(file, "utf8"), {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          jsx: ts.JsxEmit.ReactJSX,
        },
      }).outputText,
      {
        exports,
        URL,
        Error,
        require: (id: string) => {
          if (id === "react")
            return {
              useId: () => "setup",
              useState: (initial: any) => {
                const i = cursor++;
                if (!(i in state)) state[i] = initial;
                return [
                  state[i],
                  (next: any) => {
                    state[i] = next;
                  },
                ];
              },
              useRef: (initial: any) => {
                const i = cursor++;
                return (state[i] ??= { current: initial });
              },
            };
          if (id === "react/jsx-runtime")
            return {
              jsx: (type: any, props: any) => React.createElement(type, props),
              jsxs: (type: any, props: any) => React.createElement(type, props),
            };
          if (id === "./project-setup-dialog")
            return load("src/renderer/project-setup-dialog.tsx");
          if (id === "./modal-shell") return { ModalShell: "modal" };
          if (id.endsWith("project-memory")) return { redactSecrets };
          if (id.endsWith(".css")) return {};
          throw new Error(id);
        },
      },
    );
    return exports;
  }
  const flow = load("src/renderer/project-setup-flow.tsx");
  const dialog = load("src/renderer/project-setup-dialog.tsx");
  const updates: any[] = [];
  const errors: string[] = [];
  let selected = 0;
  const tree = () => {
    cursor = 0;
    const element = flow.ProjectSetupFlow({
      api: { ...api, chooseWorkspace: picker },
      onState: (value: any) => updates.push(value),
      onError: (value: string) => errors.push(value),
      onSelected: () => selected++,
      onClose: () => closed++,
    });
    return dialog.ProjectSetupDialog(element.props);
  };
  function all(node: any = tree()): any[] {
    if (Array.isArray(node)) return node.flatMap(all);
    if (!React.isValidElement(node)) return [];
    return [node, ...all((node.props as any).children ?? null)];
  }
  const find = (key: string) =>
    all().find(
      (n) =>
        n.type === key ||
        n.props.id === `setup-${key}` ||
        n.props.children === key,
    )?.props;
  return {
    tree,
    updates,
    errors,
    selected: () => selected,
    all,
    find,
    closed: () => closed,
    change: (key: string, value: string) =>
      find(key).onChange({ currentTarget: { value } }),
    send: () => find("form").onSubmit({ preventDefault() {} }),
  };
}
const result = {
  workspace: "/project",
  name: "Example",
  plan: "plan",
  map: {
    languages: ["TypeScript"],
    folders: [{ path: "src", description: "Source" }],
    entryPoints: ["src/index.ts"],
    commands: { run: ["npm start"], build: [], test: [] },
    overview: "A small project",
  },
};

function fakeApi(fail = false) {
  const calls: any[] = [];
  const state: any = {
    teams: [{ id: "registered", workspace: "/project" }],
    activeTeamId: "old",
    projects: [{ teamId: "registered", name: "Example" }],
  };
  return {
    calls,
    setupProject: async (input: any) => {
      calls.push(input);
      if (fail) throw new Error("Git identity is missing");
      return result;
    },
    state: async () => state,
    action: async (action: any) => {
      calls.push(action);
      assert.equal(action.type, "selectTeam");
      return { ...state, activeTeamId: action.teamId };
    },
  };
}
async function fill(h: ReturnType<typeof host>) {
  h.change("name", "Example");
  h.change("description", "A project");
  await h.find("Choose folder").onClick();
}
test("missing-ID compatibility registers once, refreshes and selects while preserving overview until Done", async () => {
  const api = fakeApi();
  const h = host(api);
  await fill(h);
  const first = h.send();
  await h.send();
  await first;
  assert.equal(api.calls.length, 2);
  assert.equal(api.calls[0].kind, "new");
  assert.equal(h.updates.length, 2);
  assert.equal(h.updates[1].activeTeamId, "registered");
  assert.equal(h.selected(), 1);
  assert.equal(h.closed(), 0);
  assert.ok(JSON.stringify(h.tree()).includes("A small project"));
  h.find("Done").onClick();
  assert.equal(h.closed(), 1);
});
test("picker cancellation and failed setup never refresh or select a project", async () => {
  const cancelled = fakeApi();
  const h = host(cancelled, async () => null);
  await fill(h);
  await h.send();
  assert.equal(cancelled.calls.length, 0);
  assert.equal(h.updates.length, 0);
  const failed = fakeApi(true);
  const f = host(failed);
  await fill(f);
  await f.send();
  assert.equal(failed.calls.length, 1);
  assert.equal(f.updates.length, 0);
  assert.equal(f.selected(), 0);
  assert.ok(f.find("form"));
});
test("a refresh failure after registration retains success without repeating setup", async () => {
  const api = fakeApi();
  api.state = async () => {
    throw new Error("refresh failed");
  };
  const h = host(api);
  await fill(h);
  await h.send();
  assert.equal(api.calls.length, 1);
  assert.equal(h.errors.length, 1);
  assert.ok(h.find("Done"));
  assert.equal(h.closed(), 0);
});
test("actual sidebar and first-run entry points mount setup outside selected-team content", () => {
  const main = readFileSync("src/renderer/main.tsx", "utf8");
  assert.match(
    main,
    /<AppSidebar[\s\S]*?onNewProject=\{\(\) => \{\s*setProjectSetupOpen\(true\)/,
  );
  assert.match(
    main,
    /<Teams[\s\S]*?onNewProject=\{\(\) => setProjectSetupOpen\(true\)\}/,
  );
  assert.match(main, /projectSetupOpen && \([\s\S]*?<ProjectSetupFlow/);
  const sidebar = readFileSync("src/renderer/app-sidebar.tsx", "utf8");
  assert.match(sidebar, /props.onNewProject/);
  assert.ok(
    !readFileSync("src/renderer/project-setup-dialog.tsx", "utf8").includes(
      "???",
    ),
  );
});

test("local and GitHub imports use setup API and preserve the registered team's selection", async () => {
  for (const github of [false, true]) {
    const api = fakeApi();
    api.state = async () => ({
      teams: [{ id: "registered", workspace: "/project" }],
      activeTeamId: "registered",
    });
    const h = host(api);
    h.all()
      .find((n) => n.props.type === "radio" && !n.props.checked)!
      .props.onChange();
    if (github) {
      h.all()
        .filter((n) => n.props.type === "radio")
        .at(-1)!
        .props.onChange();
      h.change("url", "https://github.com/example/project");
    }
    h.change("name", "Example");
    await h.find("Choose folder").onClick();
    await h.send();
    assert.equal(api.calls.length, 1);
    assert.equal(api.calls[0].kind, github ? "import-github" : "import-local");
    assert.equal(h.selected(), 1);
    assert.equal(h.closed(), 0);
    assert.ok(h.find("Done"));
  }
});

for (const workspace of ["/project-alias", "c:/PROJECT"]) {
  test(`import selects returned registration ID for workspace ${workspace}`, async () => {
    const api = fakeApi();
    api.setupProject = async (input: any) => {
      api.calls.push(input);
      return { ...result, workspace: "C:/project", teamId: "registered" };
    };
    api.state = async () => ({
      teams: [
        { id: "different", workspace: "C:/project" },
        { id: "registered", workspace },
      ],
      activeTeamId: "old",
    });
    const h = host(api);
    h.all()
      .find((n) => n.props.type === "radio" && !n.props.checked)!
      .props.onChange();
    h.change("name", "Example");
    await h.find("Choose folder").onClick();
    const submit = h.find("form").onSubmit;
    await Promise.all([submit({ preventDefault() {} }), submit({ preventDefault() {} })]);
    await submit({ preventDefault() {} });
    assert.equal(api.calls.filter((call) => call.kind).length, 1);
    const selections = api.calls.filter((call) => call.type);
    assert.equal(selections.length, 1);
    assert.equal(selections[0].type, "selectTeam");
    assert.equal(selections[0].teamId, "registered");
    assert.equal(h.selected(), 1);
    assert.equal(h.errors.length, 0);
    assert.equal(h.closed(), 0);
    assert.ok(h.find("Done"));
    assert.ok(JSON.stringify(h.tree()).includes("A small project"));
  });
}

test("an unavailable returned ID keeps success without selecting a workspace match or repeating setup", async () => {
  const api = fakeApi();
  api.setupProject = async (input: any) => {
    api.calls.push(input);
    return { ...result, teamId: "unavailable" };
  };
  const h = host(api);
  await fill(h);
  const submit = h.find("form").onSubmit;
  await submit({ preventDefault() {} });
  await submit({ preventDefault() {} });
  assert.equal(api.calls.length, 1);
  assert.equal(h.selected(), 0);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0], /project is ready.*selection could not be refreshed/);
  assert.equal(h.closed(), 0);
  assert.ok(h.find("Done"));
  assert.ok(JSON.stringify(h.tree()).includes("A small project"));
});
