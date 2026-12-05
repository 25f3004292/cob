import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createChatScroll } from "../src/renderer/chat-scroll";
import { pageMessages } from "../src/renderer/chat-scale";

const element = () => ({ scrollTop: 0, scrollHeight: 2000, clientHeight: 400 });

test("first visit and bottom revisit follow current content, including later layout", () => {
  const el = element();
  const first = createChatScroll("bottom", "you");
  first.layout(el, true, 200, 100);
  assert.equal(el.scrollTop, 1600);
  first.capture(el, 200, 100);
  const revisit = createChatScroll("bottom", "you");
  el.scrollTop = 0;
  el.scrollHeight = 2400;
  revisit.layout(el, true, 200, 101);
  assert.equal(el.scrollTop, 2000);
  el.scrollHeight = 2600;
  revisit.layout(el, true, 200, 102);
  assert.equal(el.scrollTop, 2200);
});

test("history survives remount and delayed loading without following new messages", () => {
  const el = element();
  const first = createChatScroll("history", "you");
  first.layout(el, true, 400, 500);
  el.scrollTop = 380;
  first.capture(el, 400, 500);
  const loading = createChatScroll("history", "you");
  const empty = { scrollTop: 0, scrollHeight: 400, clientHeight: 400 };
  loading.layout(empty, false, 400, 0);
  loading.capture(empty, 400, 0);
  const revisit = createChatScroll("history", "you");
  assert.equal(
    revisit.limit(510),
    410,
    "keep the same oldest visible message when messages arrive",
  );
  el.scrollTop = 0;
  revisit.layout(el, true, 410, 510);
  assert.equal(el.scrollTop, 380);
  el.scrollHeight += 500;
  revisit.layout(el, true, 411, 511);
  assert.equal(el.scrollTop, 380);
  el.scrollHeight = 600;
  revisit.layout(el, true, 411, 10);
  assert.equal(
    el.scrollTop,
    200,
    "shortened history clamps to available content",
  );
});

test("projects and views have separate session positions", () => {
  const el = element();
  const a = createChatScroll("isolation-a", "you");
  a.layout(el, true, 200, 50);
  el.scrollTop = 123;
  a.capture(el, 200, 50);
  for (const [project, view] of [
    ["isolation-b", "you"],
    ["isolation-a", "team"],
  ]) {
    createChatScroll(project!, view!).layout(el, true, 200, 50);
    assert.equal(el.scrollTop, 1600);
  }
  createChatScroll("isolation-a", "you").layout(el, true, 200, 50);
  assert.equal(el.scrollTop, 123);
});

// Execute the component's actual scroll effects with the renderer VM convention.
// This exercises mount/layout/scroll/cleanup without adding a DOM dependency.
test("TeamChat effects capture on departure and restore after a delayed remount", () => {
  const source = readFileSync("src/renderer/team-chat.tsx", "utf8");
  const from = source.indexOf("  const scroll = React.useMemo");
  const effects = source.slice(from, source.indexOf("  const needsNow", from));
  function mount(loaded: boolean, height = 2000) {
    const listeners = new Map<string, () => void>();
    const cleanups: (() => void)[] = [];
    const el = {
      ...element(),
      scrollHeight: height,
      children: [],
      addEventListener: (name: string, fn: () => void) =>
        listeners.set(name, fn),
      removeEventListener: (name: string) => listeners.delete(name),
    };
    const context = {
      React: { useMemo: (fn: () => unknown) => fn() },
      useRef: (current: unknown) => ({ current }),
      useLayoutEffect: (fn: () => (() => void) | undefined) => {
        const cleanup = fn();
        if (cleanup) cleanups.push(cleanup);
      },
      createChatScroll,
      projectId: "actual-effects",
      view: "you",
      limit: 200,
      filtered: loaded ? Array(100).fill(null) : [],
      pageMessages,
      list: { current: el },
      restore: { current: null },
      messages: [],
      streaming: "",
      loaded,
      selected: null,
    };
    runInNewContext(
      ts.transpile(effects, { target: ts.ScriptTarget.ES2023 }),
      context,
    );
    return {
      el,
      scroll: () => listeners.get("scroll")?.(),
      unmount: () => cleanups.forEach((fn) => fn()),
    };
  }
  const first = mount(true);
  assert.equal(first.el.scrollTop, 1600);
  first.el.scrollTop = 270;
  first.scroll();
  first.unmount();
  const delayed = mount(false, 400);
  delayed.scroll();
  delayed.unmount();
  const revisit = mount(true, 2500);
  assert.equal(revisit.el.scrollTop, 270);
  revisit.unmount();
});

test("Your chat wires project identity, layout restoration and navigation capture", () => {
  const panel = readFileSync("src/renderer/team-panel.tsx", "utf8");
  const chat = readFileSync("src/renderer/team-chat.tsx", "utf8");
  assert.match(panel, /<TeamChat\s+projectId=\{teamId\}/);
  assert.match(chat, /createChatScroll\(projectId, view\)/);
  assert.match(chat, /addEventListener\("scroll", capture\)/);
  assert.match(chat, /if \(!leavingView.current\) capture\(\)/);
  assert.match(
    chat,
    /scroll.capture\(list.current, pageLimit, filtered.length\)/,
  );
  assert.match(chat, /removeEventListener\("scroll", capture\)/);
  assert.match(chat, /scroll.layout\(el, loaded, pageLimit, filtered.length\)/);
  assert.match(chat, /new ResizeObserver\(layout\)/);
});
