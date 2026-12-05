import assert from "node:assert/strict";
import test from "node:test";
import { runResearch } from "../src/core/research/researcher";
import {
  createGeminiReader,
  freshVerification,
  type ResearchReader,
} from "../src/core/research/reader";
import { ProjectResearchLibrary } from "../src/core/research/library-bridge";
import { ResearchLibrary } from "../src/core/research/library";
import { Store } from "../src/core/store";
import { canonicalSourceId } from "../src/core/research/sources";
import {
  createAdapterResearchReader,
  recentResearchContext,
} from "../src/core/team/research-chat";
import type {
  ResearchClaim,
  Source,
  SourceSummary,
} from "../src/core/research/report-types";
import type { TeamChatMessage } from "../src/core/team/types";

const now = new Date("2026-11-22T12:00:00.000Z");
const source: Source = {
  id: "unused",
  title: "Cache evidence",
  abstract: "Cache evidence",
  authors: [],
  url: "https://example.org/cache",
  origin: "openalex",
};
const id = canonicalSourceId(source);
const summary: SourceSummary = {
  sourceId: id,
  readerModel: "fake",
  findings: ["Read evidence"],
  limitations: [],
  relevance: "Cache",
};
function fixture() {
  const store = new Store(":memory:");
  const library = new ProjectResearchLibrary(
    new ResearchLibrary(store),
    "project",
  );
  library.upsertSources([source]);
  let reads = 0;
  let reports = 0;
  const reader: ResearchReader = {
    model: "fake",
    async summarize() {
      reads++;
      return { ...summary, verifiedAt: "2099-01-01T00:00:00.000Z" };
    },
    async writeReport(input) {
      reports++;
      assert.equal(input.sources.length, 1);
      assert.ok(freshVerification(input.summaries[0].verifiedAt, now));
      return {
        findings: [{ text: "Supported", sourceIds: [id], confidence: 0.8 }],
        applications: [],
        openQuestions: [],
      };
    },
  };
  const run = () =>
    runResearch({
      question: "Cache",
      projectContext: "",
      library,
      reader,
      now,
      search: async () => [],
    });
  return {
    store,
    library,
    reader,
    run,
    reads: () => reads,
    reports: () => reports,
  };
}

test("answers require confidence, cite supplied evidence, and label own reasoning", async () => {
  const f = fixture();
  try {
    f.reader.writeReport = async () => ({
      findings: [
        { text: "Supported [99]", sourceIds: [id], confidence: 0.8 },
        { text: "Inference [88]", sourceIds: [], confidence: 0.4 },
        ...[undefined, null, "0.8", NaN, Infinity, -0.1, 1.1].map(
          (confidence) =>
            ({
              text: "BAD confidence",
              sourceIds: [id],
              confidence,
            }) as ResearchClaim,
        ),
        { text: "BAD unknown", sourceIds: ["invented"], confidence: 1 },
        { text: "BAD mixed", sourceIds: [id, "invented"], confidence: 1 },
      ],
      applications: [{ text: "Apply", sourceIds: [id], confidence: 0 }],
      openQuestions: [{ text: "Question", sourceIds: [], confidence: 1 }],
    });
    const report = await f.run();
    assert.equal(report.findings.length, 2);
    assert.match(report.text, /Supported  \[1\] \(Confidence: 80%\)/);
    assert.match(
      report.text,
      /Agent's own reasoning: Inference.*Confidence: 40%/,
    );
    assert.match(report.text, /Confidence: 0%/);
    assert.match(
      report.text,
      /Agent's own reasoning: Question.*Confidence: 100%/,
    );
    assert.match(
      report.text,
      /1\. Cache evidence - https:\/\/example.org\/cache/,
    );
    assert.doesNotMatch(report.text, /BAD|\[99\]|\[88\]/);
  } finally {
    f.store.close();
  }
});

for (const date of [
  now.toISOString(),
  new Date(now.getTime() - 90 * 86400000).toISOString(),
]) {
  test(`fresh cache reused including exact 90 day boundary: ${date}`, async () => {
    const f = fixture();
    try {
      f.library.saveSummary({ ...summary, verifiedAt: date });
      await f.run();
      assert.equal(f.reads(), 0);
      assert.equal(f.reports(), 1);
    } finally {
      f.store.close();
    }
  });
}
for (const date of [
  undefined,
  "bad",
  "2026-02-30T00:00:00.000Z",
  "2026-11-23T00:00:00.000Z",
  new Date(now.getTime() - 90 * 86400000 - 1).toISOString(),
]) {
  test(`unverified cache reread before reporting: ${date}`, async () => {
    const f = fixture();
    try {
      f.library.saveSummary({
        ...summary,
        findings: ["STALE"],
        verifiedAt: date,
      });
      f.reader.writeReport = async ({ summaries }) => {
        assert.equal(f.reads(), 1);
        assert.deepEqual(summaries[0].findings, ["Read evidence"]);
        assert.equal(summaries[0].verifiedAt, now.toISOString());
        return { findings: [], applications: [], openQuestions: [] };
      };
      await f.run();
      const restored = new ProjectResearchLibrary(
        new ResearchLibrary(f.store),
        "project",
      );
      assert.equal(
        restored.getSummary(id, "fake")?.verifiedAt,
        now.toISOString(),
      );
    } finally {
      f.store.close();
    }
  });
}

test("failed refresh excludes evidence without falling back to stale summary", async () => {
  const f = fixture();
  try {
    f.library.saveSummary({
      ...summary,
      verifiedAt: "2020-01-01T00:00:00.000Z",
    });
    f.reader.summarize = async () => {
      throw new Error("offline");
    };
    const result = await f.run();
    assert.equal(f.reports(), 0);
    assert.deepEqual(result.sources, []);
    assert.deepEqual(result.findings, []);
    assert.equal(
      f.library.getSummary(id, "fake")?.verifiedAt,
      "2020-01-01T00:00:00.000Z",
    );
  } finally {
    f.store.close();
  }
});

test("stale or undated historical reports request regeneration and withhold their text", () => {
  const message = (text: string, createdAt = now.toISOString()) =>
    ({
      role: "researcher",
      kind: "report",
      text,
      createdAt,
    }) as TeamChatMessage;
  const fresh = message(`Evidence summarized at: ${now.toISOString()}\nFRESH`);
  for (const stale of [
    message("UNDATED"),
    message("Evidence summarized at: 2020-01-01T00:00:00.000Z\nSTALE"),
    { ...fresh, createdAt: "bad", text: fresh.text + "INVALID" },
  ]) {
    const context = recentResearchContext([stale], now);
    assert.doesNotMatch(context, /UNDATED|STALE|INVALID/);
    assert.match(context, /research mode or @researcher1/);
  }
  assert.match(recentResearchContext([fresh], now), /FRESH/);
});

test("both reader transports request confidence and reject invalid confidence and citation IDs", async () => {
  for (const transport of ["gemini", "adapter"]) {
    let prompt = "";
    let claim: unknown = { text: "Good", sourceIds: [], confidence: 0.5 };
    const result = () => ({
      findings: [claim],
      applications: [],
      openQuestions: [],
    });
    const reader =
      transport === "gemini"
        ? createGeminiReader({
            apiKey: "fake",
            fetch: async (_url, init) => {
              prompt = String(init?.body);
              return new Response(
                JSON.stringify({
                  candidates: [
                    {
                      content: { parts: [{ text: JSON.stringify(result()) }] },
                    },
                  ],
                }),
              );
            },
          })
        : createAdapterResearchReader(
            {
              id: "free",
              detect: async () => ({ agent: "free", installed: true }),
              run: async (input) => {
                prompt = input.prompt;
                return {
                  exitCode: 0,
                  durationMs: 0,
                  finalText: JSON.stringify(result()),
                };
              },
            },
            process.cwd(),
            "fake",
          );
    const input = {
      question: "Cache",
      projectContext: "",
      sources: [{ ...source, id }],
      summaries: [summary],
    };
    assert.equal((await reader.writeReport(input)).findings[0].confidence, 0.5);
    assert.match(prompt, /confidence/);
    assert.match(prompt, /own reasoning/);
    for (const bad of [
      { text: "Bad", sourceIds: [id] },
      { text: "Bad", sourceIds: ["unknown"], confidence: 0.5 },
    ]) {
      claim = bad;
      if (transport === "gemini")
        await assert.rejects(
          reader.writeReport(input),
          /Invalid Gemini report shape/,
        );
      else assert.deepEqual((await reader.writeReport(input)).findings, []);
    }
  }
});
