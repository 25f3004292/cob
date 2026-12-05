/**
 * What's new: plain release notes for every version of Cobble the team
 * builds, made from the plan items finished between the version the user
 * last saw and the one now running. Shown once after a restart, and kept.
 */

export interface WhatsNewVersion {
  commit: string;
  previous: string;
  at: string;
  items: string[];
}

export const WHATS_NEW_KEEP = 30;

/** The short name of a plan item: the text before its first ":" or "— done when". */
export function itemName(text: string): string {
  const body = text
    .replace(/^- \[[x ]\]\s*/i, "")
    .replace(/^\((?:built|merged) by [^)]*\)\s*/i, "")
    .replace(/^Proposed by research:\s*/i, "");
  const cut = body.split(/\s+(?:—|--) done when:|:\s/)[0] ?? body;
  return cut.trim().replace(/\.$/, "").slice(0, 120);
}

/** Names of the finished items in a build plan. */
export function finishedItems(backlog: string): string[] {
  return backlog
    .split(/\r?\n/)
    .filter((line) => /^- \[x\]/i.test(line))
    .map(itemName)
    .filter(Boolean);
}

/** Items finished in `after` that were not finished in `before`, in plan order. */
export function releaseNotes(before: string, after: string): string[] {
  const was = new Set(finishedItems(before));
  return [...new Set(finishedItems(after).filter((name) => !was.has(name)))];
}

export function notesText(version: WhatsNewVersion, max = 12): string {
  if (!version.items.length) return `This version (${version.commit.slice(0, 7)}) has fixes and small changes.`;
  const shown = version.items.slice(0, max);
  const more = version.items.length - shown.length;
  return [
    `What's new in this version (${version.commit.slice(0, 7)}):`,
    ...shown.map((i) => `- ${i}`),
    ...(more > 0 ? [`- and ${more} more (say “what's new” to see all)`] : []),
  ].join("\n");
}

export function whatsNewPageText(versions: readonly WhatsNewVersion[]): string {
  if (!versions.length) return "No new versions yet. Release notes appear here after Cobble updates itself.";
  return versions
    .slice(0, 10)
    .map((v) => `${new Date(v.at).toLocaleDateString([], { day: "numeric", month: "short" })} · ${v.commit.slice(0, 7)}\n${v.items.length ? v.items.map((i) => `- ${i}`).join("\n") : "- Fixes and small changes"}`)
    .join("\n\n");
}
