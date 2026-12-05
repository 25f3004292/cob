/**
 * Pebble, the team's manager: one picture of who is working on what across
 * everyone's runs (yours and your teammates', shared through the team room),
 * grouped by area, and early warnings when new work duplicates work already
 * under way. Deterministic and free: no AI call.
 */

export const WORK_AREAS = [
  "frontend",
  "backend",
  "data",
  "tests",
  "docs",
  "infra",
  "other",
] as const;
export type WorkArea = (typeof WORK_AREAS)[number];

export const AREA_NAMES: Record<WorkArea, string> = {
  frontend: "Frontend",
  backend: "Backend",
  data: "Data",
  tests: "Tests",
  docs: "Docs",
  infra: "Deploy and setup",
  other: "Other",
};

/** One piece of work in progress somewhere in the team. */
export interface WorkItem {
  /** Who owns the run: "you" for this computer, else the teammate's name. */
  who: string;
  mine: boolean;
  runId: string;
  taskId: string;
  title: string;
  area: WorkArea;
  files: string[];
  state: string;
  agent?: string;
  member?: string;
}

const ACTIVE = new Set(["queued", "running", "needs_decision", "needs_human"]);
export function activeWork(state: string): boolean {
  return ACTIVE.has(state);
}

const FILE_AREAS: [RegExp, WorkArea][] = [
  [/(^|\/)(test|tests|__tests__|e2e|spec)\/|\.(test|spec)\.[jt]sx?$/i, "tests"],
  [/(^|\/)(docs?)\/|\.mdx?$|(^|\/)readme/i, "docs"],
  [/(^|\/)(migrations?|db|database|prisma|schema)\b|\.sql$/i, "data"],
  [/(^|\/)(\.github|deploy|infra|k8s|helm|terraform|docker)\b|dockerfile|\.ya?ml$|vercel\.json|netlify\.toml|fly\.toml|package(-lock)?\.json$/i, "infra"],
  [/(^|\/)(renderer|components?|pages|views|ui|styles?|public|app\/\(|client|frontend)\b|\.(tsx|jsx|css|scss|html|vue|svelte)$/i, "frontend"],
  [/(^|\/)(server|api|core|backend|services?|routes?|lib|main)\b|\.(py|go|rs|java|rb|php)$/i, "backend"],
];
const WORD_AREAS: [RegExp, WorkArea][] = [
  [/\b(tests?|testing|coverage|e2e|spec)\b/i, "tests"],
  [/\b(docs?|readme|documentation|guide)\b/i, "docs"],
  [/\b(database|migrations?|schema|sql|tables?|seed)\b/i, "data"],
  [/\b(deploy\w*|hosting|ci|pipeline|docker|release|installer|build script)\b/i, "infra"],
  [/\b(ui|ux|frontend|front-end|page|screen|button|navbar|nav bar|menu|layout|css|style|theme|dark mode|modal|sidebar|form|component|animation|responsive)\b/i, "frontend"],
  [/\b(api|backend|back-end|server|endpoint|auth\w*|login|webhook|queue|worker|cache|service|cli|daemon)\b/i, "backend"],
];

/** The area of a task: from its files when it has them, else from its words. */
export function areaOf(task: { title: string; instructions?: string; files?: string[] }): WorkArea {
  const votes = new Map<WorkArea, number>();
  for (const file of task.files ?? []) {
    const path = file.replace(/\\/g, "/");
    const hit = FILE_AREAS.find(([re]) => re.test(path));
    if (hit) votes.set(hit[1], (votes.get(hit[1]) ?? 0) + 1);
  }
  if (votes.size)
    return [...votes.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  const text = `${task.title} ${task.instructions ?? ""}`;
  return WORD_AREAS.find(([re]) => re.test(text))?.[1] ?? "other";
}

const STOP = new Set(
  "the and for with add adds added make makes update updates fix fixes new use using into from that this page task part step first second".split(" "),
);
function keyWords(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
      .map((w) => w.replace(/(?:ing|ed|es|s)$/, ""))
      .filter((w) => w.length >= 3 && !STOP.has(w)),
  );
}

export interface Overlap {
  item: WorkItem;
  reason: string;
}

/** Shared files currently being changed by other runs, in work-map order. */
export function runningFileClashes(
  task: { files?: string[] },
  items: readonly WorkItem[],
  runId: string,
): Array<{ item: WorkItem; files: string[] }> {
  const files = new Set(
    (task.files ?? []).map((file) => file.replace(/\\/g, "/")),
  );
  if (!files.size) return [];
  const clashes: Array<{ item: WorkItem; files: string[] }> = [];
  for (const item of items) {
    if (item.state !== "running" || item.runId === runId) continue;
    const shared = [
      ...new Set(item.files.map((file) => file.replace(/\\/g, "/"))),
    ].filter((file) => files.has(file));
    if (shared.length) clashes.push({ item, files: shared });
  }
  return clashes;
}

/**
 * Work already under way that a new task would duplicate: a shared file, or
 * the same area with at least two of the same key words in the titles.
 */
export function overlapsWith(
  task: { title: string; files?: string[]; area?: WorkArea; instructions?: string },
  items: readonly WorkItem[],
): Overlap[] {
  const area = task.area ?? areaOf(task);
  const words = keyWords(task.title);
  const files = new Set((task.files ?? []).map((f) => f.replace(/\\/g, "/")));
  const out: Overlap[] = [];
  for (const item of items) {
    if (!activeWork(item.state)) continue;
    const shared = item.files.filter((f) => files.has(f.replace(/\\/g, "/")));
    if (shared.length) {
      out.push({ item, reason: `both change ${shared.slice(0, 3).join(", ")}` });
      continue;
    }
    if (item.area !== area || area === "other") continue;
    const common = [...keyWords(item.title)].filter((w) => words.has(w));
    if (common.length >= 2 || (common.length >= 1 && words.size <= 2))
      out.push({ item, reason: `same ${AREA_NAMES[area].toLowerCase()} work (${common.slice(0, 3).join(", ")})` });
  }
  return out.slice(0, 5);
}

const who = (item: WorkItem) => (item.mine ? "you" : item.who);

/** "Frontend: 2 · Backend: 3 · Tests: 1" (active work only). */
export function workSummary(items: readonly WorkItem[]): string {
  const counts = new Map<WorkArea, number>();
  for (const item of items)
    if (activeWork(item.state)) counts.set(item.area, (counts.get(item.area) ?? 0) + 1);
  return WORK_AREAS.filter((a) => counts.get(a))
    .map((a) => `${AREA_NAMES[a]}: ${counts.get(a)}`)
    .join(" · ");
}

/** Who is working on what, grouped by area. */
export function workMapText(items: readonly WorkItem[], opts: { limitPerArea?: number } = {}): string {
  const active = items.filter((i) => activeWork(i.state));
  if (!active.length) return "Nobody is working on anything right now.";
  const limit = opts.limitPerArea ?? 8;
  const lines: string[] = [];
  for (const area of WORK_AREAS) {
    const list = active.filter((i) => i.area === area);
    if (!list.length) continue;
    lines.push(`${AREA_NAMES[area]} (${list.length}):`);
    for (const item of list.slice(0, limit))
      lines.push(
        `- ${item.title.slice(0, 90)} — ${who(item)}${item.member ? `, ${item.member}` : ""}${item.state === "running" ? "" : ` (${item.state.replace("_", " ")})`}`,
      );
    if (list.length > limit) lines.push(`- and ${list.length - limit} more`);
  }
  return lines.join("\n");
}

/** For a planner: everyone else's active work, so it does not duplicate it. */
export function plannerWorkMap(items: readonly WorkItem[], runId: string): string {
  const others = items.filter((i) => i.runId !== runId && activeWork(i.state));
  if (!others.length) return "";
  return [
    "## Team work map (from Pebble, the team's manager)",
    "Work already under way in the team. Do not plan tasks that duplicate it; build on it or pick other work. If your goal needs one of these, wait for it or say so in your notes.",
    workMapText(others, { limitPerArea: 6 }),
  ].join("\n");
}
