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
          <button type="button" onClick={dismiss}>
            Done
          </button>
        </div>
      ) : (
        <form onSubmit={submit} aria-busy={busy}>
          <fieldset disabled={busy}>
            <legend>How would you like to begin?</legend>
            <label>
              <input
                type="radio"
                name={`${id}-mode`}
                checked={mode === "new"}
                onChange={() => setMode("new")}
              />{" "}
              Start new
            </label>
            <label>
              <input
                type="radio"
                name={`${id}-mode`}
                checked={mode === "import"}
                onChange={() => setMode("import")}
              />{" "}
              Import
            </label>
            {mode === "import" && (
              <fieldset>
                <legend>Import from</legend>
                <label>
                  <input
                    type="radio"
                    name={`${id}-source`}
                    checked={source === "local"}
                    onChange={() => setSource("local")}
                  />{" "}
                  Local folder
                </label>
                <label>
                  <input
                    type="radio"
                    name={`${id}-source`}
                    checked={source === "github"}
                    onChange={() => setSource("github")}
                  />{" "}
                  GitHub URL
                </label>
              </fieldset>
            )}
            <label htmlFor={`${id}-name`}>Project name</label>
            <input
              id={`${id}-name`}
              required
              value={name}
              onChange={(e) => setName(e.currentTarget.value)}
            />
            {mode === "import" && source === "github" && (
              <>
                <label htmlFor={`${id}-url`}>GitHub repository URL</label>
                <input
                  id={`${id}-url`}
                  type="url"
                  required
                  value={url}
                  onChange={(e) => setUrl(e.currentTarget.value)}
                  placeholder="https://github.com/owner/repository"
                />
              </>
            )}
            <label htmlFor={`${id}-folder`}>
              {mode === "import" && source === "local"
                ? "Existing project folder"
                : "Destination folder"}
            </label>
            <input
              id={`${id}-folder`}
              readOnly
              required
              value={folder}
              aria-describedby={`${id}-folder-help`}
            />
            <button type="button" onClick={pickFolder}>
              Choose folder
            </button>
            <p id={`${id}-folder-help`}>
              {mode === "import" && source === "local"
                ? "Your existing files and Git history stay in place."
                : "Choose an empty folder. Cobble uses this exact folder for the project."}
            </p>
            {mode === "new" && (
              <>
                <label htmlFor={`${id}-description`}>
                  One-line description
                </label>
                <input
                  id={`${id}-description`}
                  required
                  value={description}
                  onChange={(e) => setDescription(e.currentTarget.value)}
                />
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
              </>
            )}
            <p>Dependencies are not installed. No project commands are run.</p>
          </fieldset>
          {error && <p role="alert">{error}</p>}
          {busy && <p role="status">Working... Please wait.</p>}
          <div className="project-setup-actions">
            <button type="button" disabled={busy} onClick={dismiss}>
              Cancel
            </button>
            <button type="submit" disabled={busy}>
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
