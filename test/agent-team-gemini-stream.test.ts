import assert from "node:assert/strict";
import test from "node:test";
import {
  cliUsage,
  geminiSpec,
  type AdapterRunInput,
} from "../src/core/team/adapters";
import { emptyUsage, unknownTurn } from "../src/core/team/usage";

/*
 * Schema provenance, independently checked 2026-11-21 (no local gemini command):
 * https://geminicli.com/docs/cli/headless/ documents --output-format and JSONL.
 * https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/output/types.ts
 * defines STREAM_JSON = "stream-json", init.session_id, message.content/delta,
 * and result.stats. The result has neither response nor session_id.
 * https://github.com/google-gemini/gemini-cli/blob/main/packages/cli/src/nonInteractiveCli.ts
 * emits assistant content with delta:true, user content without delta, init
 * before messages, and a result after the final assistant chunk.
 * https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/output/stream-json-formatter.ts
 * maps prompt -> input_tokens, candidates -> output_tokens, cached -> cached;
 * thoughts are NOT included in stream output_tokens. input_tokens includes cache.
 *
 * These inline representative stdout records transcribe those source-defined
 * event shapes with fixed example payloads/timestamps, not a live agent capture.
 * Upstream also tests these shapes with constructed formatter inputs (not
 * recorded CLI stdout):
 * https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/output/stream-json-formatter.test.ts
 * All tests are offline; malformed/wrong-shaped records below are adversarial.
 */
const init =
  '{"type":"init","timestamp":"2026-11-21T09:00:00.000Z","session_id":"gemini-stream-session","model":"gemini-2.5-pro"}';
const user =
  '{"type":"message","timestamp":"2026-11-21T09:00:00.001Z","role":"user","content":"Check the fixture."}';
const first =
  '{"type":"message","timestamp":"2026-11-21T09:00:00.002Z","role":"assistant","content":"Checked","delta":true}';
const second =
  '{"type":"message","timestamp":"2026-11-21T09:00:00.003Z","role":"assistant","content":" the fixture.\\n","delta":true}';
const third =
  '{"type":"message","timestamp":"2026-11-21T09:00:00.006Z","role":"assistant","content":"All good.","delta":true}';
const toolUse =
  '{"type":"tool_use","timestamp":"2026-11-21T09:00:00.004Z","tool_name":"read_file","tool_id":"read-1","parameters":{"file_path":"README.md"}}';
const toolResult =
  '{"type":"tool_result","timestamp":"2026-11-21T09:00:00.005Z","tool_id":"read-1","status":"success","output":"file contents, not assistant text"}';
const result =
  '{"type":"result","timestamp":"2026-11-21T09:00:00.007Z","status":"success","stats":{"total_tokens":1335,"input_tokens":1200,"output_tokens":110,"cached":750,"input":450,"duration_ms":1200,"tool_calls":1,"models":{"gemini-2.5-pro":{"total_tokens":1100,"input_tokens":1000,"output_tokens":80,"cached":700,"input":300},"gemini-2.5-flash":{"total_tokens":235,"input_tokens":200,"output_tokens":30,"cached":50,"input":150}}}}';
const full =
  [init, user, first, second, toolUse, toolResult, third, result].join("\n") +
  "\n";
const finalText = "Checked the fixture.\nAll good.";
const streamUsage = {
  ...emptyUsage(),
  calls: 1,
  inputTokens: 450,
  outputTokens: 110,
  cacheReadTokens: 750,
};

const input: AdapterRunInput = {
  cwd: ".",
  prompt: "Check the fixture.",
  readOnly: true,
  network: false,
  timeoutMs: 1000,
};

test("Gemini selects stream-json only with onText and preserves exact arguments", () => {
  for (const mode of [
    { readOnly: true, fullAccess: false, approval: "plan" },
    { readOnly: false, fullAccess: false, approval: "auto_edit" },
    { readOnly: false, fullAccess: true, approval: "yolo" },
    { readOnly: true, fullAccess: true, approval: "plan" },
  ]) {
    for (const model of [undefined, "gemini-2.5-pro"]) {
      const options = { ...input, ...mode, model };
      const expected = [
        ...(model ? ["-m", model] : []),
        "-p",
        "Follow the task given on standard input.",
        "--output-format",
        "json",
        "--skip-trust",
        "--approval-mode",
        mode.approval,
      ];
      assert.deepEqual(geminiSpec.args(options), expected);
      const streaming = [...expected];
      streaming[streaming.indexOf("json")] = "stream-json";
      assert.deepEqual(geminiSpec.args({ ...options, onText() {} }), streaming);
    }
  }
});

test("Gemini reparses cumulative prefixes, including a split JSON line, deterministically", () => {
  assert.equal(typeof geminiSpec.streamText, "function");
  const prefix = [init, user, first].join("\n") + "\n";
  const split = second.indexOf("fixture");
  const chunks: [string, string | undefined][] = [
    ["", undefined],
    [init + "\n" + user + "\n", undefined],
    [prefix, "Checked"],
    [prefix + second.slice(0, split), "Checked"],
    [prefix + second + "\n", "Checked the fixture.\n"],
    [full, finalText],
    [full.trimEnd(), finalText],
  ];
  for (const [stdout, expected] of chunks) {
    assert.equal(geminiSpec.streamText!(stdout), expected);
    assert.equal(geminiSpec.streamText!(stdout), expected, "repeat call");
  }
  assert.equal(
    geminiSpec.streamText!(prefix),
    "Checked",
    "no cross-call state",
  );
});

test("Gemini ignores malformed lines, unexpected JSON shapes and non-assistant events", () => {
  assert.equal(typeof geminiSpec.streamText, "function");
  const noise = [
    "not JSON",
    "{broken}",
    "null",
    "[]",
    "42",
    '"text"',
    "true",
    "{}",
    '{"type":"message","role":"assistant","delta":true,"content":null}',
    '{"type":"message","role":"assistant","delta":true,"content":{"text":"wrong"}}',
    '{"type":"message","role":"assistant","delta":true,"content":["wrong"]}',
    '{"type":"message","role":"assistant","delta":true,"content":17}',
    '{"type":"message","role":"tool","delta":true,"content":"wrong"}',
    '{"type":"other","role":"assistant","delta":true,"content":"wrong"}',
    '{"type":"message","role":"assistant","delta":true}',
    user,
    toolUse,
    toolResult,
    '{"type":"error","severity":"warning","message":"not reply text"}',
  ].join("\r\n");
  assert.equal(geminiSpec.streamText!(noise), undefined);
  const stdout = [init, first, noise, second, third, result, '{"type":'].join(
    "\r\n",
  );
  assert.equal(geminiSpec.streamText!(stdout), finalText);
  assert.deepEqual(geminiSpec.parse(stdout), {
    finalText,
    sessionId: "gemini-stream-session",
  });
  assert.deepEqual(geminiSpec.parseUsage!(stdout), streamUsage);
});

test("Gemini completed JSONL preserves reply, init session and result token accounting", () => {
  assert.deepEqual(geminiSpec.parse(full), {
    finalText,
    sessionId: "gemini-stream-session",
  });
});

test("Gemini stream result stats use reported aggregate tokens without double counting models", () => {
  assert.deepEqual(geminiSpec.parseUsage!(full), streamUsage);
  assert.deepEqual(cliUsage(geminiSpec, full), streamUsage);
  // Aggregate stats already include both models: do not count models again.
  assert.deepEqual(geminiSpec.parseUsage!(full), geminiSpec.parseUsage!(full));
  assert.equal(geminiSpec.parseUsage!([init, first].join("\n")), undefined);
  assert.deepEqual(
    cliUsage(geminiSpec, [init, first].join("\n")),
    unknownTurn(),
  );
});

test("Gemini plain JSON retains response/session and existing multi-model thoughts accounting", () => {
  // Existing representative plain JSON shape from agent-team-token-usage.test.ts;
  // expanded with realistic API/tool/latency fields ignored by token accounting.
  const plain = JSON.stringify(
    {
      session_id: "gemini-json-session",
      response: finalText,
      stats: {
        models: {
          "gemini-2.5-pro": {
            api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 850 },
            tokens: {
              prompt: 1000,
              cached: 700,
              candidates: 80,
              thoughts: 20,
              total: 1100,
              input: 300,
            },
          },
          "gemini-2.5-flash": {
            api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 350 },
            tokens: {
              prompt: 200,
              cached: 50,
              candidates: 30,
              thoughts: 5,
              total: 235,
              input: 150,
            },
          },
        },
        tools: {
          totalCalls: 1,
          totalSuccess: 1,
          totalFail: 0,
          totalDurationMs: 5,
        },
      },
    },
    null,
    2,
  );
  assert.deepEqual(geminiSpec.parse(plain), {
    finalText,
    sessionId: "gemini-json-session",
  });
  assert.deepEqual(geminiSpec.parseUsage!(plain), {
    ...streamUsage,
    outputTokens: 135,
  });
  assert.equal(
    geminiSpec.parseUsage!('{"response":"ok","stats":{}}'),
    undefined,
  );
  assert.deepEqual(geminiSpec.parse("unstructured output"), {
    finalText: "unstructured output",
  });
});

test("Gemini tolerates wrong-shaped stream metadata without inventing usage", () => {
  for (const stats of [
    null,
    [],
    "wrong",
    42,
    {},
    { output_tokens: -1 },
    { input_tokens: "1200" },
  ]) {
    const stdout = [
      '{"type":"init","session_id":{}}',
      first,
      JSON.stringify({ type: "result", status: "success", stats }),
    ].join("\n");
    assert.deepEqual(geminiSpec.parse(stdout), {
      finalText: "Checked",
      sessionId: undefined,
    });
    assert.equal(geminiSpec.parseUsage!(stdout), undefined);
    assert.equal(geminiSpec.streamText!(stdout), "Checked");
  }
});
