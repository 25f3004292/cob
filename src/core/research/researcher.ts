import { cleanText } from "../team/clean-data";
import { type ReportLibrary, searchForResearch } from "./library-bridge";
import { canonicalSourceId, selectSources } from "./sources";
import {
  freshVerification,
  validClaim,
  validSummary,
  type ResearchReader,
} from "./reader";
import type {
  ResearchReport,
  ResearchClaim,
  Source,
  SourceSummary,
} from "./report-types";

export async function runResearch(input: {
  question: string;
  projectContext: string;
  library: ReportLibrary;
  reader: ResearchReader;
  now?: Date;
  search?: (query: string) => Promise<Source[]>;
}): Promise<ResearchReport> {
  const { question, projectContext, library, reader } = input;
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid research date");
  let external: Source[] = [];
  try {
    external = await (input.search ?? searchForResearch)(question);
  } catch {
    /* Local library remains usable offline. */
  }
  // One id per paper (from its DOI or URL), so saved summaries are found again.
  const selected = selectSources(question, [
    ...library.search(question),
    ...external,
  ]).map((source) => ({ ...source, id: canonicalSourceId(source) }));
  library.upsertSources(selected);
  const summaries: SourceSummary[] = [];
  const sources: Source[] = [];
  for (const source of selected) {
    try {
      let summary = library.getSummary(source.id, reader.model);
      if (
        !validSummary(summary, source.id, reader.model) ||
        !freshVerification(summary.verifiedAt, now)
      ) {
        summary = await reader.summarize(source);
        if (!validSummary(summary, source.id, reader.model)) continue;
        summary = {
          ...summary,
          findings: summary.findings.map((s) => cleanText(s)),
          limitations: summary.limitations.map((s) => cleanText(s)),
          relevance: cleanText(summary.relevance),
          verifiedAt: now.toISOString(),
        };
        library.saveSummary(summary);
      }
      summaries.push(summary);
      sources.push(source);
    } catch {
      /* Failed reads never become evidence. */
    }
  }
  const allowed = new Set(sources.map((s) => s.id));
  const filter = (value: unknown): ResearchClaim[] =>
    Array.isArray(value)
      ? value
          .slice(0, 30)
          .filter((c): c is ResearchClaim => validClaim(c, allowed))
          .map((c) => ({
            text: cleanText(c.text.trim()),
            confidence: c.confidence,
            sourceIds: [...new Set(c.sourceIds)],
          }))
      : [];
  let findings: ResearchClaim[] = [],
    applications: ResearchClaim[] = [],
    openQuestions: ResearchClaim[] = [];
  let status = selected.length
    ? "No sources could be successfully summarized."
    : "No sources were found.";
  if (summaries.length) {
    try {
      const report = await reader.writeReport({
        question,
        projectContext,
        sources,
        summaries,
      });
      findings = filter(report.findings);
      applications = filter(report.applications);
      openQuestions = filter(report.openQuestions);
      status = "No valid claims were returned.";
    } catch {
      status =
        "Sources were summarized, but report generation failed. Retry the question to reuse saved summaries.";
    }
  }
  const safe = (text: string) =>
    text
      .replace(/[\r\n]+/g, " ")
      .replace(/\[\d+(?:[,;\s]+\d+)*\]/g, "")
      .replace(/[\[\]<>`]/g, "");
  const render = (claims: ResearchClaim[]) =>
    claims.length
      ? claims
          .map(
            (c) =>
              `- ${c.sourceIds.length ? "" : "Agent's own reasoning: "}${safe(c.text)} ${c.sourceIds.map((id) => `[${sources.findIndex((s) => s.id === id) + 1}]`).join(" ")} (Confidence: ${Math.round(c.confidence! * 100)}%)`,
          )
          .join("\n")
      : `- ${status}`;
  const sourceLines = sources
    .map(
      (s, i) =>
        `${i + 1}. ${safe(s.title)} - ${s.url.replace(/[\r\n<>]/g, "")}`,
    )
    .join("\n");
  const verification = summaries.length
    ? `Evidence summarized at: ${summaries.map((s) => s.verifiedAt!).sort()[0]}\n\n`
    : "";
  const text = `${verification}Key findings\n${render(findings)}\n\nApplication to this project\n${render(applications)}\n\nOpen questions\n${render(openQuestions)}\n\nSources\n${sourceLines || "No successfully summarized sources."}`;
  return { question, findings, applications, openQuestions, sources, text };
}
