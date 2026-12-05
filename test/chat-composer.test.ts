import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { runInNewContext } from "node:vm";
import { sendComposer } from "../src/renderer/chat-composer";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// Run the actual component send handlers with a tiny state host, as in the
// renderer's VM handler tests. No DOM or additional React test dependency.
/** The three chats of the main app (split out of main.tsx) share one send lifecycle. */
const APP_CHATS = new Set(["chat-screen.tsx", "floating-chat.tsx", "mini-chat.tsx"]);
const composers = [
  ["chat-screen.tsx", "function Chat(", "const send =", "  return ("],
  [
    "floating-chat.tsx",
    "function FloatingChat(",
    "const send =",
    "  const recipientName",
  ],
  [
    "mini-chat.tsx",
    "function StandaloneMiniChat(",
    "const send =",
    "  const recipientName",
  ],
  [
    "team-chat.tsx",
    "export function TeamChat(",
    "async function send()",
    "  async function act(",
  ],
  [
    "team-room.tsx",
    "export function TeamRoom(",
    "async function send()",
    "  return (",
  ],
] as const;

for (const [file, component, marker, end] of composers) {
  function host(initial: string, voice = false) {
    const source = readFileSync(`src/renderer/${file}`, "utf8");
    const from = source.indexOf(marker, source.indexOf(component));
    assert.ok(from >= 0);
    const handler = source.slice(from, source.indexOf(end, from));
    let draft = initial;
    let error = "old error";
    let sends = 0;
    let delivery = deferred<boolean | void>();
    let sentArgs: unknown[] = [];
    const refresh = deferred<void>();
    const sendPending = { current: false };
    const update = (next: (current: string) => string) => {
      draft = next(draft);
    };
    const send = (...args: unknown[]) => {
      assert.equal(draft, "", "input clears before delivery is invoked");
      sentArgs = args;
      sends++;
      return delivery.promise;
    };
    const context = {
      sendComposer,
      sendPending,
      get content() {
        return draft;
      },
      get draft() {
        return draft;
      },
      busy: false,
      recording: false,
      transcribing: false,
      recipient: "team",
      state: { activeTeamId: "team", profile: {}, network: {} },
      voice,
      voiceDraft: voice,
      pending: false,
      sending: false,
      blocked: false,
      run: { id: "run" },
      live: true,
      request: { current: 0 },
      setContent: update,
      setDraft: update,
      act: send,
      sendChatMessage: send,
      api: { sayInAgentRoom: send },
      start: () => {},
      setVoice: () => {},
      setVoiceDraft: () => {},
      setHint: () => {},
      setSending: () => {},
      setRoom: () => {},
      onChanged: () => {},
      setError: (value: string) => {
        error = value;
      },
      describeError: (cause: Error) => cause.message,
      refreshAfterAction: () => {
        return refresh.promise;
      },
    };
    const invoke = runInNewContext(
      ts.transpileModule(`${handler}\nsend;`, {
        compilerOptions: { target: ts.ScriptTarget.ES2023 },
      }).outputText,
      context,
    ) as (event: { preventDefault: () => void }) => Promise<void>;
    return {
      get delivery() {
        return delivery;
      },
      retry: () => {
        delivery = deferred<boolean | void>();
      },
      get sentArgs() {
        return sentArgs;
      },
      refresh,
      edit: (text: string) => {
        draft = text;
      },
      submit: () =>
        invoke({
          preventDefault: () => {},
        }),
      get draft() {
        return draft;
      },
      get error() {
        return error;
      },
      get sends() {
        return sends;
      },
    };
  }

  test(`${component}: clears while delivery is unresolved and guards duplicates`, async () => {
    const h = host("  submitted  ");
    const pending = h.submit();
    assert.equal(h.draft, "");
    h.edit("newer draft");
    await h.submit();
    assert.equal(h.sends, 1, "duplicate submit while pending");
    assert.equal(h.draft, "newer draft");
    h.delivery.resolve(true);
    // Let the send and state update settle, without completing a chat reload.
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.draft, "newer draft");
    h.refresh.resolve();
    await pending;
  });

  for (const failure of ["false", "rejection"] as const) {
    // Team room's API returns a room, rather than a boolean delivery result.
    if (file === "team-room.tsx" && failure === "false") continue;
    for (const newer of ["", "newer\n draft"]) {
      test(`${component}: ${failure} restores exact draft with newer=${!!newer} and permits retry`, async () => {
        const original = "  unsent\n text  ";
        const h = host(original);
        const pending = h.submit();
        assert.equal(h.draft, "");
        h.edit(newer);
        const outcome =
          APP_CHATS.has(file) && failure === "rejection"
            ? assert.rejects(pending, /offline/)
            : pending;
        if (failure === "false") h.delivery.resolve(false);
        else h.delivery.reject(new Error("offline"));
        h.refresh.resolve();
        await outcome;
        assert.equal(h.draft, newer ? `${original}\n${newer}` : original);
        assert.equal(
          h.error,
          APP_CHATS.has(file)
            ? "old error"
            : failure === "rejection"
              ? "offline"
              : "",
        );
        h.retry();
        const retry = h.submit();
        assert.equal(h.draft, "");
        assert.equal(h.sends, 2);
        h.delivery.resolve(true);
        await retry;
        assert.equal(h.draft, "");
      });
    }
  }

  test(`${component}: newer edits survive earlier success`, async () => {
    const h = host("submitted");
    const pending = h.submit();
    assert.equal(h.draft, "");
    // Even typing the exact submitted text again must survive success.
    h.edit("submitted");
    h.delivery.resolve(true);
    h.refresh.resolve();
    await pending;
    assert.equal(h.draft, "submitted");
  });

  if (APP_CHATS.has(file)) {
    test(`${component}: voice transcript uses immediate-clear lifecycle`, async () => {
      const h = host("spoken transcript", true);
      const pending = h.submit();
      assert.equal(h.draft, "");
      assert.equal((h.sentArgs[0] as { sentVia: string }).sentVia, "voice");
      h.edit("next message");
      h.delivery.resolve(true);
      await pending;
      assert.equal(h.draft, "next message");
    });
  }

  test(`${component}: empty submission does nothing`, async () => {
    const h = host(" \n ");
    await h.submit();
    assert.equal(h.sends, 0);
    assert.equal(h.draft, " \n ");
    assert.equal(h.error, "old error");
  });
}

test("send state unlocks after a rejection and allows retry", async () => {
  const pending = { current: false };
  let draft = "retry me";
  const setDraft = (update: (current: string) => string) => {
    draft = update(draft);
  };
  const cause = new Error("offline");
  await assert.rejects(
    sendComposer(pending, draft, setDraft, async () => {
      throw cause;
    }),
    cause,
  );
  assert.equal(pending.current, false);
  assert.equal(draft, "retry me");
  assert.equal(
    await sendComposer(pending, draft, setDraft, async () => {}),
    true,
  );
  assert.equal(draft, "");
});
