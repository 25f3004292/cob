/**
 * The command palette's items: chat commands, screens, recent runs, open plan
 * items and indexed files, and a plain search over them. No Node imports, so
 * the app's screen can use it too.
 */

export type PaletteKind = "command" | "screen" | "run" | "plan" | "file";

export interface PaletteItem {
  kind: PaletteKind;
  /** A command that needs more words: it fills the chat box instead of being sent. */
  prefill?: boolean;
  label: string;
  /** Shown after the label, dimmer. */
  hint?: string;
  /** command: the chat text to send; screen: tab or panel name; run: run id; plan: item text; file: path. */
  value: string;
}

/** Chat commands worth finding by name (the chat understands each as written). */
export const PALETTE_COMMANDS: readonly { label: string; text: string; hint?: string; prefill?: boolean }[] = [
  { label: "Status", text: "status", hint: "what is happening" },
  { label: "What needs me", text: "what needs me" },
  { label: "Usage limits", text: "limits" },
  { label: "Show the plan queue", text: "queue" },
  { label: "Who is working on what", text: "who is working on what" },
  { label: "Agent health", text: "how are the agents?" },
  { label: "Run the local stage", text: "run the stage" },
  { label: "What's new", text: "what's new?" },
  { label: "Data health", text: "data health" },
  { label: "Flaky tests", text: "which tests are flaky?" },
  { label: "What the team has learned", text: "what have you learned?" },
  { label: "Remember a lesson", text: "remember: ", prefill: true },
  { label: "Forget a lesson", text: "forget lesson ", prefill: true },
  { label: "Your rules", text: "my rules" },
  { label: "Add a rule", text: "rule: ", prefill: true },
  { label: "Forget a rule", text: "forget rule ", prefill: true },
  { label: "Research topics", text: "topics" },
  { label: "Research a question", text: "research: ", prefill: true },
  { label: "Drop a research topic", text: "drop topic ", prefill: true },
  { label: "Research findings", text: "findings" },
  { label: "Research mode on", text: "research mode on" },
  { label: "Research mode off", text: "research mode off" },
  { label: "Scan the code for improvements", text: "scan the code" },
  { label: "Data sources", text: "data sources" },
  { label: "Add a data source", text: "add data source ", prefill: true },
  { label: "Remove a data source", text: "remove data source ", prefill: true },
  { label: "Sync data now", text: "sync data" },
  { label: "Datasets", text: "datasets" },
  { label: "Export settings", text: "export settings", hint: "to move Cobble to another PC" },
  { label: "Import settings", text: "import settings from ", prefill: true },
  { label: "Set the priority", text: "priority: ", prefill: true },
  { label: "Add to the plan", text: "add ", prefill: true },
  { label: "Fix something", text: "fix: ", prefill: true },
  { label: "When an agent runs out, use…", text: "when codex runs out use ", prefill: true },
  { label: "Push the code to a repository", text: "push the code to ", prefill: true },
  { label: "Push fixes to a pull request", text: "push the fixes to PR ", prefill: true },
  { label: "Pull requests", text: "pull requests" },
  { label: "Git", text: "git" },
  { label: "Pilot until a date", text: "pilot until ", prefill: true },
  { label: "Stop the team", text: "stop", hint: "asks first" },
  { label: "Continue", text: "continue", hint: "asks first" },
  { label: "Start Autopilot", text: "start autopilot", hint: "asks first" },
  { label: "Auto mode on", text: "auto mode on" },
  { label: "Auto mode off", text: "auto mode off" },
  { label: "Review only risky work", text: "review risky" },
  { label: "Review always", text: "review always" },
  { label: "Local helper off", text: "helpers off" },
  { label: "Local helper on", text: "helpers on" },
  { label: "Help", text: "help", hint: "every command" },
];

export const PALETTE_SCREENS: readonly { label: string; value: string; hint?: string }[] = [
  { label: "Agent Team", value: "tab:Agents" },
  { label: "Plan Guard", value: "tab:Home" },
  { label: "Discussions", value: "tab:Chats" },
  { label: "Workspace & Plan", value: "tab:Teams" },
  { label: "Join Requests", value: "tab:Invites" },
  { label: "Git", value: "panel:git" },
  { label: "What's new", value: "panel:whats-new" },
  { label: "Agent health", value: "panel:health" },
  { label: "Logs", value: "panel:logs" },
  { label: "Local stage", value: "panel:stage", hint: "reports" },
  { label: "Files", value: "panel:files", hint: "read the code" },
  { label: "Memory", value: "panel:memory", hint: "what the team has learned" },
  { label: "Changes", value: "panel:changes", hint: "review work before it merges" },
  { label: "Preview", value: "panel:preview", hint: "see the project running" },
  { label: "Run and ship", value: "panel:run", hint: "run settings and deploys" },
  { label: "Local models and LLM servers", value: "tab:Profile", hint: "Ollama, Hugging Face, Kaggle, vLLM" },
];

export interface PaletteSource {
  runs: { id: string; goal: string; state: string }[];
  planItems: string[];
  files: string[];
}

function shortGoal(goal: string): string {
  const g = goal
    .replace(/^Backlog item:\s*/i, "")
    .replace(/^- \[[ xm!r]\]\s*(?:\([^)]*\)\s*)?/i, "")
    .split(/\r?\n/)[0]!;
  return (g.split(/ — done when:| -- done when:|: /)[0] ?? g).slice(0, 90);
}

export function paletteItems(source: PaletteSource): PaletteItem[] {
  return [
    ...PALETTE_COMMANDS.map((c) => ({ kind: "command" as const, label: c.label, value: c.text, ...(c.hint ? { hint: c.hint } : {}), ...(c.prefill ? { prefill: true } : {}) })),
    ...PALETTE_SCREENS.map((s) => ({ kind: "screen" as const, label: s.label, value: s.value, ...(s.hint ? { hint: s.hint } : {}) })),
    ...source.runs.slice(0, 20).map((r) => ({ kind: "run" as const, label: shortGoal(r.goal), hint: `run ${r.id.slice(0, 8)} · ${r.state}`, value: r.id })),
    ...source.planItems.slice(0, 60).map((t) => ({ kind: "plan" as const, label: shortGoal(t), hint: "plan item", value: t })),
    ...source.files.slice(0, 3000).map((f) => ({ kind: "file" as const, label: f.split("/").pop()!, hint: f, value: f })),
  ];
}

const KIND_ORDER: Record<PaletteKind, number> = { command: 0, screen: 1, run: 2, plan: 3, file: 4 };

/**
 * Items matching every typed word (in the label or hint), best first: label
 * starts with the query, then whole words in the label, then the rest.
 */
export function searchPalette(items: readonly PaletteItem[], query: string, limit = 12): PaletteItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items.filter((i) => i.kind === "command" || i.kind === "screen").slice(0, limit);
  const words = q.split(/\s+/);
  const scored: { item: PaletteItem; score: number }[] = [];
  for (const item of items) {
    const label = item.label.toLowerCase();
    const all = `${label} ${(item.hint ?? "").toLowerCase()}`;
    if (!words.every((w) => all.includes(w))) continue;
    let score = KIND_ORDER[item.kind];
    if (label.startsWith(q)) score -= 20;
    else if (words.every((w) => new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(label))) score -= 10;
    else if (words.every((w) => label.includes(w))) score -= 5;
    scored.push({ item, score });
  }
  return scored.sort((a, b) => a.score - b.score || a.item.label.length - b.item.label.length).slice(0, limit).map((s) => s.item);
}
