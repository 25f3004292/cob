import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { version as appVersion } from "../../package.json";
import type { ExtendedAction as Action, AppState, DesktopApi, Tab, RevertPreview } from "../shared/types";
import { AgentsPage } from "./agents-page";
import { ModelsSettings } from "./models-settings";
import { TeamPanel } from "./team-panel";
import { TeamGuardActivity } from "./plan-guard-activity";
import { RevertDialog } from "./revert-dialog";
import { IconExternal, IconArrowRight, IconActivity, IconAlert, IconClose, IconEmpty, IconSun, IconMoon } from "./icons";
import { Pebble, PebbleMotionSettings } from "./cinematic-pebble";
import { MonitoringStatusPanel } from "./monitoring-status";
import { ProjectSetupFlow } from "./project-setup-flow";
import { AppSidebar } from "./app-sidebar";
import { AutoTabs } from "./components/ui/auto-tabs";
import { SignInPanel } from "./sign-in-panel";
import { NotificationBell } from "./notification-bell";
import { CommandPalette } from "./command-palette";
import { PreviewHeader } from "./preview-pane";
import { OnboardingGuide } from "./onboarding-guide";
import { navTabs, ideConnected, stamp, Status, message, download } from "./app-shared";
import { ProfileForm, WelcomeScreen } from "./profile-form";
import { useScreen, useTheme } from "./app-hooks";
import { Teams } from "./teams-screen";
import { Chat } from "./chat-screen";
import { Companion } from "./companion-screen";
import { FloatingChat } from "./floating-chat";
import { WorkspaceModal } from "./workspace-modal";
import { StandaloneMiniChat } from "./mini-chat";
import "./styles.css";
import "./app-hub.css";
import "./hosting-panel.css";
import "./sign-in-panel.css";
import "./components/ui/ui.css";
declare global {
  interface Window {
    cobble: DesktopApi;
  }
}

function App() {
  const { theme, setTheme, toggleTheme } = useTheme();

  const [state, setState] = useState<AppState | null>(null);
  const [tab, setTab] = useState<Tab>("Agents");
  useScreen(state, tab, setTab);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [autoRecord, setAutoRecord] = useState(false);
  const [revertPreview, setRevertPreview] = useState<RevertPreview | null>(
    null,
  );
  const [teamModal, setTeamModal] = useState<
    "workspace" | "apps" | "create" | "join" | null
  >(null);
  const [floatingChat, setFloatingChat] = useState(false);
  const [floatingChatMinimized, setFloatingChatMinimized] = useState(false);
  const [nativeChatOpen, setNativeChatOpen] = useState(false);

  useEffect(() => {
    const off = window.cobble?.onChatWindowState?.((value) => {
      if (typeof value.visible === "boolean") {
        setNativeChatOpen(value.visible);
      }
    });
    void window.cobble
      ?.chatWindow?.("status")
      .then((val) => setNativeChatOpen(val.visible))
      .catch(() => {});
    return off;
  }, []);

  const openMiniChatWindow = async () => {
    if (window.cobble?.chatWindow) {
      try {
        const res = await window.cobble.chatWindow("show");
        setNativeChatOpen(res.visible);
        setFloatingChat(false);
        return;
      } catch (e) {
        console.error(e);
      }
    }
    setFloatingChat(true);
    setFloatingChatMinimized(false);
  };

  const toggleMiniChatWindow = async () => {
    if (window.cobble?.chatWindow) {
      try {
        const res = await window.cobble.chatWindow("toggle");
        setNativeChatOpen(res.visible);
        setFloatingChat(false);
        return;
      } catch (e) {
        console.error(e);
      }
    }
    setFloatingChat((f) => !f);
  };

  const team = state?.teams.find((t) => t.id === state.activeTeamId);
  const companion =
    new URLSearchParams(location.search).get("view") === "companion";
  const isMiniChat =
    new URLSearchParams(location.search).get("view") === "mini-chat";
  useEffect(() => {
    if (companion || isMiniChat) return;
    return window.cobble?.onTeamAttention?.((event) => {
      setNotice(`Agent Team needs you: ${event.message}`);
    });
  }, [companion, isMiniChat]);
  const [projectSetupOpen, setProjectSetupOpen] = useState(false);
  const [workspaceModalOpen, setWorkspaceModalOpen] = useState(false);
  const [workspaceModalMode, setWorkspaceModalMode] = useState<
    "create" | "join"
  >("create");
  const act = async (action: Action): Promise<boolean> => {
    setError("");
    setBusy(true);
    try {
      setState(await window.cobble.action(action));
      return true;
    } catch (e) {
      setError(message(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (!window.cobble) {
      setError("Open Cobble through the desktop app using npm run dev.");
      return;
    }
    window.cobble
      .state()
      .then((s) => {
        setState(s);
        if (!s.teams.length) setTab("Teams");
      })
      .catch((e) => setError(message(e)));
    const off = window.cobble.onChange(setState);
    const nav = window.cobble.onNavigate((nextTab, voice) => {
      setTab(nextTab);
      setAutoRecord(voice);
    });
    return () => {
      off();
      nav();
    };
  }, []);
  if (!state)
    return <div className="loading">{error || "Opening your workspace…"}</div>;
  if (companion)
    return (
      <Companion
        state={state}
        act={act}
        error={error}
        theme={theme}
        onToggleTheme={toggleTheme}
      />
    );
  if (isMiniChat && state)
    return (
      <StandaloneMiniChat
        key={state.activeTeamId ?? "none"}
        state={state}
        act={act}
        busy={busy}
        onError={setError}
        error={error}
        theme={theme}
      />
    );
  if (!state.profile)
    return <WelcomeScreen state={state} act={act} busy={busy} error={error} />;
  return (
    <div className="app-shell">
      <SignInPanel />
      <NotificationBell />
      <CommandPalette />
      <PreviewHeader />
      {!projectSetupOpen && <OnboardingGuide openProject={() => setProjectSetupOpen(true)} projectCount={state.teams.length} />}
      <AppSidebar
        projects={
          state.projects ??
          state.teams.map((t) => ({
            teamId: t.id,
            name: t.name,
            status: "idle" as const,
          }))
        }
        activeTeamId={state.activeTeamId}
        tab={tab}
        pendingInvites={state.invites.some((i) => i.state === "pending")}
        profile={{
          name: state.profile.name,
          avatar: state.profile.avatar,
          availability: state.profile.availability,
        }}
        theme={theme}
        onToggleTheme={toggleTheme}
        onSelectProject={(id) => {
          void act({ type: "selectTeam", teamId: id });
          setTab("Agents");
          setError("");
        }}
        onNewProject={() => {
          setProjectSetupOpen(true);
        }}
        onDeleteProject={
          team
            ? async () => {
                if (
                  confirm(
                    `Are you sure you want to delete workspace "${team.name}"? This removes its local plan, history, and discussions from this device. If this device hosts the team, connected teammates will disconnect.`,
                  )
                ) {
                  await act({ type: "deleteTeam", teamId: team.id });
                }
              }
            : undefined
        }
        onTab={(item) => {
          setTab(item);
          setError("");
        }}
      />
      <main className={tab === "Chats" ? "main-full-chat" : ""}>
        <header className="topbar">
          <span>{team?.name ?? "No active workspace"}</span>
          <div className="topbar-actions">
            {team && (
              <button
                type="button"
                className="secondary topbar-hosting-btn"
                onClick={() => {
                  setTab("Teams");
                  setTeamModal("workspace");
                }}
              >
                <span>Workspace & Hosting</span>
              </button>
            )}
            <button
              type="button"
              className="theme-toggle-btn"
              onClick={toggleTheme}
              title={
                theme === "dark"
                  ? "Switch to white background (Light mode)"
                  : "Switch to true black background (Dark mode)"
              }
              aria-label="Toggle color theme"
            >
              {theme === "dark" ? <IconSun /> : <IconMoon />}
              <span>{theme === "dark" ? "Light Mode" : "Dark Mode"}</span>
            </button>
            <span className="connection">
              <i
                className={
                  ideConnected(state) ? "status-dot green" : "status-dot"
                }
              />
              {ideConnected(state)
                ? `IDE connected (${state.ide.editor ?? "Editor"})`
                : "IDE not connected"}
            </span>
          </div>
        </header>

        {tab === "Chats" ? (
          <Chat
            key={state.activeTeamId ?? "none"}
            state={state}
            act={act}
            busy={busy}
            onError={setError}
            autoRecord={autoRecord}
            consumed={() => setAutoRecord(false)}
            onOpenFloating={() => void openMiniChatWindow()}
          />
        ) : (
          <div className={tab === "Agents" ? "page page-agents" : "page"}>
            <div className="page-title">
              <div>
                <span className="eyebrow">
                  {
                    {
                      Agents: "MULTI-AGENT WORKSPACE",
                      Home: "PLAN GUARD",
                      Chats: "TEAM COMMUNICATOR",
                      Teams: "COLLECTIVE DIRECTION",
                      Invites: "ACCESS REQUESTS",
                      Profile: "IDENTITY & INTEGRATIONS",
                    }[tab]
                  }
                </span>
                <h1>
                  {
                    {
                      Agents: "Agent Team",
                      Home: "Plan Guard",
                      Chats: "Discussions",
                      Teams: "Workspace & Plan",
                      Invites: "Join Requests",
                      Profile: "Profile & Settings",
                    }[tab]
                  }
                </h1>
                <p>
                  {
                    {
                      Agents:
                        "Give your AI agents a goal. The planner splits the work, the agents build and test it, and Cobble checks it against your plan.",
                      Home: "Checks saved changes and agent work against your plan in real time.",
                      Chats:
                        "Direct and team sync with local offline voice transcription.",
                      Teams:
                        "Your plan, who works on what, and what is finished.",
                      Invites: "Manage team join requests and invitations.",
                      Profile:
                        "Manage local developer identity, speech engine, and agent hooks.",
                    }[tab]
                  }
                </p>
              </div>
              <button
                className="secondary"
                onClick={() => void window.cobble.companion("show")}
              >
                <span>Summon Pebble</span>
                <IconExternal />
              </button>
            </div>
            {error && (
              <div className="error" role="alert">
                <span>{error}</span>
                <button onClick={() => setError("")}>
                  <IconClose />
                </button>
              </div>
            )}
            {notice && (
              <div className="notice" role="status">
                <span>{notice}</span>
                <button onClick={() => setNotice("")}>
                  <IconClose />
                </button>
              </div>
            )}
            <AutoTabs
              key={tab}
              storageKey={tab}
              disabled={tab === "Agents"}
            >
            {tab === "Home" && (
              <>
                <div className="status-grid">
                  <Status
                    label="WORKSPACE"
                    value={
                      ideConnected(state)
                        ? "Connected"
                        : state.ide.state === "lost"
                          ? "Connection lost"
                          : "Not paired"
                    }
                    detail={state.ide.editor ?? "Connect your editor in Teams"}
                  />
                  <Status
                    label="SAVED CHANGES"
                    value={
                      state.paused
                        ? "Paused"
                        : state.watching
                          ? "Watching"
                          : team?.workspace
                            ? "Folder unavailable"
                            : "Waiting for a folder"
                    }
                    detail={
                      ideConnected(state)
                        ? "IDE and folder linked"
                        : team?.workspace
                          ? "Folder watcher only"
                          : "Choose a workspace in Teams"
                    }
                  />
                  <Status
                    label="TEAM SYNC"
                    value={
                      state.network.role === "local"
                        ? "Local only"
                        : state.network.role === "host"
                          ? "Hosting"
                          : "Client"
                    }
                    detail={state.network.state}
                  />
                </div>
                <section className="panel">
                  <div className="section-title">
                    <h2>Recent Activity</h2>
                    <div className="inline">
                      <button
                        className="text-button"
                        disabled={busy || !team?.workspace}
                        onClick={() => void act({ type: "observe" })}
                      >
                        Scan workspace
                      </button>
                      <button
                        className="text-button"
                        onClick={async () => {
                          try {
                            const text = await window.cobble.report();
                            download("cobble-session.md", text);
                          } catch (e) {
                            setError(message(e));
                          }
                        }}
                      >
                        <span>Export summary</span>
                        <IconExternal />
                      </button>
                    </div>
                  </div>
                  {!state.activities.length && !state.teamGuard?.length ? (
                    <div className="empty">
                      <span className="empty-mark">
                        <IconEmpty />
                      </span>
                      <h3>No recent activity</h3>
                      <p>
                        {team
                          ? "Saved file modifications and agent updates will stream here in real time."
                          : "Select or create a workspace to begin tracking."}
                      </p>
                    </div>
                  ) : (
                    <div>
                      {state.activities.map((a) => (
                        <article
                          className={`activity ${a.alert ? "needs-review" : ""}`}
                          key={a.id}
                        >
                          <span className="activity-icon">
                            {a.classification === "extra" ? (
                              <IconAlert />
                            ) : (
                              <IconActivity />
                            )}
                          </span>
                          <div>
                            <h3>
                              {a.authorName} saved {a.paths.length}{" "}
                              {a.paths.length === 1 ? "file" : "files"}
                              <small>{stamp(a.createdAt)}</small>
                            </h3>
                            <p>{a.explanation}</p>
                            {a.agentExplanation && (
                              <p className="small">
                                Change summary: {a.agentExplanation}
                              </p>
                            )}
                            <div className="chips">
                              <span>
                                {a.resolution ??
                                  (a.classification === "extra"
                                    ? "Scope conflict"
                                    : "Recorded quietly")}
                              </span>
                              <span>Plan v{a.planVersion}</span>
                            </div>
                            <details>
                              <summary>View files and plan references</summary>
                              <pre>{a.paths.join("\n")}</pre>
                              {a.planItemIds.map((id) => (
                                <blockquote key={id}>
                                  {team?.items.find((i) => i.id === id)?.text ??
                                    "See the referenced historical plan version."}
                                </blockquote>
                              ))}
                            </details>
                            {a.alert && a.authorId === state.profile?.id && (
                              <div className="inline">
                                <button
                                  disabled={busy}
                                  onClick={() =>
                                    void act({
                                      type: "resolve",
                                      activityId: a.id,
                                      resolution: "kept",
                                    })
                                  }
                                >
                                  Keep this change
                                </button>
                                <button
                                  className="secondary"
                                  onClick={async () => {
                                    try {
                                      setRevertPreview(
                                        await window.cobble.previewRevert(a.id),
                                      );
                                    } catch (error) {
                                      setError(message(error));
                                    }
                                  }}
                                >
                                  Review revert
                                </button>
                                <button
                                  className="text-button"
                                  onClick={() =>
                                    void act({
                                      type: "resolve",
                                      activityId: a.id,
                                      resolution: "dismissed",
                                    })
                                  }
                                >
                                  Dismiss
                                </button>
                              </div>
                            )}
                          </div>
                        </article>
                      ))}
                    </div>
                  )}
                  <TeamGuardActivity entries={state.teamGuard ?? []} />
                </section>
                <div className="bottom-grid">
                  <section className="panel">
                    <span className="eyebrow">OUR DIRECTION</span>
                    <h2>
                      {team
                        ? "One shared plan"
                        : "Every good build starts somewhere."}
                    </h2>
                    <p>
                      {team?.items[0]?.title ??
                        "Add the goals, features, and boundaries your team is building toward."}
                    </p>
                    <button
                      className="text-button"
                      onClick={() => setTab("Teams")}
                    >
                      <span>View core plan</span>
                      <IconArrowRight />
                    </button>
                  </section>
                  <MonitoringStatusPanel
                    coverage={state.coverage}
                    monitoring={state.monitoring}
                    paused={state.paused}
                    onTogglePause={() =>
                      void act({ type: "pause", paused: !state.paused })
                    }
                  />
                </div>
                {/* Collaboration panel moved to Teams */}
              </>
            )}
            {revertPreview && (
              <RevertDialog
                preview={revertPreview}
                close={() => setRevertPreview(null)}
                onError={setError}
              />
            )}
            {tab === "Agents" &&
              (team ? (
                <TeamPanel teamId={team.id} hasWorkspace={!!team.workspace} />
              ) : (
                <section className="panel">
                  <h2>Start with a project</h2>
                  <p>
                    Create a workspace with your plan and project folder. Then
                    assign your agents and tell the team what to build.
                  </p>
                  <button onClick={() => setProjectSetupOpen(true)}>
                    New project
                  </button>
                  <button className="secondary" onClick={() => setTab("Teams")}>
                    Join existing team
                  </button>
                </section>
              ))}
            {tab === "Teams" && (
              <Teams
                state={state}
                act={act}
                busy={busy}
                onError={setError}
                notice={setNotice}
                externalModal={teamModal}
                onClearModal={() => setTeamModal(null)}
                onNewProject={() => setProjectSetupOpen(true)}
              />
            )}
            {tab === "Invites" && (
              <section className="panel">
                <h2>Join requests</h2>
                {state.invites.length ? (
                  state.invites.map((i) => (
                    <div className="request" key={i.id}>
                      <span className="avatar">{i.name[0]}</span>
                      <div>
                        <h3>{i.name}</h3>
                        <small>
                          Device {i.deviceId.slice(0, 8)} · {i.state}
                        </small>
                      </div>
                      {i.state === "pending" && (
                        <div className="inline">
                          <button
                            disabled={busy}
                            onClick={() =>
                              void act({
                                type: "decideJoin",
                                requestId: i.id,
                                accept: true,
                              })
                            }
                          >
                            Accept
                          </button>
                          <button
                            className="secondary"
                            disabled={busy}
                            onClick={() =>
                              void act({
                                type: "decideJoin",
                                requestId: i.id,
                                accept: false,
                              })
                            }
                          >
                            Decline
                          </button>
                        </div>
                      )}
                    </div>
                  ))
                ) : (
                  <div className="empty">
                    <h3>No requests yet.</h3>
                    <p>
                      Host your team and share its connection details to invite
                      people.
                    </p>
                  </div>
                )}
              </section>
            )}
            {tab === "Profile" && (
              <div className="bottom-grid">
                <AgentsPage api={window.cobble} />
                <ModelsSettings />
                <section className="panel">
                  <h2>Your profile</h2>
                  <ProfileForm state={state} act={act} busy={busy} />
                  <p className="small">Device ID · {state.profile.id}</p>
                  <label>
                    Theme appearance
                    <select
                      value={theme}
                      onChange={(e) =>
                        setTheme(e.target.value as "light" | "dark")
                      }
                    >
                      <option value="light">Light Mode (Clean White)</option>
                      <option value="dark">Dark Mode (True Black)</option>
                    </select>
                  </label>
                  <label>
                    Availability
                    <select
                      value={state.profile.availability}
                      onChange={(e) =>
                        void act({
                          type: "availability",
                          value: e.target.value as any,
                        })
                      }
                    >
                      <option value="available">Available</option>
                      <option value="focused">Focused</option>
                      <option value="away">Away</option>
                    </select>
                  </label>
                </section>
                <section className="panel">
                  <span className="eyebrow">COMPANION ART</span>
                  <h2>Ready for its own personality.</h2>
                  <p>
                    The normal, idle, and dragging poses have code hooks. Your
                    artist's assets can be added later without changing the app
                    logic.
                  </p>
                  <p className="small">
                    Idle controls dock to the nearest screen edge after 45
                    seconds. Editor-window anchoring is not enabled yet.
                  </p>
                  <h3>Pebble animation</h3>
                  <PebbleMotionSettings />
                  <h3>Local voice</h3>
                  <p className="small">
                    Cobble includes its own offline voice engine and speech
                    model. Recording starts only when you press the mic, and
                    every transcript is previewed before sending.
                  </p>
                </section>
              </div>
            )}
            </AutoTabs>
            <footer>
              COBBLE <span>Made for the things we build together.</span>
              <span>Local first · v{appVersion}</span>
            </footer>
          </div>
        )}
      </main>

      {projectSetupOpen && (
        <ProjectSetupFlow
          api={window.cobble}
          onState={setState}
          onError={setError}
          onSelected={() => setTab("Agents")}
          onClose={() => setProjectSetupOpen(false)}
        />
      )}

      <WorkspaceModal
        isOpen={workspaceModalOpen}
        onClose={() => setWorkspaceModalOpen(false)}
        state={state}
        act={act}
        onError={setError}
        initialMode={workspaceModalMode}
        onCreated={() => setTab("Teams")}
      />

      {floatingChat && (
        <FloatingChat
          key={state.activeTeamId ?? "none"}
          state={state}
          act={act}
          busy={busy}
          onError={setError}
          minimized={floatingChatMinimized}
          onToggleMinimize={() => setFloatingChatMinimized((m) => !m)}
          onClose={() => setFloatingChat(false)}
          onOpenFullChat={() => {
            setTab("Chats");
            setFloatingChat(false);
          }}
          onPopOut={() => void openMiniChatWindow()}
        />
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
