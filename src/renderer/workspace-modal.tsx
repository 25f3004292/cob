import React, { useEffect, useState } from "react";
import type { ExtendedAction as Action, AppState } from "../shared/types";
import { IconExternal, IconArrowRight, IconPlus } from "./icons";
import { ModalShell } from "./modal-shell";
import { message } from "./app-shared";

export function WorkspaceModal({
  isOpen,
  onClose,
  state,
  act,
  onError,
  initialMode = "create",
  onCreated,
}: {
  isOpen: boolean;
  onClose: () => void;
  state: AppState;
  act: (a: Action) => Promise<boolean>;
  onError: (s: string) => void;
  initialMode?: "create" | "join";
  onCreated?: () => void;
}) {
  const [mode, setMode] = useState<"create" | "join">(initialMode);
  const [name, setName] = useState("");
  const [plan, setPlan] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setMode(initialMode);
    }
  }, [isOpen, initialMode]);

  if (!isOpen) return null;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !name.trim() || !plan.trim()) return;
    setBusy(true);
    try {
      const ok = await act({ type: "createTeam", name, plan, workspace });
      if (ok) {
        setName("");
        setPlan("");
        setWorkspace("");
        onClose();
        if (onCreated) onCreated();
      }
    } catch (err) {
      onError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !address.trim() || !code.trim()) return;
    setBusy(true);
    try {
      const ok = await act({ type: "join", address, code });
      if (ok) {
        setAddress("");
        setCode("");
        onClose();
        if (onCreated) onCreated();
      }
    } catch (err) {
      onError(message(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      title="Create or Join Workspace"
      onClose={onClose}
      className="workspace-setup-modal"
    >
      <div className="modal-tabs">
        <button
          type="button"
          className={mode === "create" ? "modal-tab active" : "modal-tab"}
          onClick={() => setMode("create")}
        >
          <IconPlus />
          <span>Create New Workspace</span>
        </button>
        <button
          type="button"
          className={mode === "join" ? "modal-tab active" : "modal-tab"}
          onClick={() => setMode("join")}
        >
          <IconExternal />
          <span>Join Existing Team</span>
        </button>
      </div>

      {mode === "create" ? (
        <form onSubmit={handleCreate} className="modal-form">
          <label>
            Team or workspace name
            <input
              required
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Core Engine"
              autoFocus
            />
          </label>
          <label>
            Starting plan <span className="muted">required</span>
            <textarea
              required
              rows={6}
              maxLength={100000}
              value={plan}
              onChange={(e) => setPlan(e.target.value)}
              placeholder={
                "What are we building?\nWhich features do we need?\nWhat should stay out of scope?\n\nFor an explicit folder boundary: Do not modify `legacy/`"
              }
            />
          </label>
          <label>
            Project folder
            <div className="inline folder-picker-row">
              <input
                readOnly
                value={workspace}
                placeholder="Choose the project folder"
              />
              <button
                type="button"
                className="secondary"
                onClick={async () => {
                  try {
                    setWorkspace((await window.cobble.chooseWorkspace()) ?? "");
                  } catch (e) {
                    onError(message(e));
                  }
                }}
              >
                Choose folder…
              </button>
            </div>
            <span className="small muted">
              Select the folder containing your code repository.
            </span>
          </label>
          <div className="modal-actions">
            <button type="button" className="secondary" onClick={onClose}>
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy || !name.trim() || !plan.trim()}
            >
              <span>Create Workspace</span>
              <IconArrowRight />
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={handleJoin} className="modal-form">
          <label>
            Internet invitation or LAN address
            <input
              required
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="https://192.168.x.x:port/#fingerprint or relay URL"
              autoFocus
            />
          </label>
          <label>
            Join code
            <input
              required
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="e.g. CB-94F02A"
            />
          </label>
          <div className="modal-actions">
            <button type="button" className="secondary" onClick={onClose}>
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy || !address.trim() || !code.trim()}
            >
              <span>Request to Join</span>
              <IconArrowRight />
            </button>
          </div>
        </form>
      )}
    </ModalShell>
  );
}
