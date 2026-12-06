/**
 * Settings, next to Agents: two ways to give the team a model without a paid
 * subscription.
 * - Local models: Ollama or LM Studio on this PC. Shows what is downloaded,
 *   downloads a model in one click (or any Hugging Face GGUF repo), starts
 *   Ollama, and uses the model for the team.
 * - LLM servers: a model you run elsewhere (Kaggle, Colab, RunPod, vLLM).
 */
import React, { useCallback, useEffect, useState } from "react";
import type { PullProgress } from "../core/local-llm";
import type { ServerCheck, ServerKind } from "../core/llm-servers";
import type { LlmServersView, LocalModelsView, ModelChoice } from "../core/service-models";

const clean = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");

function CurrentModel({ current }: { current: ModelChoice }) {
  if (!current.model) return <p className="models-current">No free or local model is chosen yet.</p>;
  const where = current.provider === "custom" ? current.baseUrl : current.provider === "lmstudio" ? "LM Studio" : "Ollama";
  return (
    <p className="models-current">
      In use: <strong>{current.model}</strong> ({where}).{" "}
      {current.usedBy.length ? `Used by ${current.usedBy.join(", ")}.` : "No team member uses it yet; pick a role when you choose a model."}
    </p>
  );
}

function ProgressBar({ p }: { p: PullProgress }) {
  return (
    <span className="models-progress" role="status">
      {p.status === "downloading" ? (
        <>
          <progress max={100} value={p.percent ?? 0} /> {p.percent ?? 0}%{p.detail ? ` · ${p.detail}` : ""}
        </>
      ) : p.status === "done" ? (
        "Downloaded"
      ) : p.status === "cancelled" ? (
        "Cancelled"
      ) : (
        `Failed: ${p.detail ?? "unknown error"}`
      )}
    </span>
  );
}

export function LocalModelsView({
  view,
  busy,
  note,
  role,
  onRole,
  onInstall,
  onStart,
  onDownload,
  onCancel,
  onUse,
  onDelete,
  onStartLmStudio,
  onAddToOllama,
}: {
  view: LocalModelsView;
  busy?: boolean;
  note?: string;
  role: string;
  onRole: (role: string) => void;
  onInstall: () => void;
  onStart: () => void;
  onDownload: (model: string) => void;
  onCancel: (model: string) => void;
  onUse: (provider: "ollama" | "lmstudio", model: string) => void;
  onDelete: (model: string) => void;
  onStartLmStudio: () => void;
  onAddToOllama: (file: string) => void;
}) {
  const [custom, setCustom] = useState("");
  const progress = (id: string) => view.downloads.find((d) => d.model === id);
  const { ollama, lmstudio } = view;
  const catalogIds = new Set(view.catalog.map((m) => m.id));
  const norm = (x: string) => (x.includes(":") ? x : `${x}:latest`).toLowerCase();
  const others = ollama.models.filter((m) => !view.catalog.some((c) => norm(c.id) === norm(m.id)));
  // LM Studio: what is downloaded there, plus anything its server lists that the scan missed.
  const lmRows = [
    ...lmstudio.downloaded,
    ...lmstudio.models.filter((id) => !lmstudio.downloaded.some((d) => d.key === id)).map((id) => ({ key: id, name: id })),
  ] as { key: string; name: string; sizeGb?: number; file?: string }[];
  const lmInUse = (key: string) => view.current.provider === "lmstudio" && view.current.model === key;
  return (
    <section className="panel models-settings" aria-label="Local models">
      <h2>Local models</h2>
      <p className="small">Free models that run on this PC. Nothing leaves your computer.</p>
      <CurrentModel current={view.current} />
      <div className="models-engine">
        <strong>Ollama</strong>{" "}
        {ollama.running ? (
          <span>running{ollama.version ? ` (version ${ollama.version})` : ""}</span>
        ) : ollama.installed ? (
          <>
            <span>installed, not running</span>{" "}
            <button type="button" disabled={busy} onClick={onStart}>
              Start Ollama
            </button>
          </>
        ) : (
          <>
            <span>not installed</span>{" "}
            <button type="button" disabled={busy} onClick={onInstall}>
              Install Ollama
            </button>
          </>
        )}
        {" · "}
        <strong>LM Studio</strong>{" "}
        {lmstudio.running ? (
          <span>server running</span>
        ) : lmstudio.installed ? (
          <>
            <span>server off</span>{" "}
            {lmstudio.canStart ? (
              <button type="button" disabled={busy} onClick={onStartLmStudio}>
                Start LM Studio server
              </button>
            ) : null}
          </>
        ) : (
          <span>not installed</span>
        )}
      </div>
      <label className="models-role">
        Give the model a role{" "}
        <select value={role} onChange={(e) => onRole(e.target.value)} aria-label="role for the local model">
          <option value="">No new member</option>
          <option value="coder">Coder</option>
          <option value="reviewer">Reviewer</option>
          <option value="tester">Tester</option>
          <option value="planner">Planner</option>
        </select>
      </label>
      <table className="models-table">
        <thead>
          <tr>
            <th>Model</th>
            <th>Size</th>
            <th>On this PC</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {view.catalog.map((m) => {
            const p = progress(m.id);
            const inUse = view.current.provider === "ollama" && norm(view.current.model) === norm(m.id);
            return (
              <tr key={m.id}>
                <td title={m.id}>
                  {m.name}
                  <div className="small">{m.note}{m.fits ? "" : " · may be too big for this PC"}</div>
                </td>
                <td>about {m.sizeGb} GB</td>
                <td>{p && p.status === "downloading" ? <ProgressBar p={p} /> : m.downloaded ? (ollama.running ? "Downloaded" : "Downloaded (Ollama starts when you use it)") : "Not downloaded"}</td>
                <td>
                  {p?.status === "downloading" ? (
                    <button type="button" onClick={() => onCancel(m.id)}>
                      Cancel
                    </button>
                  ) : m.downloaded ? (
                    <>
                      <button type="button" disabled={busy || inUse} onClick={() => onUse("ollama", m.id)}>
                        {inUse ? "In use" : "Use"}
                      </button>
                      <button type="button" disabled={busy || inUse} onClick={() => onDelete(m.id)}>
                        Delete
                      </button>
                    </>
                  ) : (
                    <button type="button" disabled={busy} onClick={() => onDownload(m.id)}>
                      Download and use
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
          {others.map((m) => (
            <tr key={m.id}>
              <td>{m.id}</td>
              <td>{m.sizeGb ? `${m.sizeGb} GB` : "—"}</td>
              <td>{m.onDisk ? "Downloaded (Ollama starts when you use it)" : "Downloaded"}</td>
              <td>
                <button type="button" disabled={busy} onClick={() => onUse("ollama", m.id)}>
                  Use
                </button>
                <button type="button" disabled={busy} onClick={() => onDelete(m.id)}>
                  Delete
                </button>
              </td>
            </tr>
          ))}
          {lmRows.map((m) => (
            <tr key={`lms-${m.key}`}>
              <td title={m.key}>{m.name}</td>
              <td>{m.sizeGb ? `${m.sizeGb} GB` : "—"}</td>
              <td>In LM Studio</td>
              <td>
                <button type="button" disabled={busy || lmInUse(m.key)} onClick={() => onUse("lmstudio", m.key)}>
                  {lmInUse(m.key) ? "In use" : "Use"}
                </button>
                {m.file && ollama.installed ? (
                  <button type="button" disabled={busy} onClick={() => onAddToOllama(m.file!)}>
                    Add to Ollama
                  </button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {view.downloads
        .filter((d) => !catalogIds.has(d.model))
        .map((d) => (
          <p key={d.model}>
            {d.model}: <ProgressBar p={d} />
          </p>
        ))}
      {view.files.length ? (
        <div className="models-files">
          <h3>Other model files on this PC</h3>
          <ul>
            {view.files.map((g) => (
              <li key={g.path}>
                <span title={g.path}>{g.name}</span> · {g.sizeGb} GB{" "}
                <button type="button" disabled={busy || !ollama.installed} onClick={() => onAddToOllama(g.path)}>
                  Add to Ollama
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <form
        className="models-custom"
        onSubmit={(e) => {
          e.preventDefault();
          if (custom.trim()) onDownload(custom.trim());
        }}
      >
        <label>
          Any other model{" "}
          <input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="qwen3.5:4b or a Hugging Face link like huggingface.co/unsloth/Qwen3.5-4B-GGUF" aria-label="model name or Hugging Face repository" />
        </label>
        <button type="submit" disabled={busy || !custom.trim()}>
          Download and use
        </button>
      </form>
      <p className="small">Your PC has {view.memoryGb} GB of memory. A model runs fastest when it fits in your graphics card.</p>
      {note ? <p className="models-note" role="status">{note}</p> : null}
    </section>
  );
}

export function LlmServersPanelView({
  view,
  busy,
  note,
  check,
  onCheck,
  onSave,
  onUse,
  onRemove,
}: {
  view: LlmServersView;
  busy?: boolean;
  note?: string;
  check?: ServerCheck | null;
  onCheck: (address: string) => void;
  onSave: (input: { kind: ServerKind; name: string; address: string; model: string; addMemberAs?: string }) => void;
  onUse: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  const [kind, setKind] = useState<ServerKind>("kaggle");
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  const [model, setModel] = useState("");
  const [role, setRole] = useState("coder");
  const preset = view.presets.find((p) => p.kind === kind) ?? view.presets[0]!;
  const models = check?.ok ? check.models : [];
  useEffect(() => {
    if (models.length && !models.includes(model)) setModel(models[0]!);
  }, [models, model]);
  return (
    <section className="panel models-settings" aria-label="LLM servers">
      <h2>LLM servers</h2>
      <p className="small">A model you run somewhere else, such as Kaggle&apos;s free GPUs, Colab, RunPod or your own vLLM server.</p>
      <CurrentModel current={view.current} />
      {view.saved.length ? (
        <ul className="models-saved">
          {view.saved.map((s) => {
            const inUse = view.current.provider === "custom" && view.current.baseUrl === s.baseUrl;
            return (
              <li key={s.id}>
                <strong>{s.name}</strong> · {s.model} · <span className="small">{s.baseUrl}</span>{" "}
                <button type="button" disabled={busy || inUse} onClick={() => onUse(s.id)}>
                  {inUse ? "In use" : "Use"}
                </button>
                <button type="button" disabled={busy} onClick={() => onRemove(s.id)}>
                  Remove
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <form
        className="models-server-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!check?.ok) return onCheck(address);
          onSave({ kind, name, address, model, ...(role ? { addMemberAs: role } : {}) });
        }}
      >
        <label>
          Where it runs{" "}
          <select value={kind} onChange={(e) => setKind(e.target.value as ServerKind)} aria-label="where the server runs">
            {view.presets.map((p) => (
              <option key={p.kind} value={p.kind}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <ol className="models-steps">
          {preset.steps.map((s) => (
            <li key={s}>
              <code>{s}</code>
            </li>
          ))}
        </ol>
        <label>
          Server address{" "}
          <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder={preset.example} aria-label="server address" />
        </label>
        <label>
          Name (optional) <input value={name} onChange={(e) => setName(e.target.value)} placeholder={preset.name} aria-label="server name" />
        </label>
        <button type="button" disabled={busy || !address.trim()} onClick={() => onCheck(address)}>
          Test connection
        </button>
        {check ? (
          <p role="status" className="models-check">
            {check.ok ? `Connected to ${check.baseUrl}: ${check.models.length} model(s).` : check.error}
          </p>
        ) : null}
        {models.length ? (
          <>
            <label>
              Model{" "}
              <select value={model} onChange={(e) => setModel(e.target.value)} aria-label="server model">
                {models.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Role{" "}
              <select value={role} onChange={(e) => setRole(e.target.value)} aria-label="role for the server model">
                <option value="">No new member</option>
                <option value="coder">Coder</option>
                <option value="reviewer">Reviewer</option>
                <option value="tester">Tester</option>
                <option value="planner">Planner</option>
              </select>
            </label>
            <button type="submit" disabled={busy}>
              Save and use
            </button>
          </>
        ) : null}
      </form>
      <p className="small">
        If the server has a key (vLLM&apos;s --api-key), put it in the COBBLE_MODEL_API_KEY environment variable and restart Cobble; Cobble never stores keys.{" "}
        {view.keySet ? "COBBLE_MODEL_API_KEY is set." : "COBBLE_MODEL_API_KEY is not set."}
      </p>
      {note ? <p className="models-note" role="status">{note}</p> : null}
    </section>
  );
}

export function ModelsSettings() {
  const api = window.cobble;
  const [local, setLocal] = useState<LocalModelsView | null>(null);
  const [servers, setServers] = useState<LlmServersView | null>(null);
  const [busy, setBusy] = useState(false);
  const [localNote, setLocalNote] = useState("");
  const [serverNote, setServerNote] = useState("");
  const [check, setCheck] = useState<ServerCheck | null>(null);
  const [role, setRole] = useState("coder");
  const [useAfter, setUseAfter] = useState<string[]>([]);
  const load = useCallback(async () => {
    setLocal((await api?.localModels?.().catch(() => null)) ?? null);
    setServers((await api?.llmServers?.().catch(() => null)) ?? null);
  }, [api]);
  useEffect(() => void load(), [load]);
  const downloading = !!local?.downloads.some((d) => d.status === "downloading");
  useEffect(() => {
    if (!downloading && !useAfter.length) return;
    const timer = setInterval(() => void load(), 1_000);
    return () => clearInterval(timer);
  }, [downloading, useAfter.length, load]);
  // A model that was downloaded with "Download and use" is chosen when it finishes.
  useEffect(() => {
    if (!local || !useAfter.length) return;
    for (const model of useAfter) {
      const done = local.ollama.models.some((m) => m.id.toLowerCase() === model.toLowerCase() || m.id.toLowerCase() === `${model}:latest`.toLowerCase());
      const failed = local.downloads.find((d) => d.model === model && d.status !== "downloading" && d.status !== "done");
      if (done || failed) setUseAfter((list) => list.filter((m) => m !== model));
      if (done)
        void api
          ?.useLocalModel?.("ollama", model, role || undefined)
          .then((c) => (setLocalNote(`${c.model} is ready and in use.`), load()))
          .catch((e) => setLocalNote(clean(e)));
      if (failed) setLocalNote(`${model}: ${failed.detail ?? failed.status}`);
    }
  }, [local, useAfter, api, role, load]);
  if (!api?.localModels || !api.llmServers) return null;
  const act = async (fn: () => Promise<unknown> | undefined, setNote: (s: string) => void, ok?: (r: unknown) => string) => {
    setBusy(true);
    setNote("");
    try {
      const r = await fn();
      if (ok) setNote(ok(r));
    } catch (e) {
      setNote(clean(e));
    } finally {
      setBusy(false);
      void load();
    }
  };
  return (
    <>
      {local ? (
        <LocalModelsView
          view={local}
          busy={busy}
          note={localNote}
          role={role}
          onRole={setRole}
          onInstall={() =>
            void act(() => api.installOllama?.(), setLocalNote, (r) => {
              const res = r as { started: boolean; url: string };
              return res.started ? "The Ollama installer opened in its own window. When it finishes, press Start Ollama." : `Download Ollama from ${res.url}, install it, then press Start Ollama.`;
            })
          }
          onStart={() => void act(() => api.startLocalModels?.(), setLocalNote, (r) => ((r as { running: boolean; detail?: string }).running ? "Ollama is running." : (r as { detail?: string }).detail ?? "Ollama did not start."))}
          onDownload={(model) =>
            void act(
              async () => {
                const p = await api.downloadLocalModel?.(model);
                if (p?.status === "failed") throw new Error(p.detail ?? "The download failed.");
                if (p?.status === "done") {
                  await api.useLocalModel?.("ollama", p.model, role || undefined);
                  return `${p.model} is ready and in use.`;
                }
                if (p) setUseAfter((list) => [...new Set([...list, p.model])]);
                return `Downloading ${p?.model ?? model}. It is chosen for the team when it finishes.`;
              },
              setLocalNote,
              (r) => String(r),
            )
          }
          onCancel={(model) => void act(() => api.cancelLocalDownload?.(model), setLocalNote, () => `Stopped downloading ${model}.`)}
          onStartLmStudio={() => void act(() => api.startLmStudio?.(), setLocalNote, (r) => ((r as { running: boolean; detail?: string }).running ? "LM Studio's server is running." : (r as { detail?: string }).detail ?? "LM Studio's server did not start."))}
          onAddToOllama={(file) =>
            void act(
              async () => {
                setLocalNote("Adding the file to Ollama; this can take a minute…");
                const res = await api.addGgufToOllama?.(file);
                if (!res?.ok) throw new Error(res?.detail ?? "Ollama could not add the file.");
                return `Added to Ollama as ${res.name}. Press Use to choose it.`;
              },
              setLocalNote,
              (r) => String(r),
            )
          }
          onUse={(provider, model) => void act(() => api.useLocalModel?.(provider, model, role || undefined), setLocalNote, (r) => `${(r as ModelChoice).model} is now the team's local model.`)}
          onDelete={(model) => {
            if (!window.confirm(`Delete ${model} from this PC? You can download it again later.`)) return;
            void act(() => api.deleteLocalModel?.(model), setLocalNote, () => `Deleted ${model}.`);
          }}
        />
      ) : null}
      {servers ? (
        <LlmServersPanelView
          view={servers}
          busy={busy}
          note={serverNote}
          check={check}
          onCheck={(address) =>
            void act(async () => {
              setCheck(null);
              setCheck((await api.checkLlmServer?.(address)) ?? null);
            }, setServerNote)
          }
          onSave={(input) => void act(() => api.saveLlmServer?.(input), setServerNote, () => `${input.model} on ${input.name || "your server"} is now the team's model.`)}
          onUse={(id) => void act(() => api.useLlmServer?.(id), setServerNote, () => "Server chosen.")}
          onRemove={(id) => void act(() => api.removeLlmServer?.(id), setServerNote, () => "Server removed.")}
        />
      ) : null}
    </>
  );
}
