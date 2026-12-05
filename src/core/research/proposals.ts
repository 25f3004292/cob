/**
 * Findings become upgrades: an improvement a research round suggests is
 * turned into a build-plan item marked "Proposed by research:" that carries
 * the finding's sources. In auto mode the best one goes into the plan by
 * itself; otherwise Cobble offers it in Your chat. Never more than three
 * research items are open at once, and work already planned is not proposed.
 */
import { isCurrentFinding } from "./freshness";
import { findSameWork, type WorkCandidate } from "../team/triage";
import type { ResearchFinding } from "./topics";

export const RESEARCH_ITEM_PREFIX = "Proposed by research: ";
export const MAX_OPEN_RESEARCH_ITEMS = 3;

/** A plan line from a suggestion, with the finding's sources linked. */
export function researchItem(proposal: string, finding?: Pick<ResearchFinding, "text" | "sources" | "confidence" | "createdAt">): string | null {
  if (finding && !isCurrentFinding(finding)) return null;
  const body = proposal.trim().replace(/^- \[ \]\s*/, "").replace(/^Proposed by research:\s*/i, "");
  const split = body.split(/\s+(?:—|--)\s+done when:\s*/i);
  if (split.length < 2 || !split[0]!.trim() || !split[1]!.trim()) return null;
  const sources = finding?.sources.length ? ` (sources: ${finding.sources.slice(0, 4).join(", ")})` : "";
  return `- [ ] ${RESEARCH_ITEM_PREFIX}${split[0]!.trim()}${sources} — done when: ${split[1]!.trim()}`;
}

/** Which suggestions may go into the plan now: not already planned, and within the cap. */
export function pickResearchItems(
  proposals: readonly string[],
  opts: { openItems: readonly string[]; planned: readonly WorkCandidate[]; finding?: Pick<ResearchFinding, "text" | "sources" | "confidence" | "createdAt"> },
): string[] {
  const openResearch = opts.openItems.filter((t) => t.startsWith(RESEARCH_ITEM_PREFIX)).length;
  const room = Math.max(0, MAX_OPEN_RESEARCH_ITEMS - openResearch);
  const out: string[] = [];
  for (const p of proposals) {
    if (out.length >= room) break;
    const item = researchItem(p, opts.finding);
    if (!item) continue;
    if (findSameWork(item.replace(/^- \[ \] /, ""), opts.planned, 0.6)) continue;
    out.push(item);
  }
  return out;
}
