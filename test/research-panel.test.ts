import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ResearchPageState } from "../src/shared/types";
import {
  ResearchPanelModel,
  type ResearchPanelApi,
} from "../src/renderer/research-panel-model";

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css"))
      return { format: "module", source: "", shortCircuit: true };
    return nextLoad(url, context);
  },
});
const { ResearchPanel, ResearchPanelView } =
  await import("../src/renderer/research-panel");
hooks.deregister();

const projectId = "project-not-team-id";
function snapshot(): ResearchPageState {
  const finding = {
    topicId: "topic-1",
    sources: ["https://example.org/sqlite", "Local benchmark notes"],
    confidence: 0.85,
    proposals: ["An unadopted suggestion is not an outcome"],
    createdAt: "2026-11-20T12:00:00Z",
    pinned: false,
    dismissed: false,
  };
  return {
    topics: [
      {
        id: "topic-1",
        question: "How can SQLite reads become faster?",
        why: "Reduce time spent waiting for results",
        priority: 1,
        status: "researching",
        origin: "user",
        createdAt: "2026-11-20T11:00:00Z",
      },
    ],
    findings: [
      {
        ...finding,
        id: "finding-plan",
        text: "An index improves lookup time.",
        outcomes: [
          {
            kind: "plan-item",
            planItemId: "real-plan-item-42",
            label: "Add the lookup index",
          },
        ],
      },
      {
        ...finding,
        id: "finding-merged",
        text: "Batching reduces transaction overhead.",
        outcomes: [
          {
            kind: "merged-change",
            commit: "abc1234567890",
            label: "Batch writes",
          },
        ],
      },
      {
        ...finding,
        id: "finding-none",
        text: "More measurements are needed.",
        outcomes: [],
      },
    ],
  };
}

function fixture() {
  let state = snapshot();
  let failure = false;
  const calls: unknown[][] = [];
  const api: ResearchPanelApi = {
    researchPage: async (project) => {
      calls.push(["load", project]);
      return structuredClone(state);
    },
    setResearchFindingPinned: async (project, id, pinned) => {
      calls.push(["pin", project, id, pinned]);
      if (failure) throw new Error("Persistence unavailable");
      state = {
        ...state,
        findings: state.findings.map((f) =>
          f.id === id ? { ...f, pinned } : f,
        ),
      };
      return structuredClone(state);
    },
    dismissResearchFinding: async (project, id) => {
      calls.push(["dismiss", project, id]);
      if (failure) throw new Error("Persistence unavailable");
      state = {
        ...state,
        findings: state.findings.map((f) =>
          f.id === id ? { ...f, dismissed: true } : f,
        ),
      };
      return structuredClone(state);
    },
  };
  return {
    model: new ResearchPanelModel(api, projectId),
    api,
    calls,
    backgroundFinding: () => {
      state.findings.push({
        ...state.findings[2],
        id: "background",
        text: "New background finding",
      });
    },
    fail: () => {
      failure = true;
    },
  };
}
const render = (model: ResearchPanelModel) =>
  renderToStaticMarkup(
    React.createElement(ResearchPanelView, { model, onOpenPlanItem: () => {} }),
  );

// Inspect the view's real controls without installing a DOM or running effects.
function controls(
  node: React.ReactNode,
): React.ReactElement<Record<string, unknown>>[] {
  const result: React.ReactElement<Record<string, unknown>>[] = [];
  React.Children.forEach(node, (child) => {
    if (!React.isValidElement<Record<string, unknown>>(child)) return;
    if (child.type === "button" || child.type === "a") result.push(child);
    result.push(...controls(child.props.children as React.ReactNode));
  });
  return result;
}

test("connected ResearchPanel retains the projectId-only public entry contract", () => {
  const element = React.createElement(ResearchPanel, { projectId });
  assert.equal(element.props.projectId, projectId);
});

test("loaded research renders topics, finding text, source labels and destinations, and confidence", async () => {
  const f = fixture();
  await f.model.load();
  assert.equal(f.model.loaded, true);
  assert.deepEqual(f.calls, [["load", projectId]]);
  const html = render(f.model);
  assert.match(html, /How can SQLite reads become faster\?/);
  for (const finding of snapshot().findings)
    assert.ok(html.includes(finding.text));
  assert.match(html, /href="https:\/\/example.org\/sqlite"/);
  assert.match(html, /https:\/\/example.org\/sqlite<\/a>/);
  assert.match(html, /Local benchmark notes/);
  assert.match(html, /85\s*%|0\.85/);
});

test("recorded outcomes render a usable plan action, merged reference, and explicit no-result state", async () => {
  const f = fixture();
  await f.model.load();
  const opened: string[] = [];
  const tree = ResearchPanelView({
    model: f.model,
    onOpenPlanItem: (id) => opened.push(id),
  });
  const html = render(f.model);
  assert.match(html, /Add the lookup index/);
  assert.match(html, /Batch writes/);
  assert.match(html, /abc1234/);
  assert.match(html, /No recorded result/i);
  const action = controls(tree).find((element) =>
    renderToStaticMarkup(element).includes("Add the lookup index"),
  );
  assert.ok(action, "the plan outcome must be a button or link");
  assert.equal(typeof action.props.onClick, "function");
  (action.props.onClick as (event: { preventDefault(): void }) => void)({
    preventDefault() {},
  });
  assert.deepEqual(opened, ["real-plan-item-42"]);
});

test("pin and unpin persist the selected finding and refresh visible state", async () => {
  const f = fixture();
  await f.model.load();
  assert.doesNotMatch(render(f.model), />Unpin(?: finding)?</i);
  await clickControl(f.model, "Pin");
  assert.deepEqual(f.calls.at(-1), ["pin", projectId, "finding-plan", true]);
  assert.equal(f.model.state.findings[0].pinned, true);
  assert.match(render(f.model), /Unpin/i);
  await clickControl(f.model, "Unpin");
  assert.deepEqual(f.calls.at(-1), ["pin", projectId, "finding-plan", false]);
  assert.equal(f.model.state.findings[0].pinned, false);
  assert.doesNotMatch(render(f.model), /Unpin/i);
  assert.equal(f.model.pending, false);
});

test("dismiss persists and labels the retained finding while removing its mutation controls", async () => {
  const f = fixture();
  await f.model.load();
  const before = controls(
    ResearchPanelView({ model: f.model, onOpenPlanItem: () => {} }),
  );
  await clickControl(f.model, "Dismiss", 2);
  assert.deepEqual(f.calls.at(-1), ["dismiss", projectId, "finding-none"]);
  assert.equal(
    f.model.state.findings.find((finding) => finding.id === "finding-none")
      ?.dismissed,
    true,
  );
  const html = render(f.model);
  assert.match(html, /More measurements are needed/);
  assert.match(html, /Dismissed/i);
  const after = controls(
    ResearchPanelView({ model: f.model, onOpenPlanItem: () => {} }),
  );
  const mutations = (elements: ReturnType<typeof controls>) =>
    elements.filter((element) =>
      /Pin|Unpin|Dismiss/.test(renderToStaticMarkup(element)),
    ).length;
  assert.equal(mutations(after), mutations(before) - 2);
  assert.equal(f.model.pending, false);
});

test("failed mutations retain persisted state, expose an error, and release pending state", async () => {
  for (const operation of ["pin", "dismiss"] as const) {
    const f = fixture();
    await f.model.load();
    const previous = structuredClone(f.model.state);
    f.fail();
    if (operation === "pin") await f.model.setPinned("finding-plan", true);
    else await f.model.dismiss("finding-plan");
    assert.deepEqual(f.model.state, previous);
    assert.equal(f.model.pending, false);
    assert.ok(f.model.error);
    assert.match(render(f.model), /role="alert"/);
  }
});

async function clickControl(
  model: ResearchPanelModel,
  label: string,
  index = 0,
) {
  const tree = ResearchPanelView({ model, onOpenPlanItem: () => {} });
  const action = controls(tree).filter(
    (element) => element.props.children === label,
  )[index];
  assert.ok(action, label + " control must be rendered");
  assert.equal(action.props.disabled, false);
  (action.props.onClick as () => void)();
  // The handlers deliberately return void; drain the model's async update.
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("mounted ResearchPanel reloads on background changes and unsubscribes on cleanup", async () => {
  const f = fixture();
  const effects: (() => void | (() => void))[] = [];
  let listener: (() => void) | undefined;
  let unsubscribed = false;
  let renders = 0;
  const api = {
    ...f.api,
    onChange: (callback: () => void) => {
      listener = callback;
      return () => {
        listener = undefined;
        unsubscribed = true;
      };
    },
  };
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: {
        H: unknown;
      };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const previousDispatcher = internals.H;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { cobble: api },
  });
  internals.H = {
    useState: () => [
      0,
      () => {
        renders++;
      },
    ],
    useContext: () => () => {},
    useMemo: (create: () => unknown) => create(),
    useEffect: (effect: () => void | (() => void)) => {
      effects.push(effect);
    },
  };
  try {
    const panel = ResearchPanel({ projectId });
    const cleanup = effects[0]();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(f.calls, [["load", projectId]]);
    assert.doesNotMatch(renderToStaticMarkup(panel), /New background finding/);
    f.backgroundFinding();
    assert.ok(listener);
    listener();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(f.calls, [
      ["load", projectId],
      ["load", projectId],
    ]);
    assert.match(renderToStaticMarkup(panel), /New background finding/);
    assert.equal(
      renders,
      4,
      "each load requests renders for pending and completed state",
    );
    assert.equal(typeof cleanup, "function");
    if (typeof cleanup === "function") cleanup();
    assert.equal(unsubscribed, true);
    assert.equal(listener, undefined);
  } finally {
    internals.H = previousDispatcher;
    if (previousWindow)
      Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
