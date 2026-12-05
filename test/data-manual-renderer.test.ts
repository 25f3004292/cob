import assert from "node:assert/strict";
import test from "node:test";
import {
  createManualDataDropHandler,
  FILE_TOO_LARGE,
  MANUAL_DATA_MAX_BYTES,
  type ManualDataApi,
} from "../src/renderer/manual-data-drop";

const result = {
  sourceId: "source",
  name: "data",
  added: 1,
  receivedAt: "2026-11-22T00:00:00Z",
  message: "Added data.",
};
function drop(
  files: { name: string; size: number; text(): Promise<string> }[],
) {
  let prevented = false;
  return {
    event: {
      preventDefault() {
        prevented = true;
      },
      dataTransfer: { files },
    },
    prevented: () => prevented,
  };
}

test("actual file drop submits CSV basename, content and format and prevents navigation", async () => {
  const inputs: unknown[] = [];
  const feedback: [string, boolean][] = [];
  const handler = createManualDataDropHandler(
    {
      teamAddManualData: async (input) => {
        inputs.push(input);
        return result;
      },
    },
    (message, busy) => feedback.push([message, busy]),
  );
  const event = drop([
    {
      name: "C:\\fakepath\\Sales.CSV",
      size: 20,
      text: async () => "name,total\nAlice,42",
    },
  ]);
  await handler(event.event);
  assert.equal(event.prevented(), true);
  assert.deepEqual(inputs, [
    { name: "Sales.CSV", content: "name,total\nAlice,42", format: "csv" },
  ]);
  assert.deepEqual(feedback, [
    ["Adding data...", true],
    ["", false],
  ]);
});

test("oversized and unsupported files are refused before reading", async () => {
  let reads = 0;
  let calls = 0;
  const messages: string[] = [];
  const handler = createManualDataDropHandler(
    {
      teamAddManualData: async () => {
        calls++;
        return result;
      },
    },
    (message) => messages.push(message),
  );
  const text = async () => {
    reads++;
    return "unused";
  };
  await handler(
    drop([{ name: "large.csv", size: MANUAL_DATA_MAX_BYTES + 1, text }]).event,
  );
  assert.equal(messages.at(-1), FILE_TOO_LARGE);
  await handler(drop([{ name: "boundary.txt", size: MANUAL_DATA_MAX_BYTES, text }]).event);
  assert.equal(messages.at(-1), FILE_TOO_LARGE);
  assert.equal(reads, 0);
  assert.equal(calls, 0);
  await handler(drop([{ name: "photo.png", size: 1, text }]).event);
  assert.equal(messages.at(-1), "Please use CSV (.csv) or text (.txt) files.");
  assert.equal(reads, 0);
  assert.equal(calls, 0);
});

test("multiple files and overlapping drops read and submit sequentially", async () => {
  const order: string[] = [];
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const api: ManualDataApi = {
    teamAddManualData: async ({ name }) => {
      order.push("submit " + name);
      if (name === "first.txt") await waiting;
      order.push("done " + name);
      return result;
    },
  };
  const file = (name: string) => ({
    name,
    size: 1,
    text: async () => {
      order.push("read " + name);
      return name;
    },
  });
  const handler = createManualDataDropHandler(api, () => {});
  const first = handler(drop([file("first.txt"), file("second.csv")]).event);
  const next = handler(drop([file("third.txt")]).event);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["read first.txt", "submit first.txt"]);
  release();
  await Promise.all([first, next]);
  assert.deepEqual(order, [
    "read first.txt",
    "submit first.txt",
    "done first.txt",
    "read second.csv",
    "submit second.csv",
    "done second.csv",
    "read third.txt",
    "submit third.txt",
    "done third.txt",
  ]);
});

test("API failure is reported without success and later text files still submit", async () => {
  const inputs: unknown[] = [];
  const feedback: string[] = [];
  const handler = createManualDataDropHandler(
    {
      teamAddManualData: async (input) => {
        inputs.push(input);
        if (input.name === "bad.txt") throw new Error("failed");
        return result;
      },
    },
    (message) => feedback.push(message),
  );
  await handler(
    drop([
      { name: "bad.txt", size: 1, text: async () => "bad" },
      {
        name: "notes.txt",
        size: MANUAL_DATA_MAX_BYTES - 1,
        text: async () => "notes",
      },
    ]).event,
  );
  assert.deepEqual(inputs, [
    { name: "bad.txt", content: "bad", format: "text" },
    { name: "notes.txt", content: "notes", format: "text" },
  ]);
  assert.equal(feedback.at(-1), "Could not add that file. Please try again.");
});

test("missing bridge and read failures give plain feedback", async () => {
  let message = "";
  const event = drop([
    {
      name: "notes.txt",
      size: 1,
      text: async () => {
        throw new Error("read failed");
      },
    },
  ]);
  await createManualDataDropHandler({}, (text) => {
    message = text;
  })(event.event);
  assert.equal(message, "Adding files is not available right now.");
  await createManualDataDropHandler(
    { teamAddManualData: async () => result },
    (text) => {
      message = text;
    },
  )(event.event);
  assert.equal(message, "Could not add that file. Please try again.");
});

test("only exact known backend validation errors are shown, including Electron wrappers", async () => {
  const known = "That CSV has an unfinished quoted value.";
  for (const [error, expected] of [
    [new Error(known), known],
    [new Error(`Error invoking remote method 'cobble:team:add-manual-data': Error: ${known}`), known],
    [new Error(FILE_TOO_LARGE), FILE_TOO_LARGE],
    [new Error(known + " password=private"), "Could not add that file. Please try again."],
    [new Error("Unexpected password=private"), "Could not add that file. Please try again."],
    [known, "Could not add that file. Please try again."],
  ] as const) {
    let feedback = "";
    const handler = createManualDataDropHandler({ teamAddManualData: async () => { throw error; } }, (text) => { feedback = text; });
    await handler(drop([{ name: "bad.csv", size: 1, text: async () => "bad" }]).event);
    assert.equal(feedback, expected);
  }
  let feedback = "";
  const handler = createManualDataDropHandler({ teamAddManualData: async () => result }, (text) => { feedback = text; });
  await handler(drop([{ name: "bad.csv", size: 1, text: async () => { throw new Error(known); } }]).event);
  assert.equal(feedback, "Could not add that file. Please try again.");
});
