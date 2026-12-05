/**
 * CobbleService methods: local models (Ollama, LM Studio) and the user's own
 * LLM servers (Kaggle, Colab, vLLM). Both end up as the team's "free" model.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { CobbleService } from "./service";
import {
  deleteModel,
  findOllama,
  localStatus,
  modelNameFrom,
  ollamaInstallPlan,
  pullModel,
  sameModel,
  startOllama,
  type LocalStatus,
  type PullProgress,
} from "./local-llm";
import { SERVER_PRESETS, checkServer, serverAddress, type SavedServer, type ServerCheck, type ServerKind, type ServerPreset } from "./llm-servers";

export interface ModelChoice {
  provider: "ollama" | "lmstudio" | "custom";
  model: string;
  baseUrl?: string;
  /** Team members that use this model (agent "free"). */
  usedBy: string[];
}

export interface LocalModelsView extends LocalStatus {
  current: ModelChoice;
}

export interface LlmServersView {
  presets: ServerPreset[];
  saved: SavedServer[];
  current: ModelChoice;
  keySet: boolean;
}

export interface ModelsMethods {
  localModels(this: CobbleService): Promise<LocalModelsView>;
  /** Starts the Ollama server when it is installed but not running. */
  startLocalModels(this: CobbleService): Promise<{ running: boolean; detail?: string }>;
  /** Opens the Ollama installer (winget in a visible window on Windows), or returns the download page. */
  installOllama(this: CobbleService): { started: boolean; url: string };
  /** Starts a download in the background; progress shows in localModels().downloads. */
  downloadLocalModel(this: CobbleService, input: string): Promise<PullProgress>;
  cancelLocalDownload(this: CobbleService, model: string): void;
  deleteLocalModel(this: CobbleService, model: string): Promise<LocalModelsView>;
  /** Makes a local model the team's free model; adds a member that uses it when none does. */
  useLocalModel(this: CobbleService, provider: "ollama" | "lmstudio", model: string, opts?: { addMemberAs?: string }): Promise<ModelChoice>;
  llmServers(this: CobbleService): LlmServersView;
  checkLlmServer(this: CobbleService, address: string): Promise<ServerCheck>;
  /** Saves a server and makes it (with the chosen model) the team's free model. */
  saveLlmServer(this: CobbleService, input: { kind: ServerKind; name?: string; address: string; model: string; addMemberAs?: string }): LlmServersView;
  useLlmServer(this: CobbleService, id: string): LlmServersView;
  removeLlmServer(this: CobbleService, id: string): LlmServersView;
  currentModelChoice(this: CobbleService): ModelChoice;
}

const downloads = new WeakMap<CobbleService, Map<string, { progress: PullProgress; abort: AbortController }>>();
const downloadsOf = (svc: CobbleService) => {
  let map = downloads.get(svc);
  if (!map) downloads.set(svc, (map = new Map()));
  return map;
};

const teamReady = (svc: CobbleService) => {
  try {
    return svc.hasTeam(svc.teamId());
  } catch {
    return false;
  }
};

const ROLES = new Set(["coder", "planner", "reviewer", "tester", "generator", "researcher", "debugger"]);

function ensureMember(svc: CobbleService, role: string | undefined) {
  if (!role || !teamReady(svc)) return;
  if (!ROLES.has(role)) throw new Error(`Role must be one of ${[...ROLES].join(", ")}.`);
  const members = svc.teamMembers();
  if (members.some((m) => m.agent === "free")) return;
  let n = 1;
  while (members.some((m) => m.name === `local${n}`)) n += 1;
  svc.addTeamMember({ name: `local${n}`, role, agent: "free" });
}

export const modelsMethods: ModelsMethods = {
  currentModelChoice(this: CobbleService): ModelChoice {
    const { free } = this.modelWorkerConfig();
    const usedBy = teamReady(this) ? this.teamMembers().filter((m) => m.agent === "free").map((m) => m.name) : [];
    const provider = free.provider === "lmstudio" || free.provider === "custom" ? free.provider : "ollama";
    return { provider, model: free.model, ...(free.baseUrl ? { baseUrl: free.baseUrl } : {}), usedBy };
  },

  async localModels(this: CobbleService): Promise<LocalModelsView> {
    const status = await localStatus({
      fetch: this.llmFetch ?? fetch,
      ollamaPath: this.llmFetch ? undefined : findOllama(),
      downloads: [...downloadsOf(this).values()].map((d) => d.progress),
    });
    // Finished downloads are shown once, then cleared.
    for (const [model, d] of downloadsOf(this)) if (d.progress.status !== "downloading") downloadsOf(this).delete(model);
    return { ...status, current: this.currentModelChoice() };
  },

  async startLocalModels(this: CobbleService) {
    const path = findOllama();
    if (!path) return { running: false, detail: "Ollama is not installed yet. Use Install Ollama first." };
    const running = await startOllama(path, { fetch: this.llmFetch ?? fetch });
    return running ? { running } : { running, detail: "Ollama did not start within 15 seconds. Try opening the Ollama app once." };
  },

  installOllama(this: CobbleService) {
    const plan = ollamaInstallPlan();
    if (!plan.command) return { started: false, url: plan.url };
    try {
      const child = spawn(plan.command[0], plan.command[1], { detached: true, stdio: "ignore" });
      child.on("error", () => undefined);
      child.unref();
      return { started: true, url: plan.url };
    } catch {
      return { started: false, url: plan.url };
    }
  },

  async downloadLocalModel(this: CobbleService, input: string): Promise<PullProgress> {
    const model = modelNameFrom(input);
    const map = downloadsOf(this);
    const existing = map.get(model);
    if (existing?.progress.status === "downloading") return existing.progress;
    const f = this.llmFetch ?? fetch;
    const status = await localStatus({ fetch: f, ollamaPath: this.llmFetch ? undefined : findOllama() });
    if (!status.ollama.running) {
      const started = status.ollama.path ? await startOllama(status.ollama.path, { fetch: f }) : false;
      if (!started)
        return { model, status: "failed", detail: status.ollama.installed ? "Ollama is installed but did not start." : "Install Ollama first; it downloads and runs the models." };
    }
    if (status.ollama.models.some((m) => sameModel(m.id, model))) return { model, status: "done", percent: 100 };
    const abort = new AbortController();
    const entry = { progress: { model, status: "downloading", percent: 0 } as PullProgress, abort };
    map.set(model, entry);
    void pullModel(model, (p) => {
      entry.progress = p;
      if (p.status !== "downloading") this.emit("team", null);
    }, { fetch: f, signal: abort.signal });
    return entry.progress;
  },

  cancelLocalDownload(this: CobbleService, model: string) {
    downloadsOf(this).get(model)?.abort.abort();
  },

  async deleteLocalModel(this: CobbleService, model: string) {
    await deleteModel(modelNameFrom(model), { fetch: this.llmFetch ?? fetch });
    return this.localModels();
  },

  async useLocalModel(this: CobbleService, provider: "ollama" | "lmstudio", model: string, opts: { addMemberAs?: string } = {}) {
    if (provider !== "ollama" && provider !== "lmstudio") throw new Error("Choose Ollama or LM Studio.");
    const name = provider === "ollama" ? modelNameFrom(model) : model.trim();
    const status = await localStatus({ fetch: this.llmFetch ?? fetch });
    const have = provider === "ollama" ? status.ollama.models.map((m) => m.id) : status.lmstudio.models;
    if (!have.some((m) => sameModel(m, name))) throw new Error(`${name} is not downloaded yet${provider === "ollama" ? "; press Download first" : " in LM Studio"}.`);
    this.setModelWorkerConfig({ free: { provider, model: have.find((m) => sameModel(m, name))! } });
    ensureMember(this, opts.addMemberAs);
    this.emit("team", null);
    return this.currentModelChoice();
  },

  llmServers(this: CobbleService): LlmServersView {
    return {
      presets: SERVER_PRESETS,
      saved: this.store.setting<SavedServer[]>("llmServers", []) ?? [],
      current: this.currentModelChoice(),
      keySet: !!process.env.COBBLE_MODEL_API_KEY,
    };
  },

  checkLlmServer(this: CobbleService, address: string) {
    return checkServer(address, { fetch: this.llmFetch ?? fetch });
  },

  saveLlmServer(this: CobbleService, input) {
    const preset = SERVER_PRESETS.find((p) => p.kind === input.kind);
    if (!preset) throw new Error("Choose where the server runs.");
    const baseUrl = serverAddress(input.address);
    const model = String(input.model ?? "").trim();
    if (!/^[\w.:/@+-]{1,120}$/.test(model)) throw new Error("Choose one of the server's models.");
    const saved = this.store.setting<SavedServer[]>("llmServers", []) ?? [];
    const same = saved.find((s) => s.baseUrl === baseUrl);
    const server: SavedServer = { id: same?.id ?? randomUUID(), kind: input.kind, name: (input.name ?? "").trim().slice(0, 60) || preset.name, baseUrl, model };
    this.store.set("llmServers", [server, ...saved.filter((s) => s.id !== server.id)].slice(0, 20));
    this.setModelWorkerConfig({ free: { provider: "custom", baseUrl, model } });
    ensureMember(this, input.addMemberAs);
    this.emit("team", null);
    return this.llmServers();
  },

  useLlmServer(this: CobbleService, id: string) {
    const server = (this.store.setting<SavedServer[]>("llmServers", []) ?? []).find((s) => s.id === id);
    if (!server) throw new Error("That server is not saved.");
    this.setModelWorkerConfig({ free: { provider: "custom", baseUrl: server.baseUrl, model: server.model ?? "" } });
    return this.llmServers();
  },

  removeLlmServer(this: CobbleService, id: string) {
    const saved = this.store.setting<SavedServer[]>("llmServers", []) ?? [];
    this.store.set("llmServers", saved.filter((s) => s.id !== id));
    return this.llmServers();
  },
};
