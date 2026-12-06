import React, { useId, useRef, useState } from "react";
import { ModalShell } from "./modal-shell";
import { redactSecrets } from "../core/team/project-memory";
import "./project-setup-dialog.css";

import type {
  ProjectStarter,
  ProjectSetupInput,
  ProjectSetupResult,
} from "../shared/types";

export function ProjectSetupDialog({
  onClose,
  chooseFolder,
  onSubmit,
}: {
  onClose: () => void;
  chooseFolder: () => Promise<string | null>;
  onSubmit: (input: ProjectSetupInput) => Promise<ProjectSetupResult>;
}) {
  const id = useId();
  const [mode, setMode] = useState<"new" | "import">("new");
  const [source, setSource] = useState<"local" | "github">("local");
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [description, setDescription] = useState("");
  const [starter, setStarter] = useState<ProjectStarter>("empty");
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ProjectSetupResult | null>(null);
  const lock = useRef(false);
  const dismiss = () => {
    if (!lock.current) onClose();
  };
  const fail = (reason: unknown) =>
    setError(
      redactSecrets(
        reason instanceof Error
          ? reason.message
          : typeof reason === "string"
            ? reason
            : "Something went wrong. Check the folder and try again.",
      ),
    );
  async function pickFolder() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const selected = await chooseFolder();
      if (selected) setFolder(selected);
    } catch (reason) {
      fail(reason);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (lock.current || result) return;
    setError("");
    if (
      !name.trim() ||
      !folder.trim() ||
      (mode === "new" && !description.trim())
    ) {
      setError(
        "Enter a project name, choose a folder, and add a description when starting new.",
      );
      return;
    }
    if (mode === "import" && source === "github") {
      try {
        const parsed = new URL(url.trim());
        if (
          parsed.protocol !== "https:" ||
          parsed.hostname !== "github.com" ||
          parsed.port ||
          parsed.username ||
          parsed.password ||
          parsed.search ||
          parsed.hash ||
          !/^\/[^/]+\/[^/]+\/?$/.test(parsed.pathname)
        )
          throw new Error();
      } catch {
        setError(
          "Enter an HTTPS GitHub repository URL, such as https://github.com/owner/repository, without credentials.",
        );
        return;
      }
    }
    const base = { name: name.trim(), folder: folder.trim() };
    const input: ProjectSetupInput =
      mode === "new"
        ? { ...base, kind: "new", description: description.trim(), starter }
        : source === "local"
          ? { ...base, kind: "import-local" }
          : { ...base, kind: "import-github", url: url.trim() };
    lock.current = true;
    setBusy(true);
    try {
      setResult(await onSubmit(input));
    } catch (reason) {
      fail(reason);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <ModalShell
      title={result ? "Project ready" : "Start or import a project"}
      onClose={dismiss}
      className="project-setup-dialog"
    >
      {result ? (
        <div className="project-setup-overview" role="status">
          <h3>{redactSecrets(result.name)}</h3>
          <p>{redactSecrets(result.map.overview)}</p>
          <p>Folder: {redactSecrets(result.workspace)}</p>
          <p>
            Languages:{" "}
            {redactSecrets(result.map.languages.join(", ")) ||
              "None identified"}
          </p>
          <h4>Main folders</h4>
          {result.map.folders.length ? (
            <ul>
              {result.map.folders.map((item, index) => (
                <li key={index}>
                  <code>{redactSecrets(item.path)}</code>:{" "}
                  {redactSecrets(item.description)}
                </li>
              ))}
            </ul>
          ) : (
            <p>No main folders identified.</p>
          )}
          <h4>Entry points</h4>
          {result.map.entryPoints.length ? (
            <ul>
              {result.map.entryPoints.map((entry, index) => (
                <li key={index}>
                  <code>{redactSecrets(entry)}</code>
                </li>
              ))}
            </ul>
          ) : (
            <p>No entry points identified.</p>
          )}
          <h4>Known commands</h4>
          {(["run", "build", "test"] as const).map((kind) => (
            <div key={kind}>
              <strong>
                {kind === "run" ? "Run" : kind === "build" ? "Build" : "Test"}
              </strong>
              {result.map.commands[kind].length ? (
                <ul>
                  {result.map.commands[kind].map((command, index) => (
                    <li key={index}>
                      <code>{redactSecrets(command)}</code>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>No command found.</p>
              )}
            </div>
          ))}
          <p>
            Dependencies have not been installed. Review the project
            instructions before installing or running anything.
          </p>
          <div className="project-setup-actions">
            <button type="button" className="ps-primary" onClick={dismiss}>
              Done
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} aria-busy={busy} className="ps-form">
          <fieldset disabled={busy}>
            <legend className="ps-legend">How would you like to begin?</legend>
            <div className="ps-choice-row">
              <label className={mode === "new" ? "ps-choice is-on" : "ps-choice"}>
                <input
                  type="radio"
                  name={`${id}-mode`}
                  checked={mode === "new"}
                  onChange={() => setMode("new")}
                />
                <span className="ps-choice-title">Start new</span>
                <span className="ps-choice-text">An empty folder, with a starter if you like.</span>
              </label>
              <label className={mode === "import" ? "ps-choice is-on" : "ps-choice"}>
                <input
                  type="radio"
                  name={`${id}-mode`}
                  checked={mode === "import"}
                  onChange={() => setMode("import")}
                />
                <span className="ps-choice-title">Import</span>
                <span className="ps-choice-text">A project you already have, here or on GitHub.</span>
              </label>
            </div>
            {mode === "import" && (
              <fieldset className="ps-segment">
                <legend className="ps-sublegend">Import from</legend>
                <label className={source === "local" ? "ps-seg is-on" : "ps-seg"}>
                  <input
                    type="radio"
                    name={`${id}-source`}
                    checked={source === "local"}
                    onChange={() => setSource("local")}
                  />
                  <span>Local folder</span>
                </label>
                <label className={source === "github" ? "ps-seg is-on" : "ps-seg"}>
                  <input
                    type="radio"
                    name={`${id}-source`}
                    checked={source === "github"}
                    onChange={() => setSource("github")}
                  />
                  <span>GitHub URL</span>
                </label>
              </fieldset>
            )}
            <div className="ps-field">
              <label htmlFor={`${id}-name`}>Project name</label>
              <input
                id={`${id}-name`}
                required
                value={name}
                placeholder="My shop"
                autoFocus
                onChange={(e) => setName(e.currentTarget.value)}
              />
            </div>
            {mode === "import" && source === "github" && (
              <div className="ps-field">
                <label htmlFor={`${id}-url`}>GitHub repository URL</label>
                <input
                  id={`${id}-url`}
                  type="url"
                  required
                  value={url}
                  onChange={(e) => setUrl(e.currentTarget.value)}
                  placeholder="https://github.com/owner/repository"
                />
              </div>
            )}
            <div className="ps-field">
              <label htmlFor={`${id}-folder`}>
                {mode === "import" && source === "local"
                  ? "Existing project folder"
                  : "Destination folder"}
              </label>
              <div className="ps-folder">
                <input
                  id={`${id}-folder`}
                  readOnly
                  required
                  value={folder}
                  placeholder="No folder chosen"
                  aria-describedby={`${id}-folder-help`}
                  onClick={pickFolder}
                />
                <button type="button" className="ps-secondary" onClick={pickFolder}>
                  Choose folder
                </button>
              </div>
              <p id={`${id}-folder-help`} className="ps-hint">
                {mode === "import" && source === "local"
                  ? "Your existing files and Git history stay in place."
                  : "Choose an empty folder. Cobble uses this exact folder for the project."}
              </p>
            </div>
            {mode === "new" && (
              <div className="ps-grid">
                <div className="ps-field">
                  <label htmlFor={`${id}-description`}>
                    One-line description
                  </label>
                  <input
                    id={`${id}-description`}
                    required
                    value={description}
                    placeholder="An online shop for handmade mugs"
                    onChange={(e) => setDescription(e.currentTarget.value)}
                  />
                </div>
                <div className="ps-field">
                  <label htmlFor={`${id}-starter`}>Starter</label>
                  <select
                    id={`${id}-starter`}
                    value={starter}
                    onChange={(e) =>
                      setStarter(e.currentTarget.value as ProjectStarter)
                    }
                  >
                    <option value="empty">Empty</option>
                    <option value="node-typescript">Node + TypeScript</option>
                    <option value="react-vite">React + Vite</option>
                    <option value="python">Python</option>
                  </select>
                </div>
              </div>
            )}
            <p className="ps-note">Dependencies are not installed. No project commands are run.</p>
          </fieldset>
          {error && <p role="alert" className="ps-error">{error}</p>}
          {busy && <p role="status" className="ps-busy">Working... Please wait.</p>}
          <div className="project-setup-actions">
            <button type="button" className="ps-secondary" disabled={busy} onClick={dismiss}>
              Cancel
            </button>
            <button type="submit" className="ps-primary" disabled={busy}>
              {busy
                ? "Working..."
                : mode === "new"
                  ? "Create project"
                  : "Import project"}
            </button>
          </div>
        </form>
      )}
    </ModalShell>
  );
}
