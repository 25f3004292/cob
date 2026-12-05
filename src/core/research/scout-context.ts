import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Store } from "../store";
import type { WorkCandidate } from "../team/triage";
import type { TrackedWork } from "../team/project-chat";
import { cleanText } from "../team/clean-data";
import { ResearchLibrary } from "./library";
import type { ScoutContext } from "./scout";

/** Validate the wire shape separately: an empty valid result is a success. */
export function validScoutEnvelope(reply: string): boolean {
  const block = /```cobble-scout\s*\n([\s\S]*?)```/i.exec(reply)?.[1];
  if (!block) return false;
  try {
    const raw: unknown = JSON.parse(block);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const proposals = (raw as Record<string, unknown>).proposals;
    return Array.isArray(proposals) && proposals.every((p: unknown) => {
      if (!p || typeof p !== "object" || Array.isArray(p)) return false;
      const entry = p as Record<string, unknown>;
      return typeof entry.text === "string" && Array.isArray(entry.sources) &&
        entry.sources.every((s: unknown) => typeof s === "string") &&
        typeof entry.confidence === "number" && Number.isFinite(entry.confidence) &&
        entry.confidence >= 0 && entry.confidence <= 1;
    });
  } catch {
    return false;
  }
}

/** Read only the team's own files and its durable local research library. */
export async function gatherScoutContext(
  store: Store, teamId: string, workspace: string | undefined, backlog: string,
  tracked: readonly TrackedWork[],
): Promise<ScoutContext> {
  let readme = "";
  if (workspace) {
    const names = await readdir(workspace).catch(() => [] as string[]);
    const name = names.find((n) => /^readme\.md$/i.test(n)) ?? names.find((n) => /^readme(?:\.(?:txt|rst))?$/i.test(n));
    if (name) readme = cleanText(await readFile(join(workspace, name), "utf8").catch(() => ""));
  }
  const library = new ResearchLibrary(store).search(teamId).map((entry) =>
    cleanText([entry.source.title, entry.source.url, entry.source.abstract ?? "", entry.summary ?? ""].join("\n")),
  ).join("\n\n");
  const relevant = tracked.filter((w) => w.status !== "dismissed");
  const built: WorkCandidate[] = relevant.filter((w) => ["done", "merged", "in_app"].includes(w.status) || w.state === "done");
  const planned: WorkCandidate[] = relevant.filter((w) => !built.includes(w));
  for (const [index, line] of backlog.split(/\r?\n/).entries()) {
    const match = /^\s*- \[([ xX!mMrR])\]\s+(.+)$/.exec(line);
    if (!match) continue;
    const candidate = { key: `backlog:${index}`, text: cleanText(match[2]!), state: match[1]!.toLowerCase() === "x" ? "done" : "open" };
    (candidate.state === "done" ? built : planned).push(candidate);
  }
  return { readme, library, planned, built };
}
