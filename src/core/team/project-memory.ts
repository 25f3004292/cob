/**
 * What Cobble knows about the project when it answers in the chat: what has
 * been finished, what is open, and the entries most relevant to the question.
 * Built from the backlog and the run history kept in Cobble's own database, so
 * it is always current and needs no training. Secret-looking text is removed.
 */
import type { TeamRun } from "./types";

export const PROJECT_MEMORY_LIMITS = {
  done: 25,
  relevant: 5,
  entryChars: 320,
  labelChars: 90,
};

export interface ProjectMemory {
  /** Short names of finished backlog items, newest last. */
  done: string[];
  /** Entries (finished, open, flagged or recent runs) that match the question. */
  relevant: string[];
}

/** Removes anything that looks like a key, token or password. */
export function redactSecrets(text: string): string {
  return text
    .replace(
      /\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|xox[abp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
      "[redacted]",
    )
    .replace(
      /\b((?:api[_-]?key|token|secret|password|passwd|bearer)\s*[:=]\s*)\S+/gi,
      "$1[redacted]",
    )
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted]");
}

type Entry = { kind: "done" | "open" | "flagged" | "run"; text: string };

function backlogEntries(content: string): Entry[] {
  const entries: Entry[] = [];
  for (const line of content.split(/\r?\n/)) {
    const m = /^\s*- \[([ xX!rm])\]\s+(.+)$/.exec(line);
    if (!m) continue;
    const mark = m[1]!.toLowerCase();
    entries.push({
      kind: mark === "x" ? "done" : mark === "!" ? "flagged" : "open",
      text: m[2]!.trim(),
    });
  }
  return entries;
}

/** "Token efficiency 3, redone on current code — review only…" → "Token efficiency 3, redone on current code". */
export function shortItemName(text: string): string {
  const name = text
    .replace(/^\([^)]*\)\s*/, "")
    .split(/\s+(?:—|--)\s+|:\s/)[0]!
    .trim();
  return name.length > PROJECT_MEMORY_LIMITS.labelChars
    ? `${name.slice(0, PROJECT_MEMORY_LIMITS.labelChars - 1)}…`
    : name;
}

const STOP = new Set(
  "a an the and or of to in on for with is are was were be it this that what which who how when where why do does did done have has had i me my we our you your can could should would will about from at by as not any all there their them they he she his her its into than then so if just also please tell show cobble planner".split(
    " ",
  ),
);
/** Very light stemming: "deploying", "deployed", "deploys" all match "deploy". */
export function stem(word: string): string {
  const cut = word.replace(/(?:ing|ed|es|s)$/, "");
  // "running" → "runn" → "run"; words without an ending stay as they are.
  return cut !== word ? cut.replace(/(.)\1$/, "$1") : word;
}
function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
    .filter((w) => !STOP.has(w))
    .map(stem)
    .filter((w) => w.length >= 3);
}

/** Builds the memory for one question (word matching). */
export function projectMemory(
  backlog: string,
  runs: Pick<TeamRun, "state" | "goal" | "updatedAt">[],
  question: string,
): ProjectMemory {
  const entries = backlogEntries(backlog);
  const done = entries
    .filter((e) => e.kind === "done")
    .slice(-PROJECT_MEMORY_LIMITS.done)
    .map((e) => redactSecrets(shortItemName(e.text)));
  const pool: Entry[] = [
    ...entries,
    ...runs.map((r) => ({
      kind: "run" as const,
      text: `${r.state} run (${r.updatedAt.slice(0, 10)}): ${r.goal.split(/\r?\n/)[0]!.replace(/^Backlog item:\s*/, "")}`,
    })),
  ];
  const asked = new Set(words(question));
  const relevant = asked.size
    ? pool
        .map((entry, index) => {
          const have = new Set(words(entry.text));
          let score = 0;
          for (const w of asked) if (have.has(w)) score++;
          return { entry, index, score };
        })
        .filter((s) => s.score > 0)
        // Best match first; for ties, the newer entry.
        .sort((a, b) => b.score - a.score || b.index - a.index)
        .slice(0, PROJECT_MEMORY_LIMITS.relevant)
        .map(({ entry }) => {
          const text = redactSecrets(entry.text);
          const label =
            entry.kind === "done"
              ? "Done"
              : entry.kind === "open"
                ? "Open"
                : entry.kind === "flagged"
                  ? "Needs attention"
                  : "Run";
          return `${label}: ${text.length > PROJECT_MEMORY_LIMITS.entryChars ? `${text.slice(0, PROJECT_MEMORY_LIMITS.entryChars - 1)}…` : text}`;
        })
    : [];
  return { done, relevant };
}

/**
 * Cobble's own reply when no AI model can answer: what it knows, and how to
 * get an AI answer back.
 */
export function offlineReply(input: {
  reasons: string[];
  live: string;
  memory: ProjectMemory;
}): string {
  const lines = [
    `No AI model can answer right now${input.reasons.length ? ` (${input.reasons.join("; ")})` : ""}, so here is what I know.`,
  ];
  if (input.live.trim()) lines.push("", input.live.trim());
  if (input.memory.relevant.length)
    lines.push("", "About your question:", ...input.memory.relevant.map((r) => `- ${r}`));
  if (input.memory.done.length)
    lines.push("", `Recently finished: ${input.memory.done.slice(-5).join("; ")}.`);
  lines.push(
    "",
    "To get AI answers back, wait for the usage limit to reset, or switch models here, for example “make claude the planner”.",
  );
  return lines.join("\n");
}

/** Turns texts into vectors; null when no embedding model is available. */
export type Embedder = (texts: string[]) => Promise<number[][] | null>;

function cosine(a: number[], b: number[]): number {
  let dot = 0,
    na = 0,
    nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * Like projectMemory, but when a local embedding model is available the
 * relevant entries are ranked by meaning as well as by words. Falls back to
 * word matching whenever the model is missing, slow or fails.
 */
export async function projectMemorySmart(
  backlog: string,
  runs: Pick<TeamRun, "state" | "goal" | "updatedAt">[],
  question: string,
  embed?: Embedder,
): Promise<ProjectMemory> {
  const base = projectMemory(backlog, runs, question);
  if (!embed || !question.trim()) return base;
  const entries = backlogEntries(backlog);
  const pool = [
    ...entries.map((e) => ({
      label: e.kind === "done" ? "Done" : e.kind === "open" ? "Open" : "Needs attention",
      text: redactSecrets(e.text),
    })),
    ...runs.map((r) => ({
      label: "Run",
      text: redactSecrets(`${r.state} run (${r.updatedAt.slice(0, 10)}): ${r.goal.split(/\r?\n/)[0]!.replace(/^Backlog item:\s*/, "")}`),
    })),
  ].slice(-200);
  if (!pool.length) return base;
  try {
    const vectors = await embed([question, ...pool.map((p) => p.text.slice(0, 1000))]);
    if (!vectors || vectors.length !== pool.length + 1) return base;
    const [q, ...rest] = vectors;
    const ranked = rest
      .map((v, i) => ({ i, score: cosine(q!, v) }))
      .filter((r) => r.score >= 0.35)
      .sort((a, b) => b.score - a.score)
      .slice(0, PROJECT_MEMORY_LIMITS.relevant)
      .map(({ i }) => {
        const { label, text } = pool[i]!;
        return `${label}: ${text.length > PROJECT_MEMORY_LIMITS.entryChars ? `${text.slice(0, PROJECT_MEMORY_LIMITS.entryChars - 1)}…` : text}`;
      });
    // Meaning first, then any word matches it missed.
    const relevant = [...new Set([...ranked, ...base.relevant])].slice(0, PROJECT_MEMORY_LIMITS.relevant);
    return { ...base, relevant };
  } catch {
    return base;
  }
}

/**
 * Uses an embedding model already installed in Ollama on this computer
 * (for example nomic-embed-text or all-minilm). Never downloads one. Short
 * timeouts; remembers vectors for texts it has seen.
 */
export function ollamaEmbedder(
  opts: { baseUrl?: string; timeoutMs?: number; fetch?: typeof fetch } = {},
): Embedder {
  const base = (opts.baseUrl ?? "http://127.0.0.1:11434").replace(/\/$/, "");
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 4000;
  const cache = new Map<string, number[]>();
  let model: { name: string | null; checkedAt: number } | undefined;
  const findModel = async () => {
    if (model && Date.now() - model.checkedAt < 5 * 60_000) return model.name;
    let name: string | null = null;
    try {
      const response = await doFetch(`${base}/api/tags`, { signal: AbortSignal.timeout(1500) });
      const data = (await response.json()) as { models?: { name?: string }[] };
      name = data.models?.map((m) => m.name ?? "").find((n) => /embed|minilm|bge|e5-/i.test(n)) ?? null;
    } catch {
      name = null;
    }
    model = { name, checkedAt: Date.now() };
    return name;
  };
  return async (texts) => {
    const name = await findModel();
    if (!name) return null;
    const missing = [...new Set(texts.filter((t) => !cache.has(t)))];
    if (missing.length) {
      const response = await doFetch(`${base}/api/embed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: name, input: missing }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return null;
      const data = (await response.json()) as { embeddings?: number[][] };
      if (!Array.isArray(data.embeddings) || data.embeddings.length !== missing.length) return null;
      missing.forEach((t, i) => cache.set(t, data.embeddings![i]!));
      if (cache.size > 5000) cache.clear();
    }
    return texts.map((t) => cache.get(t)!);
  };
}
