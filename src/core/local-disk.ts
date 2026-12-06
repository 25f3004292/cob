/**
 * Models a user already has on disk, downloaded with or without Cobble, found
 * even while Ollama or LM Studio is closed:
 * - Ollama: the manifests in its models folder (OLLAMA_MODELS, ~/.ollama/models,
 *   or the Linux service's /usr/share/ollama/.ollama/models).
 * - LM Studio: `lms ls --json` when its CLI is installed (it knows a custom
 *   downloads folder), otherwise its usual models folders.
 * - Loose GGUF files: the Hugging Face cache (HF_HUB_CACHE / HF_HOME),
 *   ~/models and ~/Downloads. These can be added to Ollama in one click.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";

export interface DiskModel {
  id: string;
  sizeGb?: number;
}

export interface LmStudioModel {
  /** The name LM Studio's server uses for it, e.g. "qwen_qwen3.5-4b". */
  key: string;
  name: string;
  sizeGb?: number;
  /** Where the GGUF file is, when known. */
  file?: string;
}

export interface GgufFile {
  path: string;
  name: string;
  sizeGb: number;
  source: "huggingface" | "folder";
}

const gb = (bytes: number) => Math.round((bytes / 1e9) * 10) / 10;
const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const list = (p: string) => {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
};
/** Vision projector files ship next to some models; they are not models. */
const isModelGguf = (name: string) => /\.gguf$/i.test(name) && !/^mmproj/i.test(name);

export function ollamaModelDirs(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return [env.OLLAMA_MODELS, join(home, ".ollama", "models"), "/usr/share/ollama/.ollama/models"].filter((d): d is string => !!d);
}

/**
 * Reads Ollama's manifests: manifests/<host>/<namespace>/<model>/<tag>.
 * registry.ollama.ai/library/qwen3.5/4b -> "qwen3.5:4b";
 * hf.co/unsloth/Qwen3.5-4B-GGUF/Q4_K_M -> "hf.co/unsloth/Qwen3.5-4B-GGUF:Q4_K_M".
 */
export function ollamaModelsOnDisk(home: string, env: NodeJS.ProcessEnv = process.env): DiskModel[] {
  const found = new Map<string, DiskModel>();
  for (const dir of ollamaModelDirs(home, env)) {
    const root = join(dir, "manifests");
    for (const host of list(root)) {
      for (const ns of list(join(root, host))) {
        for (const model of list(join(root, host, ns))) {
          const modelDir = join(root, host, ns, model);
          if (!isDir(modelDir)) continue;
          for (const tag of list(modelDir)) {
            const file = join(modelDir, tag);
            let size = 0;
            try {
              const m = JSON.parse(readFileSync(file, "utf8")) as { layers?: { size?: number; mediaType?: string }[] };
              size = (m.layers ?? []).reduce((n, l) => n + (typeof l.size === "number" ? l.size : 0), 0);
            } catch {
              continue;
            }
            const name = host === "registry.ollama.ai" ? (ns === "library" ? model : `${ns}/${model}`) : `${host}/${ns}/${model}`;
            const id = `${name}:${tag}`;
            if (!found.has(id)) found.set(id, { id, ...(size ? { sizeGb: gb(size) } : {}) });
          }
        }
      }
    }
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function findLms(home: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const exe = process.platform === "win32" ? "lms.exe" : "lms";
  const places = [join(home, ".lmstudio", "bin", exe), join(home, ".cache", "lm-studio", "bin", exe)];
  for (const p of places) if (existsSync(p)) return p;
  const which = spawnSync(process.platform === "win32" ? "where" : "which", ["lms"], { encoding: "utf8", windowsHide: true, timeout: 5_000, env });
  return which.status === 0 ? which.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || undefined : undefined;
}

/** Runs a command without blocking the app (Cobble's window stays responsive while it waits). */
export type RunFile = (cmd: string, args: string[], timeoutMs: number) => Promise<{ status: number | null; stdout: string; stderr: string }>;
export const runFile: RunFile = (cmd, args, timeoutMs) =>
  new Promise((done) => {
    execFile(cmd, args, { encoding: "utf8", windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : null) : 0;
      done({ status: code, stdout: String(stdout ?? ""), stderr: String(stderr ?? (error ? error.message : "")) });
    });
  });

/** LM Studio's own list of downloaded models (needs its CLI). */
export async function lmsModels(lms: string, run: RunFile = runFile): Promise<LmStudioModel[] | undefined> {
  const r = await run(lms, ["ls", "--json"], 20_000);
  if (r.status !== 0) return undefined;
  const out = r.stdout;
  const start = out.indexOf("[");
  if (start < 0) return undefined;
  try {
    const rows = JSON.parse(out.slice(start)) as { type?: string; modelKey?: string; displayName?: string; sizeBytes?: number; path?: string }[];
    return rows
      .filter((m) => m.type !== "embedding" && typeof m.modelKey === "string")
      .map((m) => ({ key: m.modelKey!, name: m.displayName || m.modelKey!, ...(typeof m.sizeBytes === "number" ? { sizeGb: gb(m.sizeBytes) } : {}), ...(m.path ? { file: m.path } : {}) }));
  } catch {
    return undefined;
  }
}

/** Without the CLI: LM Studio's usual folders, publisher/repo/file.gguf. */
export function lmStudioModelsOnDisk(home: string): LmStudioModel[] {
  const out: LmStudioModel[] = [];
  for (const root of [join(home, ".lmstudio", "models"), join(home, ".cache", "lm-studio", "models")]) {
    for (const publisher of list(root)) {
      for (const repo of list(join(root, publisher))) {
        const dir = join(root, publisher, repo);
        for (const file of list(dir).filter(isModelGguf)) {
          let size = 0;
          try {
            size = statSync(join(dir, file)).size;
          } catch {}
          // LM Studio names a model after its file, lower case, without the quantization.
          const key = file.replace(/\.gguf$/i, "").replace(/[-_.]?(i?q\d[\w]*|f16|bf16|f32)$/i, "").toLowerCase();
          out.push({ key, name: `${repo.replace(/-GGUF$/i, "")}`, sizeGb: gb(size), file: join(dir, file) });
        }
      }
    }
  }
  return out;
}

export function hfCacheDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.HF_HUB_CACHE) return env.HF_HUB_CACHE;
  if (env.HF_HOME) return join(env.HF_HOME, "hub");
  return join(home, ".cache", "huggingface", "hub");
}

/** GGUF files outside Ollama and LM Studio, a few folders deep, at most 100. */
export function looseGgufFiles(home: string, env: NodeJS.ProcessEnv = process.env): GgufFile[] {
  const out: GgufFile[] = [];
  const seen = new Set<string>();
  const add = (path: string, source: GgufFile["source"], name: string) => {
    if (out.length >= 100 || seen.has(path)) return;
    try {
      const st = statSync(path);
      if (!st.isFile() || st.size < 50_000_000) return;
      seen.add(path);
      out.push({ path, name, sizeGb: gb(st.size), source });
    } catch {}
  };
  // Hugging Face cache: models--owner--repo/snapshots/<rev>/**.gguf
  const hub = hfCacheDir(home, env);
  for (const entry of list(hub).filter((e) => e.startsWith("models--"))) {
    const repo = entry.slice("models--".length).replace(/--/g, "/");
    const snaps = join(hub, entry, "snapshots");
    for (const rev of list(snaps)) walk(join(snaps, rev), 2, (p) => add(p, "huggingface", `${repo} · ${basename(p)}`));
  }
  for (const dir of [join(home, "models"), join(home, "Downloads")]) walk(dir, 2, (p) => add(p, "folder", basename(p)));
  return out;
}

function walk(dir: string, depth: number, onFile: (path: string) => void) {
  for (const name of list(dir)) {
    const p = join(dir, name);
    if (isModelGguf(name)) onFile(p);
    else if (depth > 0 && !name.startsWith(".") && isDir(p)) walk(p, depth - 1, onFile);
  }
}

/** An Ollama name for a GGUF file: "Qwen_Qwen3.5-4B-Q4_K_M.gguf" -> "qwen_qwen3.5-4b-q4_k_m". */
export function ollamaNameFor(file: string): string {
  const base = basename(file.split(sep).join("/")).replace(/\.gguf$/i, "").toLowerCase();
  return base.replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 60) || "local-model";
}

/** Adds a GGUF file to Ollama (`ollama create NAME -f Modelfile`), without copying it by hand. */
export function addGgufToOllama(ollama: string, file: string, name = ollamaNameFor(file)): Promise<{ ok: boolean; name: string; detail?: string }> {
  if (!/\.gguf$/i.test(file) || !existsSync(file)) return Promise.resolve({ ok: false, name, detail: "That GGUF file is not there any more." });
  const dir = mkdtempSync(join(tmpdir(), "cobble-modelfile-"));
  const modelfile = join(dir, "Modelfile");
  writeFileSync(modelfile, `FROM ${JSON.stringify(file)}\n`);
  return new Promise((resolve) => {
    const child = spawn(ollama, ["create", name, "-f", modelfile], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (c: Buffer) => (output = (output + c.toString("utf8")).slice(-4_000));
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const timer = setTimeout(() => child.kill(), 15 * 60_000);
    const done = (ok: boolean, detail?: string) => {
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
      resolve({ ok, name, ...(detail ? { detail } : {}) });
    };
    child.on("error", (e) => done(false, e.message));
    child.on("close", (code) => done(code === 0, code === 0 ? undefined : output.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 300) || `ollama create stopped (${code})`));
  });
}

/** Starts LM Studio's local server with its CLI. */
export async function startLmStudioServer(lms: string, run: RunFile = runFile): Promise<{ ok: boolean; detail?: string }> {
  const r = await run(lms, ["server", "start"], 60_000);
  return r.status === 0 ? { ok: true } : { ok: false, detail: (r.stderr || r.stdout || "LM Studio's server did not start.").trim().slice(-300) };
}
