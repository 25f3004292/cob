import { useEffect, useState } from "react";
import type { ExtendedAction as Action, AppState } from "../shared/types";
import { CollaborationPanel, WorkAreas, AgentConnections } from "./collaboration-panel";
import { IconPlus, IconTrash } from "./icons";
import { HostingPanel } from "./hosting-panel";
import { ModalShell } from "./modal-shell";
import { BuildPlanPanel } from "./build-plan-panel";
import { ResearchPanel, ResearchPlanNavigation } from "./research-panel";
import { PlanSummary, message } from "./app-shared";
import { IdeConnections } from "./ide-connections";

export function Teams({
  state,
  act,
  busy,
  onError,
  notice,
  externalModal,
  onClearModal,
  onNewProject,
}: {
  state: AppState;
  act: (a: Action) => Promise<boolean>;
  busy: boolean;
  onError: (s: string) => void;
  notice: (s: string) => void;
  externalModal?: "workspace" | "apps" | "create" | "join" | null;
  onClearModal?: () => void;
  onNewProject: () => void;
}) {
  const team = state.teams.find((t) => t.id === state.activeTeamId);
  const [localModal, setLocalModal] = useState<
    "workspace" | "apps" | "create" | "join" | null
  >(null);
  const modal = externalModal ?? localModal;
  const setModal = (m: "workspace" | "apps" | "create" | "join" | null) => {
    setLocalModal(m);
    if (m === null && onClearModal) onClearModal();
  };

  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [join, setJoin] = useState(false);
  const [edit, setEdit] = useState(false);
  const [editPlan, setEditPlan] = useState("");
  const [selectedPlanItemId, setSelectedPlanItemId] = useState<string>();
  const [pair, setPair] = useState("");
  const [hostMode, setHostMode] = useState<"direct" | "internet" | "lan">(
    "direct",
  );
  const [publicAddress, setPublicAddress] = useState("");
  const [relayUrl, setRelayUrl] = useState(state.network.relayUrl ?? "");

  useEffect(() => {
    setEdit(false);
    setPair("");
    setSelectedPlanItemId(undefined);
  }, [team?.id]);

  useEffect(() => {
    setEdit(false);
  }, [team?.version]);

  return (
    <>
      {!team && (
        <>
          <div className="inline section-actions">
            <button
              onClick={() => {
                onNewProject();
                setJoin(false);
              }}
            >
              <IconPlus />
              <span>New project</span>
            </button>
            <button
              className="secondary"
              onClick={() => {
                setJoin(true);
              }}
            >
              Join existing team
            </button>
          </div>
          <IdeConnections state={state} notice={notice} />
          {join && (
            <section className="panel">
              <h2>Join an existing team</h2>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  await act({ type: "join", address, code });
                }}
              >
                <label>
                  Internet invitation or LAN address
                  <input
                    required
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    placeholder="https://192.168.x.x:port/#fingerprint"
                  />
                </label>
                <label>
                  Join code
                  <input
                    required
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    placeholder="CB-…"
                  />
                </label>
                <button disabled={busy}>Request to join</button>
              </form>
              <p className="small">{state.network.state}</p>
            </section>
          )}
        </>
      )}

      {team && (
        <>
          {modal === "workspace" && (
            <ModalShell
              title="Workspace & Hosting"
              onClose={() => setModal(null)}
            >
              <section className="panel">
                <div className="section-title">
                  <div>
                    <span className="eyebrow">CURRENT TEAM</span>
                    <h2>{team.name}</h2>
                  </div>
                  <span className="tag">{state.members.length} / 8 people</span>
                </div>
                <div className="members">
                  {state.members.map((m) => (
                    <div key={m.id}>
                      <span className="avatar">{m.name[0]}</span>
                      <span>
                        {m.name}
                        <small>
                          {m.role} · {m.availability}
                        </small>
                      </span>
                    </div>
                  ))}
                </div>
                <hr />
                <label>
                  Watched workspace
                  <div className="inline">
                    <input
                      value={team.workspace}
                      readOnly
                      placeholder="Choose your local project folder"
                    />
                    <button
                      className="secondary"
                      onClick={() =>
                        void window.cobble
                          .bindWorkspace()
                          .catch((e) => onError(message(e)))
                      }
                    >
                      Choose folder
                    </button>
                  </div>
                </label>
                <details>
                  <summary>Connection diagnostics</summary>
                  <button
                    className="text-button"
                    onClick={async () => {
                      try {
                        setPair(JSON.stringify(await window.cobble.pairing()));
                      } catch (error) {
                        onError(message(error));
                      }
                    }}
                  >
                    Show manual pairing details
                  </button>
                </details>
                {pair && (
                  <div className="pairing">
                    <p>
                      In the Cobble Workspace extension, run{" "}
                      <strong>Cobble: Pair Workspace</strong> and paste these
                      details. This secret is for this device only.
                    </p>
                    <textarea readOnly value={pair} rows={3} />
                    <button
                      className="secondary"
                      onClick={() =>
                        void window.cobble
                          .copyPairing()
                          .then(() => notice("Pairing details copied."))
                          .catch((error) => onError(message(error)))
                      }
                    >
                      Copy pairing details
                    </button>
                  </div>
                )}
                <hr />
                <div className="danger-zone">
                  <span className="eyebrow" style={{ color: "#ef4444" }}>
                    DANGER ZONE
                  </span>
                  <p className="small muted">
                    Deleting this workspace removes its discussions, plan, and
                    local records from this device.
                  </p>
                  <button
                    type="button"
                    className="danger-btn"
                    onClick={async () => {
                      if (
                        confirm(
                          `Permanently delete workspace "${team.name}" from this device? Hosting on this device will stop.`,
                        )
                      ) {
                        setModal(null);
                        await act({ type: "deleteTeam", teamId: team.id });
                      }
                    }}
                  >
                    <IconTrash />
                    <span>Delete Workspace</span>
                  </button>
                </div>
                {team.ownerId === state.profile?.id && (
                  <div className="hosting">
                    <label>
                      Connect your team
                      <select
                        value={hostMode}
                        onChange={(e) =>
                          setHostMode(
                            e.target.value as "direct" | "internet" | "lan",
                          )
                        }
                      >
                        <option value="direct">
                          Internet · reachable teammate laptop
                        </option>
                        <option value="internet">
                          Internet · teammate-hosted relay
                        </option>
                        <option value="lan">Local network · same LAN</option>
                      </select>
                    </label>
                    {hostMode === "direct" && (
                      <>
                        <label>
                          Reachable address of this laptop
                          <input
                            type="url"
                            value={publicAddress}
                            onChange={(e) => setPublicAddress(e.target.value)}
                            placeholder="https://your-reachable-address:port"
                          />
                        </label>
                        <p className="small muted">
                          Enter an address and port teammates can reach. Cobble
                          cannot bypass a blocked router or ISP and will not use
                          an external fallback. A local/private address alone
                          does not establish cross-city connectivity.
                        </p>
                      </>
                    )}
                    {hostMode === "internet" && (
                      <>
                        <label>
                          Team relay URL
                          <input
                            type="url"
                            value={relayUrl}
                            onChange={(e) => setRelayUrl(e.target.value)}
                            placeholder="HTTPS relay address from a teammate"
                          />
                        </label>
                        <p className="small muted">
                          No public relay is configured by default. A teammate
                          must run a reachable Cobble relay. Teammates need only
                          Cobble; keep this host app open while collaborating.
                        </p>
                      </>
                    )}
                    <button
                      disabled={
                        busy ||
                        state.hosting.fenced ||
                        state.network.role === "client" ||
                        (hostMode === "internet" && !relayUrl.trim()) ||
                        (hostMode === "direct" && !publicAddress.trim())
                      }
                      onClick={() =>
                        void act({
                          type: "host",
                          ...(hostMode === "internet"
                            ? { relayUrl: relayUrl.trim() }
                            : {}),
                          ...(hostMode === "direct"
                            ? { publicAddress: publicAddress.trim() }
                            : {}),
                        })
                      }
                    >
                      {hostMode !== "lan" ? "Host online" : "Host on LAN"}
                    </button>
                    {state.network.role !== "local" && (
                      <>
                        <label>
                          Share this address
                          <textarea
                            readOnly
                            rows={2}
                            value={state.network.address}
                          />
                        </label>
                        <label>
                          Join code
                          <input readOnly value={team.code} />
                        </label>
                        <small>
                          {state.network.transport === "internet"
                            ? "Share the complete invitation and join code. This teammate host and any teammate relay must stay online."
                            : "Members need a reachable LAN route to this device."}
                        </small>
                      </>
                    )}
                  </div>
                )}
              </section>{" "}
              <HostingPanel key={team.id} state={state} act={act} busy={busy} />
            </ModalShell>
          )}
          {edit && (
            <ModalShell
              title="Edit plan"
              className="workspace-connection-modal plan-edit-modal"
              onClose={() => setEdit(false)}
            >
              <form
                className="plan-edit-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const saved = await act({
                    type: "updatePlan",
                    teamId: team.id,
                    expectedVersion: team.version,
                    plan: editPlan,
                  });
                  if (saved) setEdit(false);
                }}
              >
                <textarea
                  aria-label="Plan text"
                  rows={18}
                  required
                  value={editPlan}
                  onChange={(e) => setEditPlan(e.target.value)}
                />
                <div className="plan-edit-actions">
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => setEdit(false)}
                  >
                    Cancel
                  </button>
                  <button disabled={busy}>Save new version</button>
                </div>
              </form>
            </ModalShell>
          )}
          <div className="plan-meta-row plan-meta-outside">
            <span className="plan-meta-item">
              <strong>Project folder:</strong>{" "}
              {team.workspace ? team.workspace.split(/[/\\]/).pop() : "None"}
            </span>
            <span className="plan-meta-item">
              <strong>Team:</strong> {state.members.length} / 8 members
            </span>
          </div>
          <section className="panel plan-hero-card">
            <div className="plan-toolbar">
              <div className="plan-toolbar-left">
                <span className="eyebrow">
                  VERSION {team.version} · ACTIVE DIRECTION
                </span>
                <h2>The core plan</h2>
                <a href="#project-research">Research</a>
              </div>
              <div className="plan-toolbar-actions">
                {team.ownerId === state.profile?.id && (
                  <button
                    className="secondary"
                    onClick={() => {
                      setEditPlan(team.plan);
                      setEdit(true);
                    }}
                  >
                    Edit plan
                  </button>
                )}
              </div>
            </div>
            <PlanSummary items={team.items} />
            <details>
              <summary>Original plan text · preserved exactly</summary>
              <pre className="source-plan">{team.plan}</pre>
            </details>
          </section>
          {window.cobble?.teamBuildPlan && (
            <BuildPlanPanel
              key={team.id}
              selectedPlanItemId={selectedPlanItemId}
              load={window.cobble.teamBuildPlan}
              subscribe={window.cobble.onChange}
            />
          )}
          <ResearchPlanNavigation.Provider value={setSelectedPlanItemId}>
            <ResearchPanel key={team.id} projectId={team.id} />
          </ResearchPlanNavigation.Provider>
          <WorkAreas state={state} act={act} />
          <CollaborationPanel state={state} act={act} onError={onError} />
          <AgentConnections state={state} onError={onError} notice={notice} />
        </>
      )}
    </>
  );
}
