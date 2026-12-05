/**
 * Your own LLM servers: a model running somewhere you control (a Kaggle or
 * Colab notebook, RunPod, a home server) behind an OpenAI-compatible API such
 * as vLLM, SGLang, llama.cpp or TGI. Cobble connects by address, lists the
 * server's models and uses one as the team's "free" model.
 *
 * A key, when the server has one, stays in the COBBLE_MODEL_API_KEY
 * environment variable; Cobble never stores it.
 */

export type ServerKind = "kaggle" | "colab" | "runpod" | "vllm";

export interface ServerPreset {
  kind: ServerKind;
  name: string;
  example: string;
  /** Short setup steps shown in the app. */
  steps: string[];
}

export const SERVER_PRESETS: ServerPreset[] = [
  {
    kind: "kaggle",
    name: "Kaggle notebook (free GPU)",
    example: "https://your-tunnel.trycloudflare.com/v1",
    steps: [
      "In a Kaggle notebook with a GPU and internet on, run: !pip install vllm",
      "Start the model on both T4 GPUs: !nohup vllm serve Qwen/Qwen3-8B --dtype half --tensor-parallel-size 2 --max-model-len 16384 --port 8000 --api-key YOUR-OWN-SECRET > vllm.log 2>&1 &",
      "Open a tunnel: !wget -q https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -O cf && chmod +x cf && ./cf tunnel --url http://localhost:8000",
      "Paste the https://….trycloudflare.com address it prints below, with /v1 at the end.",
    ],
  },
  {
    kind: "colab",
    name: "Google Colab",
    example: "https://your-tunnel.trycloudflare.com/v1",
    steps: ["Same as Kaggle: install vllm, run vllm serve with --api-key, open a cloudflared tunnel, paste its address."],
  },
  {
    kind: "runpod",
    name: "RunPod or another GPU host",
    example: "https://POD-ID-8000.proxy.runpod.net/v1",
    steps: ["Start a vLLM template with your model and an API key, then paste the pod's port 8000 address."],
  },
  {
    kind: "vllm",
    name: "Any OpenAI-compatible server",
    example: "http://192.168.1.20:8000/v1",
    steps: ["vLLM, SGLang, llama.cpp server, TGI or LiteLLM: paste the address that ends in /v1."],
  },
];

export interface SavedServer {
  id: string;
  kind: ServerKind;
  name: string;
  baseUrl: string;
  model?: string;
}

/** Cleans what the user pasted into a base address that ends at /v1. */
export function serverAddress(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("Paste the server's full address, starting with http:// or https://.");
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("The address must start with http:// or https://.");
  if (url.username || url.password) throw new Error("Leave the user name and password out of the address; put a key in COBBLE_MODEL_API_KEY.");
  if (url.search || url.hash) throw new Error("Leave anything after ? or # out of the address.");
  let path = url.pathname.replace(/\/+$/, "");
  path = path.replace(/\/(models|chat\/completions|completions)$/, "");
  if (!/\/v\d+$/.test(path)) path = `${path}/v1`;
  return `${url.protocol}//${url.host}${path}`;
}

export interface ServerCheck {
  ok: boolean;
  baseUrl: string;
  models: string[];
  error?: string;
  /** Whether a key was sent (from COBBLE_MODEL_API_KEY). */
  usedKey: boolean;
}

/** Asks the server for its models. */
export async function checkServer(input: string, opts: { fetch?: typeof fetch; env?: NodeJS.ProcessEnv } = {}): Promise<ServerCheck> {
  const baseUrl = serverAddress(input);
  const key = (opts.env ?? process.env).COBBLE_MODEL_API_KEY;
  const base = { baseUrl, usedKey: !!key };
  try {
    const res = await (opts.fetch ?? fetch)(`${baseUrl}/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403)
      return { ...base, ok: false, models: [], error: key ? "The server refused the key in COBBLE_MODEL_API_KEY." : "The server needs a key: set COBBLE_MODEL_API_KEY to the --api-key you gave vLLM, then restart Cobble." };
    if (!res.ok) return { ...base, ok: false, models: [], error: `The server answered ${res.status}. Is the address right and the model still running?` };
    const body = (await res.json().catch(() => ({}))) as { data?: { id?: unknown }[] };
    const models = (body.data ?? []).map((m) => (typeof m.id === "string" ? m.id : "")).filter(Boolean);
    if (!models.length) return { ...base, ok: false, models, error: "The server answered but lists no models yet; wait until the model has loaded." };
    return { ...base, ok: true, models };
  } catch (cause) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    return { ...base, ok: false, models: [], error: /timeout|abort/i.test(msg) ? "No answer within 10 seconds. Tunnels from notebooks stop when the notebook stops." : `Could not reach the server (${msg}).` };
  }
}
