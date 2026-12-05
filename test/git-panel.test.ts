import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";

const overview = {
  branch: "feature",
  upstream: "origin/feature",
  ahead: 2,
  behind: 1,
  changed: { staged: 3, unstaged: 4, untracked: 5 },
  commits: [{ sha: "abc123", subject: "Add Git screen", when: "an hour ago" }],
  branches: ["feature", "main"],
};
const pr = {
  number: 7,
  title: "Git screen",
  head: "feature",
  base: "main",
  draft: true,
  review: "changes requested",
  checks: { passed: 2, pending: 1, failed: 1, failing: ["unit tests"] },
};
function host(api: object) {
  const state: any[] = [];
  const refs: any[] = [];
  let cursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  const effects: { deps: unknown[]; cleanup?: () => void }[] = [];
  const pending: (() => void)[] = [];
  const exports: any = {};
  const source = ts.transpileModule(
    readFileSync("src/renderer/git-panel.tsx", "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  ).outputText;
  runInNewContext(source, {
    exports,
    window: { cobble: api },
    require(id: string) {
      if (id.endsWith(".css")) return {};
      if (id === "./open-file") return { openFileInApp: () => undefined };
      if (id === "react/jsx-runtime") return jsxRuntime;
      if (id === "react")
        return {
          useState(initial: any) {
            const index = cursor++;
            if (!(index in state)) state[index] = initial;
            return [
              state[index],
              (next: any) => {
                state[index] =
                  typeof next === "function" ? next(state[index]) : next;
              },
            ];
          },
          useRef(initial: any) {
            const index = refCursor++;
            return (refs[index] ??= { current: initial });
          },
          useEffect(fn: () => (() => void) | void, deps: unknown[]) {
            const index = effectCursor++;
            if (
              !effects[index] ||
              deps.some((value, i) => value !== effects[index].deps[i])
            ) {
              effects[index]?.cleanup?.();
              effects[index] = { deps };
              pending.push(() => {
                effects[index].cleanup = fn() || undefined;
              });
            }
          },
        };
      throw Error(id);
    },
  });
  function tree(teamId = "team-explicit") {
    cursor = refCursor = effectCursor = 0;
    const result = exports.GitPanelContent({ teamId, api });
    pending.splice(0).forEach((fn) => fn());
    return result;
  }
  function find(label: string, node: any = tree()): any {
    if (Array.isArray(node))
      return node.map((child) => find(label, child ?? null)).find(Boolean);
    if (!React.isValidElement<any>(node)) return;
    if (node.props.children === label || node.props.role === label)
      return node.props;
    return find(label, node.props.children ?? null);
  }
  return {
    tree,
    find,
    html: () => renderToStaticMarkup(tree()),
    unmount: () => effects.forEach((effect) => effect.cleanup?.()),
    entry: () => exports.GitPanel({ teamId: "team-explicit" }),
  };
}
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
function fake() {
  const calls: unknown[][] = [];
  return {
    calls,
    api: {
      teamGit: async (id: string) => {
        calls.push(["git", id]);
        return { ok: true, overview };
      },
      teamPullRequests: async (id: string) => {
        calls.push(["prs", id]);
        return { ok: true, pullRequests: [pr] };
      },
      teamFixCi: async (...args: unknown[]) => {
        calls.push(["ci", ...args]);
        return "CI fix started.";
      },
      teamFixReviewComments: async (...args: unknown[]) => {
        calls.push(["review", ...args]);
        return "Review fix started.";
      },
      teamOpenPullRequest: async (...args: unknown[]) => {
        calls.push(["open", ...args]);
        return "Pull request opened.";
      },
    },
  };
}
test("fake Git and PR details render, and Git entry keys the explicit team", async () => {
  const { api } = fake();
  const view = host(api);
  view.tree();
  await flush();
  const html = view.html();
  for (const text of [
    "feature",
    "origin/feature",
    "2 ahead",
    "1 behind",
    "3 staged",
    "4 unstaged",
    "5 new files",
    "abc123",
    "Add Git screen",
    "an hour ago",
    "main",
    "#7",
    "draft",
    "feature into main; changes requested",
    "2 passed",
    "1 running",
    "1 failing",
    "unit tests",
  ])
    assert.ok(html.includes(text), text);
  assert.equal(view.entry().key, "team-explicit");
});
test("missing gh setup hint preserves usable Git", async () => {
  const { api } = fake();
  api.teamPullRequests = async () =>
    ({
      ok: false,
      error: "Install GitHub CLI, then run gh auth login.",
    }) as any;
  const view = host(api);
  view.tree();
  await flush();
  assert.match(view.html(), /Install GitHub CLI, then run gh auth login/);
  assert.match(view.html(), /abc123/);
  assert.equal(view.find("Open a pull request").disabled, false);
});
test("cancel never creates a PR; confirmation calls once with explicit team and head; both fixes route correctly", async () => {
  const { api, calls } = fake();
  const view = host(api);
  view.tree();
  await flush();
  view.find("Open a pull request").onClick();
  assert.equal(view.find("dialog")["aria-modal"], "true");
  assert.match(view.html(), /Head: feature/);
  assert.ok(view.html().includes("Use the repository&#x27;s default base branch."));
  assert.equal(calls.filter((call) => call[0] === "open").length, 0);
  view.find("Cancel").onClick();
  assert.equal(view.find("dialog"), undefined);
  assert.equal(calls.filter((call) => call[0] === "open").length, 0);
  view.find("Open a pull request").onClick();
  const confirm = view.find("Confirm opening pull request").onClick;
  confirm();
  confirm();
  await flush();
  assert.equal(
    JSON.stringify(calls.filter((call) => call[0] === "open")),
    JSON.stringify([
      ["open", "team-explicit", { head: "feature", confirmed: true }],
    ]),
  );
  assert.match(view.html(), /Pull request opened/);
  view.find("Fix CI").onClick();
  await flush();
  assert.match(view.html(), /CI fix started/);
  view.find("Fix review comments").onClick();
  await flush();
  assert.match(view.html(), /Review fix started/);
  assert.ok(
    calls.some(
      (call) =>
        JSON.stringify(call) === JSON.stringify(["ci", "team-explicit", 7]),
    ),
  );
  assert.ok(
    calls.some(
      (call) =>
        JSON.stringify(call) === JSON.stringify(["review", "team-explicit", 7]),
    ),
  );
});
test("unmounted prior team ignores pending Git, PR and action responses", async () => {
  const { api } = fake();
  let git!: (value: any) => void;
  let prs!: (value: any) => void;
  api.teamGit = () =>
    new Promise((resolve) => {
      git = resolve;
    });
  api.teamPullRequests = () =>
    new Promise((resolve) => {
      prs = resolve;
    });
  const old = host(api);
  old.tree("old-team");
  await flush();
  old.unmount();
  const current = host(fake().api);
  current.tree("new-team");
  await flush();
  git({ ok: true, overview: { ...overview, branch: "STALE" } });
  prs({ ok: true, pullRequests: [{ ...pr, title: "STALE" }] });
  await flush();
  assert.doesNotMatch(old.html(), /STALE/);
  assert.doesNotMatch(current.html(), /STALE/);
});

test("Git loads independently while GitHub waits; refresh retains data and errors allow retry", async () => {
  const { api } = fake();
  let release!: (value: any) => void;
  api.teamPullRequests = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const view = host(api);
  view.tree();
  await flush();
  assert.match(view.html(), /abc123/);
  assert.match(view.html(), /Loading pull requests/);
  release({ ok: true, pullRequests: [] });
  await flush();
  assert.match(view.html(), /No open pull requests/);
  api.teamGit = async () => {
    throw new Error("Git could not read this folder.");
  };
  view.find("Refresh Git and pull requests").onClick();
  view.tree();
  await flush();
  assert.match(view.html(), /Git could not read this folder/);
  assert.match(view.html(), /abc123/);
  assert.equal(view.find("Open a pull request").disabled, true);
});

test("fix errors are visible, duplicate actions are blocked, and stale action results are ignored", async () => {
  const { api, calls } = fake();
  let reject!: (error: Error) => void;
  api.teamFixCi = async (...args: unknown[]) => {
    calls.push(["ci", ...args]);
    return new Promise<string>((_resolve, failure) => {
      reject = failure;
    });
  };
  const view = host(api);
  view.tree();
  await flush();
  const fix = view.find("Fix CI").onClick;
  fix();
  fix();
  assert.equal(calls.filter((call) => call[0] === "ci").length, 1);
  assert.match(view.html(), /Fixing CI for #7/);
  reject(new Error("Could not start the fix."));
  await flush();
  assert.match(view.html(), /Could not start the fix/);
  let resolve!: (value: string) => void;
  api.teamFixReviewComments = () =>
    new Promise<string>((done) => {
      resolve = done;
    });
  view.find("Fix review comments").onClick();
  view.unmount();
  resolve("STALE action");
  await flush();
  assert.doesNotMatch(view.html(), /STALE action/);
});
