import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import React from "react";
import ts from "typescript";
import { redactSecrets } from "../src/core/team/project-memory";

function host(
  submit: (input: any) => Promise<any>,
  picker = async (): Promise<string | null> => "/project",
) {
  const state: any[] = [];
  let cursor = 0,
    closed = 0;
  const exports: any = {};
  runInNewContext(
    ts.transpileModule(
      readFileSync("src/renderer/project-setup-dialog.tsx", "utf8"),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          jsx: ts.JsxEmit.ReactJSX,
        },
      },
    ).outputText,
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
        if (id === "./modal-shell") return { ModalShell: "modal" };
        if (id.endsWith("project-memory")) return { redactSecrets };
        if (id.endsWith(".css")) return {};
        throw new Error(id);
      },
    },
  );
  const tree = () => {
    cursor = 0;
    return exports.ProjectSetupDialog({
      onClose: () => closed++,
      chooseFolder: picker,
      onSubmit: submit,
    });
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

test("new project validates, submits each starter and displays the map until dismissal", async () => {
  for (const starter of ["empty", "node-typescript", "react-vite", "python"]) {
    const calls: any[] = [];
    const h = host(async (input) => {
      calls.push(input);
      return result;
    });
    await h.send();
    assert.equal(calls.length, 0);
    assert.ok(h.all().some((n) => n.props.role === "alert"));
    h.change("name", " Example ");
    h.change("description", " A project ");
    h.change("starter", starter);
    await h.find("Choose folder").onClick();
    await h.send();
    assert.equal(
      JSON.stringify(calls[0]),
      JSON.stringify({
        name: "Example",
        folder: "/project",
        kind: "new",
        description: "A project",
        starter,
      }),
    );
    assert.equal(h.closed(), 0);
    const text = JSON.stringify(h.tree());
    for (const value of [
      "npm start",
      "No command found.",
      "src/index.ts",
      "Dependencies have not been installed",
    ])
      assert.ok(text.includes(value));
    h.find("Done").onClick();
    assert.equal(h.closed(), 1);
  }
});

test("imports switch source, validate URLs and preserve values after actionable errors", async () => {
  const calls: any[] = [];
  let fail = true;
  const h = host(async (input) => {
    calls.push(input);
    if (fail) throw new Error("Configure your Git identity and retry.");
    return result;
  });
  h.all()
    .find((n) => n.props.type === "radio" && n.props.checked === false)!
    .props.onChange();
  h.change("name", "Imported");
  await h.find("Choose folder").onClick();
  await h.send();
  assert.equal(calls[0].kind, "import-local");
  assert.equal(h.find("name").value, "Imported");
  assert.ok(JSON.stringify(h.tree()).includes("Configure your Git identity"));
  h.all()
    .filter((n) => n.props.type === "radio")
    .at(-1)!
    .props.onChange();
  for (const url of [
    "http://github.com/a/b",
    "https://user:pass@github.com/a/b",
    "https://example.com/a/b",
    "https://github.com/a",
  ]) {
    h.change("url", url);
    await h.send();
    assert.equal(calls.length, 1);
  }
  h.change("url", "https://github.com/a/b");
  fail = false;
  await h.send();
  assert.equal(calls[1].kind, "import-github");
  assert.equal(calls[1].url, "https://github.com/a/b");
});

test("pending submissions block repeated calls and dismissal, then allow recovery", async () => {
  let reject!: (reason: Error) => void,
    calls = 0;
  const h = host(() => {
    calls++;
    return new Promise((_, no) => {
      reject = no;
    });
  });
  h.change("name", "Example");
  h.change("description", "Description");
  await h.find("Choose folder").onClick();
  const pending = h.send();
  await h.send();
  h.tree().props.onClose();
  assert.equal(calls, 1);
  assert.equal(h.closed(), 0);
  assert.equal(h.find("form")["aria-busy"], true);
  reject(new Error("Git is missing. Install Git and retry."));
  await pending;
  assert.equal(h.find("name").value, "Example");
  assert.equal(h.find("folder").value, "/project");
  assert.equal(h.find("form")["aria-busy"], false);
});

test("cancelled and failed folder picking preserve the selected folder", async () => {
  let selection: string | null = "/original",
    throws = false;
  const h = host(
    async () => result,
    async () => {
      if (throws) throw new Error("Choose a readable folder.");
      return selection;
    },
  );
  await h.find("Choose folder").onClick();
  selection = null;
  await h.find("Choose folder").onClick();
  assert.equal(h.find("folder").value, "/original");
  throws = true;
  await h.find("Choose folder").onClick();
  assert.ok(JSON.stringify(h.tree()).includes("Choose a readable folder"));
  assert.equal(h.find("folder").value, "/original");
});

test("all editable fields have associated labels and required inputs", async () => {
  const h = host(async () => result);
  const verify = () => {
    for (const input of h
      .all()
      .filter(
        (n) => ["input", "select"].includes(n.type) && n.props.type !== "radio",
      )) {
      assert.ok(
        h
          .all()
          .some(
            (n) => n.type === "label" && n.props.htmlFor === input.props.id,
          ),
      );
      if (input.type === "input") assert.equal(input.props.required, true);
    }
    assert.equal(h.all().filter((n) => n.type === "option").length, 4);
  };
  verify();
  assert.ok(
    JSON.stringify(h.tree()).includes("Dependencies are not installed"),
  );
});
