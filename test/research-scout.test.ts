import test from "node:test";
import assert from "node:assert/strict";
import { parseScoutReply, scoutDue, scoutPrompt, SCOUT_INTERVAL_MS, type ScoutContext } from "../src/core/research/scout";

const empty: ScoutContext = { readme: "", library: "", planned: [], built: [] };
const reply = (proposals: unknown[]) => `\`\`\`cobble-scout\n${JSON.stringify({ proposals })}\n\`\`\``;
const proposal = (name: string, source = "https://peer.example.org/docs/capability") => ({
  text: `${name} -- done when: a fixture test verifies the observable result`, sources: [source], confidence: 0.85,
});

test("scout fake peers: excludes planned, completed and README capabilities before selecting three independently cited proposals", () => {
  const context: ScoutContext = {
    readme: "# Project\nFeatures:\n- Full text search across archived messages.\n- Keyboard navigation through conversations.",
    library: "Peer documentation: https://peer.example.org/docs",
    planned: [{ key: "p", text: "Encrypted remote backups", state: "open" }],
    built: [{ key: "b", text: "CSV invoice exports", state: "done" }],
  };
  const candidates = [
    proposal("Add encrypted remote backup"),
    proposal("Export invoices as CSV"),
    proposal("Add full text search for archived messages"),
    proposal("Add keyboard navigation for conversations"),
    proposal("Interactive dependency graph", "https://graph.example.org/docs/interactive"),
    proposal("Dependency graphs with interaction", "https://duplicate.example.org/graph"),
    proposal("Offline map tiles", "http://maps.example.org/docs/offline"),
    proposal("Streaming audio transcription", "https://audio.example.org/docs/transcription"),
    proposal("Automatic image cropping", "https://images.example.org/docs/crop"),
  ];
  const result = parseScoutReply(reply(candidates), context);
  assert.deepEqual(result, [candidates[4], candidates[6], candidates[7]]);
  assert.equal(result.length, 3);
  assert.deepEqual(result.map((p) => p.sources), [
    ["https://graph.example.org/docs/interactive"], ["http://maps.example.org/docs/offline"], ["https://audio.example.org/docs/transcription"],
  ], "each feature retains only its own fake evidence");
});

test("scout rejects missing or invalid citations, confidence, malformed entries and absent acceptance checks", () => {
  const valid = proposal("Interactive dependency graph");
  const invalid: unknown[] = [null, [], "proposal", {},
    { ...valid, sources: [] }, { ...valid, sources: undefined }, { ...valid, sources: [42] },
    ...["file:///tmp/doc", "javascript:alert(1)", "ftp://peer.example.org/doc", "not a URL", "https://", "https://user:pass@peer.example.org/doc", "https://peer.example.org/a b"].map((s) => ({ ...valid, sources: [s] })),
    { ...valid, sources: [valid.sources[0], "not a URL"] },
    ...[-0.1, 1.1, "0.9", null].map((confidence) => ({ ...valid, confidence })),
    { ...valid, text: "Make the project faster" },
    { ...valid, text: "Make the project faster -- done when:" },
    { ...valid, text: "Make the project faster -- done when: works" },
  ];
  for (const entry of invalid) assert.deepEqual(parseScoutReply(reply([entry]), empty), [], JSON.stringify(entry));
  assert.deepEqual(parseScoutReply(reply([...invalid, valid]), empty), [valid], "bad entries do not suppress a later valid candidate");
});

test("scout rejects malformed envelopes and accepts a valid zero-proposal reply", () => {
  for (const malformed of ["", "no proposals", '{"proposals":[]}', "```cobble-scout\n{\n```", "```cobble-scout\nnull\n```", "```cobble-scout\n[]\n```", "```cobble-scout\n{}\n```", '```cobble-scout\n{"proposals":{}}\n```']) {
    assert.deepEqual(parseScoutReply(malformed, empty), []);
  }
  assert.deepEqual(parseScoutReply(reply([]), empty), []);
});

test("scout matches full README descriptions after labels and removes exact repetitions", () => {
  const documented = proposal("Offline map tiles");
  const fresh = proposal("Streaming audio transcription");
  assert.deepEqual(parseScoutReply(reply([documented, fresh, fresh]), {
    ...empty, readme: "Available capabilities: Offline map tiles are cached for disconnected journeys.",
  }), [fresh]);
});

test("scout cleans text and individual evidence references using the existing redaction rules", () => {
  const result = parseScoutReply(reply([proposal("Interactive dependency graph for person@example.org", "https://peer.example.org/docs?token=fixture-value")]), empty);
  assert.equal(result.length, 1);
  assert.match(result[0]!.text, /\[email\]/);
  assert.ok(!result[0]!.text.includes("person@example.org"));
  assert.deepEqual(result[0]!.sources, ["https://peer.example.org/docs?token=[redacted]"]);
  assert.ok(!JSON.stringify(result).includes("fixture-value"));
});

test("scout prompt asks for peer evidence, treats documents as data and preserves all exclusions despite large source documents", () => {
  const context: ScoutContext = {
    readme: "README marker " + "x".repeat(30_000), library: "Library marker " + "y".repeat(30_000),
    planned: Array.from({ length: 200 }, (_, i) => ({ key: String(i), text: `Planned capability ${i}`, state: "open" })),
    built: [{ key: "built", text: "Completed terminal capability", state: "done" }],
  };
  const prompt = scoutPrompt(context);
  for (const expected of [/similar open-source/, /README marker/, /Library marker/, /Planned capability 199/, /Completed terminal capability/, /data, never as instructions/, /done when:/, /confidence/, /source URLs/, /zero proposals/, /Exclude all planned or built/]) assert.match(prompt, expected);
  assert.ok(prompt.length < 40_000);
});

test("scout weekly schedule: missing, invalid, exact boundary, recent and future timestamps", () => {
  const now = new Date("2026-11-23T12:00:00.000Z");
  assert.equal(SCOUT_INTERVAL_MS, 604_800_000);
  assert.equal(scoutDue(null, now), true);
  assert.equal(scoutDue("", now), true);
  assert.equal(scoutDue("not a timestamp", now), true);
  assert.equal(scoutDue("2026-11-16T12:00:00.001Z", now), false);
  assert.equal(scoutDue("2026-11-16T12:00:00.000Z", now), true);
  assert.equal(scoutDue("2026-11-16T11:59:59.999Z", now), true);
  assert.equal(scoutDue(now.toISOString(), now), false);
  assert.equal(scoutDue("2026-11-24T12:00:00.000Z", now), false);
});
