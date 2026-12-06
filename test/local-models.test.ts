import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { localStatus, modelNameFrom, pullModel, type PullProgress } from "../src/core/local-llm";
import { checkServer, serverAddress, SERVER_PRESETS } from "../src/core/llm-servers";
import { apiAdapters } from "../src/core/team/api-agent";
import { lmStudioModelsOnDisk, looseGgufFiles, ollamaModelsOnDisk, ollamaNameFor } from "../src/core/local-disk";
import { CobbleService } from "../src/core/service";
import { LlmServersPanelView, LocalModelsView } from "../src/renderer/models-settings";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ndjson = (lines: unknown[]) =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const l of lines) c.enqueue(new TextEncoder().encode(`${JSON.stringify(l)}\n`));
        c.close();
      },
    }),
  );

/** A fake Ollama (and optionally LM Studio) on its usual ports. */
function fakeOllama(state: { models: string[]; running?: boolean; lmstudio?: string[]; pullLines?: (model: string) => unknown[] }) {
  const calls: string[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.startsWith("http://127.0.0.1:1234")) return state.lmstudio ? json({ data: state.lmstudio.map((id) => ({ id })) }) : Promise.reject(new Error("ECONNREFUSED"));
    if (state.running === false) throw new Error("ECONNREFUSED");
    if (url.endsWith("/api/version")) return json({ version: "0.12.0" });
    if (url.endsWith("/api/tags")) return json({ models: state.models.map((name) => ({ name, size: 3_400_000_000 })) });
    if (url.endsWith("/api/pull")) {
      const model = JSON.parse(String(init?.body)).model as string;
      const lines = state.pullLines?.(model) ?? [
        { status: "pulling manifest" },
        { status: "downloading", total: 100, completed: 40 },
        { status: "downloading", total: 100, completed: 100 },
        { status: "success" },
      ];
      if (lines.some((l) => (l as { status?: string }).status === "success")) state.models.push(model);
      return ndjson(lines);
    }
    if (url.endsWith("/api/delete")) {
      const model = JSON.parse(String(init?.body)).model as string;
      state.models = state.models.filter((m) => m !== model);
      return json({});
    }
    return json({}, 404);
  }) as typeof fetch;
  return { f, calls };
}

test("model names: Ollama names, Hugging Face links and owner/repo become pullable names", () => {
  assert.equal(modelNameFrom("qwen3.5:4b"), "qwen3.5:4b");
  assert.equal(modelNameFrom("https://huggingface.co/unsloth/Qwen3.5-4B-GGUF"), "hf.co/unsloth/Qwen3.5-4B-GGUF");
  assert.equal(modelNameFrom("huggingface.co/unsloth/Qwen3.5-4B-GGUF:Q4_K_M"), "hf.co/unsloth/Qwen3.5-4B-GGUF:Q4_K_M");
  assert.equal(modelNameFrom("bartowski/Llama-3.2-3B-Instruct-GGUF"), "hf.co/bartowski/Llama-3.2-3B-Instruct-GGUF");
  assert.equal(modelNameFrom("hf.co/a/b"), "hf.co/a/b");
  assert.throws(() => modelNameFrom("rm -rf /"), /does not look like a model/);
});

test("status shows Ollama running, which catalog models are downloaded, and LM Studio's models", async () => {
  const { f } = fakeOllama({ models: ["qwen3.5:4b", "mistral:latest"], lmstudio: ["qwen3-8b"] });
  const s = await localStatus({ fetch: f, memoryBytes: 16 * 2 ** 30 });
  assert.equal(s.ollama.running, true);
  assert.equal(s.ollama.version, "0.12.0");
  assert.equal(s.catalog.find((m) => m.id === "qwen3.5:4b")!.downloaded, true);
  assert.equal(s.catalog.find((m) => m.id === "qwen3.5:9b")!.downloaded, false);
  assert.equal(s.catalog.find((m) => m.id === "qwen3-coder:30b")!.fits, false, "19 GB does not fit in 16 GB");
  assert.deepEqual([s.lmstudio.running, s.lmstudio.models], [true, ["qwen3-8b"]]);
  const off = await localStatus({ fetch: fakeOllama({ models: [], running: false }).f, ollamaPath: "C:/ollama.exe" });
  assert.deepEqual([off.ollama.installed, off.ollama.running], [true, false]);
  const none = await localStatus({ fetch: fakeOllama({ models: [], running: false }).f });
  assert.equal(none.ollama.installed, false);
});

test("a download reports progress and finishes; an unknown model fails with a plain message", async () => {
  const seen: PullProgress[] = [];
  const done = await pullModel("qwen3.5:4b", (p) => seen.push(p), { fetch: fakeOllama({ models: [] }).f });
  assert.equal(done.status, "done");
  assert.ok(seen.some((p) => p.percent === 40), "progress in between");
  const bad = await pullModel("nope:1b", () => undefined, { fetch: fakeOllama({ models: [], pullLines: () => [{ status: "pulling manifest" }, { error: "pull model manifest: file does not exist" }] }).f });
  assert.equal(bad.status, "failed");
  assert.match(bad.detail!, /no model by that name/);
  const stopped = await pullModel("x:1b", () => undefined, { fetch: fakeOllama({ models: [], running: false }).f });
  assert.match(stopped.detail!, /not answering/);
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "cobble-models-"));
  const service = new CobbleService(join(root, ".c.sqlite"), undefined, { teamWorktreeRoot: join(root, ".trees"), teamAdapters: {} });
  service.store.saveProfile("Owner", "");
  const team = service.store.createTeam("Shop", "Plan", root);
  service.store.set("activeTeamId", team.id);
  return { root, service };
}

test("download and use: the model is fetched, chosen as the free model, and a coder that uses it is added", async () => {
  const { root, service } = setup();
  const ollama = fakeOllama({ models: [] });
  service.llmFetch = ollama.f;
  try {
    const before = await service.localModels();
    assert.equal(before.catalog.find((m) => m.id === "qwen3.5:4b")!.downloaded, false);
    await assert.rejects(service.useLocalModel("ollama", "qwen3.5:4b"), /not downloaded yet/);
    const started = await service.downloadLocalModel("qwen3.5:4b");
    assert.equal(started.status, "downloading");
    for (let i = 0; i < 50 && !ollama.calls.some((c) => c.endsWith("/api/pull")); i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    const after = await service.localModels();
    assert.equal(after.catalog.find((m) => m.id === "qwen3.5:4b")!.downloaded, true);
    const choice = await service.useLocalModel("ollama", "qwen3.5:4b", { addMemberAs: "coder" });
    assert.deepEqual([choice.provider, choice.model, choice.usedBy], ["ollama", "qwen3.5:4b", ["local1"]]);
    assert.equal(service.teamMembers().find((m) => m.name === "local1")!.agent, "free");
    await service.useLocalModel("ollama", "qwen3.5:4b", { addMemberAs: "coder" });
    assert.equal(service.teamMembers().filter((m) => m.agent === "free").length, 1, "no second member");
    assert.equal((await service.downloadLocalModel("qwen3.5:4b")).status, "done", "already downloaded");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("LLM servers: addresses are cleaned, a locked server explains the key, and saving makes it the team's model", async () => {
  assert.equal(serverAddress("https://abc.trycloudflare.com"), "https://abc.trycloudflare.com/v1");
  assert.equal(serverAddress("https://abc.trycloudflare.com/v1/"), "https://abc.trycloudflare.com/v1");
  assert.equal(serverAddress("http://10.0.0.5:8000/v1/models"), "http://10.0.0.5:8000/v1");
  assert.throws(() => serverAddress("https://user:pw@host/v1"), /user name and password/);
  assert.throws(() => serverAddress("host:8000"), /http/);
  assert.ok(SERVER_PRESETS.some((p) => p.kind === "kaggle" && p.steps.some((s) => /vllm serve/.test(s))));

  const vllm = (needKey: boolean) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (needKey && auth !== "Bearer s3cret") return json({ error: "unauthorized" }, 401);
      return String(input).endsWith("/v1/models") ? json({ data: [{ id: "Qwen/Qwen3-8B" }] }) : json({}, 404);
    }) as typeof fetch;
  const locked = await checkServer("https://abc.trycloudflare.com", { fetch: vllm(true), env: {} });
  assert.equal(locked.ok, false);
  assert.match(locked.error!, /COBBLE_MODEL_API_KEY/);
  const withKey = await checkServer("https://abc.trycloudflare.com", { fetch: vllm(true), env: { COBBLE_MODEL_API_KEY: "s3cret" } });
  assert.deepEqual([withKey.ok, withKey.models], [true, ["Qwen/Qwen3-8B"]]);

  const { root, service } = setup();
  service.llmFetch = vllm(false);
  try {
    assert.equal((await service.checkLlmServer("https://abc.trycloudflare.com")).ok, true);
    const view = service.saveLlmServer({ kind: "kaggle", address: "https://abc.trycloudflare.com", model: "Qwen/Qwen3-8B", addMemberAs: "coder" });
    assert.equal(view.saved[0]!.name, "Kaggle notebook (free GPU)");
    assert.deepEqual([view.current.provider, view.current.baseUrl, view.current.model, view.current.usedBy], ["custom", "https://abc.trycloudflare.com/v1", "Qwen/Qwen3-8B", ["local1"]]);
    assert.equal(service.removeLlmServer(view.saved[0]!.id).saved.length, 0);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a server without a key is usable by the free agent (the key is optional for your own server)", async () => {
  const sessionDir = mkdtempSync(join(tmpdir(), "cobble-free-"));
  const adapter = apiAdapters({
    sessionDir,
    config: () => ({ claudeModel: "claude-opus-5-5", claudeEffort: "high", free: { provider: "custom", model: "Qwen/Qwen3-8B", baseUrl: "https://abc.trycloudflare.com/v1" } }),
    env: {},
    fetch: (async () => json({ data: [{ id: "Qwen/Qwen3-8B" }] })) as typeof fetch,
  }).free;
  const found = await adapter.detect();
  assert.equal(found.installed, true, found.error);
  rmSync(sessionDir, { recursive: true, force: true });
});

test("the settings sections render the local model list and the Kaggle steps", () => {
  const current = { provider: "ollama" as const, model: "", usedBy: [] };
  const local = renderToStaticMarkup(
    React.createElement(LocalModelsView, {
      view: {
        ollama: { installed: false, running: false, models: [] },
        lmstudio: { installed: true, running: false, models: [], downloaded: [{ key: "qwen_qwen3.5-4b", name: "Qwen Qwen3.5 4B", sizeGb: 3.7, file: "C:/m/q.gguf" }], canStart: true },
        files: [{ path: "C:/Users/x/Downloads/phi-4-Q4_K_M.gguf", name: "phi-4-Q4_K_M.gguf", sizeGb: 8.4, source: "folder" }],
        memoryGb: 16,
        catalog: [{ id: "qwen3.5:4b", name: "Qwen 3.5 4B", sizeGb: 3.4, note: "Small", downloaded: false, fits: true }],
        downloads: [],
        current,
      },
      role: "coder",
      onRole: () => undefined,
      onInstall: () => undefined,
      onStart: () => undefined,
      onDownload: () => undefined,
      onCancel: () => undefined,
      onUse: () => undefined,
      onDelete: () => undefined,
      onStartLmStudio: () => undefined,
      onAddToOllama: () => undefined,
    }),
  );
  assert.match(local, /not installed.*Install Ollama/);
  assert.match(local, /server off.*Start LM Studio server/);
  assert.match(local, /Qwen Qwen3.5 4B<\/td><td>3.7 GB<\/td><td>In LM Studio<\/td>/);
  assert.match(local, /Other model files on this PC.*phi-4-Q4_K_M.gguf.*8.4 GB/);
  assert.match(local, /Qwen 3.5 4B.*about 3.4 GB.*Not downloaded.*Download and use/);
  assert.match(local, /Hugging Face/);
  const servers = renderToStaticMarkup(
    React.createElement(LlmServersPanelView, {
      view: { presets: SERVER_PRESETS, saved: [], current, keySet: false },
      onCheck: () => undefined,
      onSave: () => undefined,
      onUse: () => undefined,
      onRemove: () => undefined,
    }),
  );
  assert.match(servers, /LLM servers/);
  assert.match(servers, /Kaggle notebook \(free GPU\)/);
  assert.match(servers, /vllm serve Qwen\/Qwen3-8B/);
  assert.match(servers, /COBBLE_MODEL_API_KEY is not set/);
});

/** A home folder with models downloaded without Cobble, in each tool's own layout. */
function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), "cobble-home-"));
  const manifest = (rel: string, size: number) => {
    const file = join(home, ".ollama", "models", "manifests", rel);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify({ layers: [{ size }, { size: 1000 }] }));
  };
  manifest("registry.ollama.ai/library/qwen3.5/2b", 2_012_012_448);
  manifest("registry.ollama.ai/library/qwen3.5/9b-q4_K_M", 6_600_000_000);
  manifest("registry.ollama.ai/someone/tiny/latest", 500_000_000);
  manifest("hf.co/unsloth/Qwen3.5-4B-GGUF/Q4_K_M", 3_400_000_000);
  const big = (path: string, mb: number) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "");
    truncateSync(path, mb * 1_000_000);
  };
  big(join(home, ".lmstudio", "models", "bartowski", "Qwen_Qwen3.5-4B-GGUF", "Qwen_Qwen3.5-4B-Q4_K_M.gguf"), 60);
  big(join(home, ".lmstudio", "models", "bartowski", "Qwen_Qwen3.5-4B-GGUF", "mmproj-Qwen_Qwen3.5-4B-f16.gguf"), 60);
  big(join(home, ".cache", "huggingface", "hub", "models--TheBloke--phi-GGUF", "snapshots", "abc", "phi.Q4_K_M.gguf"), 80);
  big(join(home, "Downloads", "llama-3.2-3b-q4_k_m.gguf"), 70);
  writeFileSync(join(home, "Downloads", "notes.txt"), "x");
  return home;
}

test("models downloaded without Cobble are found on disk: Ollama manifests, LM Studio folders, Hugging Face cache and Downloads", () => {
  const home = fakeHome();
  try {
    const ollama = ollamaModelsOnDisk(home, {});
    assert.deepEqual(ollama.map((m) => m.id), ["hf.co/unsloth/Qwen3.5-4B-GGUF:Q4_K_M", "qwen3.5:2b", "qwen3.5:9b-q4_K_M", "someone/tiny:latest"]);
    assert.equal(ollama.find((m) => m.id === "qwen3.5:2b")!.sizeGb, 2);
    const custom = ollamaModelsOnDisk(mkdtempSync(join(tmpdir(), "cobble-empty-")), { OLLAMA_MODELS: join(home, ".ollama", "models") });
    assert.equal(custom.length, 4, "OLLAMA_MODELS points to a custom folder");
    const lms = lmStudioModelsOnDisk(home);
    assert.equal(lms.length, 1, "the vision projector file is not a model");
    assert.equal(lms[0]!.key, "qwen_qwen3.5-4b");
    assert.equal(lms[0]!.name, "Qwen_Qwen3.5-4B");
    const files = looseGgufFiles(home, {});
    assert.deepEqual(files.map((f) => [f.source, f.name]).sort(), [["folder", "llama-3.2-3b-q4_k_m.gguf"], ["huggingface", "TheBloke/phi-GGUF · phi.Q4_K_M.gguf"]]);
    assert.equal(ollamaNameFor("C:/x/Qwen_Qwen3.5-4B-Q4_K_M.gguf"), "qwen_qwen3.5-4b-q4_k_m");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("with Ollama closed, its downloaded models still show as downloaded, and only files Cobble found can be added to Ollama", async () => {
  const home = fakeHome();
  const { root, service } = setup();
  service.llmFetch = fakeOllama({ models: [], running: false }).f;
  service.llmHome = home;
  try {
    const view = await service.localModels();
    assert.equal(view.ollama.running, false);
    assert.equal(view.ollama.installed, true, "models on disk mean Ollama is installed");
    assert.ok(view.ollama.models.some((m) => m.id === "qwen3.5:2b" && m.onDisk));
    assert.equal(view.catalog.find((m) => m.id === "qwen3.5:9b")!.downloaded, false, "9b-q4_K_M is a different tag");
    assert.equal(view.lmstudio.installed, true);
    assert.equal(view.lmstudio.downloaded[0]!.key, "qwen_qwen3.5-4b");
    assert.equal(view.files.length, 2);
    await assert.rejects(service.addGgufToOllama(join(home, "elsewhere.gguf")), /did not find that file/);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(home, { recursive: true, force: true });
  }
});
