/**
 * Local models made easy: find Ollama or LM Studio on this PC, show which
 * models are downloaded, download one (from Ollama's library or a Hugging Face
 * GGUF repository), start the Ollama server, and pick a model for the team.
 *
 * Everything talks to the user's own local server on 127.0.0.1. Nothing here
 * handles keys or accounts.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import type { DiskModel, GgufFile, LmStudioModel } from "./local-disk";

export const OLLAMA_URL = "http://127.0.0.1:11434";
export const LMSTUDIO_URL = "http://127.0.0.1:1234";

export interface CatalogModel {
  /** Ollama model name, e.g. "qwen3.5:4b". */
  id: string;
  name: string;
  /** About how big the download is, in GB. */
  sizeGb: number;
  note: string;
}

/** A short list of good models to start with; any other name or Hugging Face repo also works. */
export const MODEL_CATALOG: CatalogModel[] = [
  { id: "qwen3.5:4b", name: "Qwen 3.5 4B", sizeGb: 3.4, note: "Small and quick; a good first model" },
  { id: "qwen3.5:9b", name: "Qwen 3.5 9B", sizeGb: 6.6, note: "Better answers; needs about 8 GB of GPU or 12 GB of RAM" },
  { id: "qwen2.5-coder:7b", name: "Qwen 2.5 Coder 7B", sizeGb: 4.7, note: "Made for code" },
  { id: "qwen3-coder:30b", name: "Qwen 3 Coder 30B", sizeGb: 19, note: "Strong coder; needs a big GPU or 32 GB of RAM" },
  { id: "gemma3:4b", name: "Gemma 3 4B", sizeGb: 3.3, note: "Small, good at plain writing" },
  { id: "llama3.2:3b", name: "Llama 3.2 3B", sizeGb: 2, note: "Smallest; for slow PCs" },
  { id: "gpt-oss:20b", name: "gpt-oss 20B", sizeGb: 14, note: "Strong reasoning; needs 16 GB" },
];

const MODEL_NAME = /^[\w.:/@+-]{1,160}$/;

/**
 * Turns what the user typed into an Ollama model name. A Hugging Face link or
 * "owner/repo" becomes "hf.co/owner/repo" (Ollama downloads GGUF files from
 * Hugging Face that way); a ":Q4_K_M" style suffix picks the quantization.
 */
export function modelNameFrom(input: string): string {
  let text = input.trim();
  const link = /^(?:https?:\/\/)?(?:www\.)?(?:huggingface\.co|hf\.co)\/([\w.-]+\/[\w.-]+)(?:\/[^\s:]*)?(:[\w.-]+)?$/i.exec(text);
  if (link) text = `hf.co/${link[1]}${link[2] ?? ""}`;
  else if (/^[\w.-]+\/[\w.-]+(:[\w.-]+)?$/.test(text) && !/^hf\.co\//i.test(text)) text = `hf.co/${text}`;
  if (!MODEL_NAME.test(text)) throw new Error("That does not look like a model name or a Hugging Face repository.");
  return text;
}

/** Matches "qwen3.5:4b" to an installed "qwen3.5:4b", and "llama3.2" to "llama3.2:latest". */
export function sameModel(a: string, b: string): boolean {
  const norm = (x: string) => (x.includes(":") ? x : `${x}:latest`).toLowerCase();
  return norm(a) === norm(b);
}

export interface InstalledModel {
  id: string;
  sizeGb?: number;
  /** Found in Ollama's folder; Ollama has to be started to use it. */
  onDisk?: boolean;
}

export interface LocalStatus {
  ollama: { installed: boolean; running: boolean; version?: string; path?: string; models: InstalledModel[] };
  lmstudio: { installed: boolean; running: boolean; models: string[]; downloaded: LmStudioModel[]; canStart: boolean };
  /** GGUF files elsewhere (Hugging Face cache, Downloads) that can be added to Ollama. */
  files: GgufFile[];
  /** This PC's memory, to say whether a model fits. */
  memoryGb: number;
  catalog: (CatalogModel & { downloaded: boolean; fits: boolean })[];
  downloads: PullProgress[];
}

export interface PullProgress {
  model: string;
  status: "downloading" | "done" | "failed" | "cancelled";
  /** 0-100 when known. */
  percent?: number;
  detail?: string;
}

type Fetch = typeof fetch;

/** Where Ollama is installed, if it is (PATH, or the usual Windows and macOS places). */
export function findOllama(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync): string | undefined {
  const places = [
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "Ollama", "ollama.exe") : "",
    "/usr/local/bin/ollama",
    "/opt/homebrew/bin/ollama",
    "/usr/bin/ollama",
    "/Applications/Ollama.app/Contents/Resources/ollama",
  ].filter(Boolean);
  for (const p of places) if (exists(p)) return p;
  const which = spawnSync(process.platform === "win32" ? "where" : "which", ["ollama"], { encoding: "utf8", windowsHide: true, timeout: 5_000 });
  const found = which.status === 0 ? which.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean) : undefined;
  return found || undefined;
}

async function getJson<T>(fetchImpl: Fetch, url: string, ms = 2_500): Promise<T | undefined> {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(ms) });
    return res.ok ? ((await res.json()) as T) : undefined;
  } catch {
    return undefined;
  }
}

export async function localStatus(opts: { fetch?: Fetch; ollamaPath?: string | undefined; memoryBytes?: number; downloads?: PullProgress[]; disk?: { ollama?: DiskModel[]; lmstudio?: LmStudioModel[]; lmsPath?: string; files?: GgufFile[] } } = {}): Promise<LocalStatus> {
  const f = opts.fetch ?? fetch;
  const [version, tags, lms] = await Promise.all([
    getJson<{ version?: string }>(f, `${OLLAMA_URL}/api/version`),
    getJson<{ models?: { name?: string; model?: string; size?: number }[] }>(f, `${OLLAMA_URL}/api/tags`),
    getJson<{ data?: { id?: string }[] }>(f, `${LMSTUDIO_URL}/v1/models`),
  ]);
  const models: InstalledModel[] = (tags?.models ?? [])
    .map((m) => ({ id: String(m.name ?? m.model ?? ""), ...(typeof m.size === "number" ? { sizeGb: Math.round((m.size / 1e9) * 10) / 10 } : {}) }))
    .filter((m) => m.id);
  // Models already on disk (downloaded with or without Cobble) count even while Ollama is closed.
  for (const d of opts.disk?.ollama ?? []) if (!models.some((m) => sameModel(m.id, d.id))) models.push({ ...d, onDisk: true });
  const served = (lms?.data ?? []).map((m) => String(m.id ?? "")).filter(Boolean);
  const downloaded = opts.disk?.lmstudio ?? [];
  const memoryGb = Math.round(((opts.memoryBytes ?? totalmem()) / 2 ** 30) * 10) / 10;
  const running = !!version;
  return {
    ollama: { installed: running || !!opts.ollamaPath || !!opts.disk?.ollama?.length, running, ...(version?.version ? { version: version.version } : {}), ...(opts.ollamaPath ? { path: opts.ollamaPath } : {}), models },
    lmstudio: { installed: !!lms || !!opts.disk?.lmsPath || downloaded.length > 0, running: !!lms, models: served, downloaded, canStart: !!opts.disk?.lmsPath },
    files: opts.disk?.files ?? [],
    memoryGb,
    catalog: MODEL_CATALOG.map((m) => ({ ...m, downloaded: models.some((i) => sameModel(i.id, m.id)), fits: memoryGb >= m.sizeGb * 1.4 })),
    downloads: opts.downloads ?? [],
  };
}

/** Starts `ollama serve` in the background and waits until it answers. */
export async function startOllama(path: string, opts: { fetch?: Fetch; spawnImpl?: typeof spawn; waitMs?: number } = {}): Promise<boolean> {
  const f = opts.fetch ?? fetch;
  if (await getJson(f, `${OLLAMA_URL}/api/version`)) return true;
  const child = (opts.spawnImpl ?? spawn)(path, ["serve"], { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => undefined);
  child.unref();
  const until = Date.now() + (opts.waitMs ?? 15_000);
  while (Date.now() < until) {
    if (await getJson(f, `${OLLAMA_URL}/api/version`, 1_000)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * Downloads a model through Ollama, reporting progress. Ollama streams one
 * JSON line per step: {status, total, completed} while downloading and
 * {status:"success"} at the end, or {error}.
 */
export async function pullModel(model: string, onProgress: (p: PullProgress) => void, opts: { fetch?: Fetch; signal?: AbortSignal } = {}): Promise<PullProgress> {
  const f = opts.fetch ?? fetch;
  const report = (p: PullProgress) => (onProgress(p), p);
  let res: Response;
  try {
    res = await f(`${OLLAMA_URL}/api/pull`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, stream: true }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (cause) {
    if (opts.signal?.aborted) return report({ model, status: "cancelled" });
    return report({ model, status: "failed", detail: `Ollama is not answering (${cause instanceof Error ? cause.message : cause}). Start it first.` });
  }
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    return report({ model, status: "failed", detail: pullError(text) || `Ollama answered ${res.status}` });
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let last: PullProgress = report({ model, status: "downloading", percent: 0, detail: "starting" });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg: { status?: string; total?: number; completed?: number; error?: string };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.error) return report({ model, status: "failed", detail: pullError(msg.error) });
        if (msg.status === "success") return report({ model, status: "done", percent: 100 });
        const percent = msg.total && msg.completed !== undefined ? Math.min(99, Math.floor((msg.completed / msg.total) * 100)) : last.percent;
        last = report({ model, status: "downloading", ...(percent !== undefined ? { percent } : {}), detail: msg.status ?? "" });
      }
    }
  } catch (cause) {
    if (opts.signal?.aborted) return report({ model, status: "cancelled" });
    return report({ model, status: "failed", detail: cause instanceof Error ? cause.message : String(cause) });
  }
  return report({ model, status: "failed", detail: "The download stopped before it finished." });
}

function pullError(text: string): string {
  const raw = (() => {
    try {
      return String((JSON.parse(text) as { error?: string }).error ?? text);
    } catch {
      return text;
    }
  })().trim();
  if (/file does not exist|not found|manifest unknown/i.test(raw)) return "Ollama has no model by that name. Check the spelling, or paste a Hugging Face GGUF repository.";
  return raw.slice(0, 300);
}

/** Deletes a downloaded model to free space. */
export async function deleteModel(model: string, opts: { fetch?: Fetch } = {}): Promise<void> {
  const res = await (opts.fetch ?? fetch)(`${OLLAMA_URL}/api/delete`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model }),
  });
  if (!res.ok) throw new Error(pullError(await res.text().catch(() => "")) || `Ollama answered ${res.status}`);
}

/**
 * How to get Ollama on this system. On Windows the installer runs through
 * winget in a visible window, so the user sees and agrees to it there.
 */
export function ollamaInstallPlan(platform: NodeJS.Platform = process.platform): { command?: [string, string[]]; url: string } {
  const url = "https://ollama.com/download";
  if (platform === "win32") return { command: ["cmd.exe", ["/c", "start", "Install Ollama", "cmd", "/k", "winget install -e --id Ollama.Ollama"]], url };
  return { url };
}
