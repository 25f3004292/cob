import { contextBridge, ipcRenderer } from "electron";
import type { DesktopApi, SignInPanelView } from "../shared/types";
const api: DesktopApi = {
  researchPage: (projectId) => ipcRenderer.invoke("cobble:research-page", projectId),
  setResearchFindingPinned: (projectId, findingId, pinned) => ipcRenderer.invoke("cobble:research-finding-pin", projectId, findingId, pinned),
  dismissResearchFinding: (projectId, findingId) => ipcRenderer.invoke("cobble:research-finding-dismiss", projectId, findingId),
  integrationDiagnostics: () =>
    ipcRenderer.invoke("cobble:integration-diagnostics"),
  createBackup: () => ipcRenderer.invoke("cobble:create-backup"),
  exportSettings: () => ipcRenderer.invoke("cobble:export-settings"),
  whatsNew: () => ipcRenderer.invoke("cobble:whats-new"),
  memoryPage: () => ipcRenderer.invoke("cobble:memory-page"),
  startPreview: () => ipcRenderer.invoke("cobble:start-preview"),
  runSettings: () => ipcRenderer.invoke("cobble:run-settings"),
  saveRunSettings: (patch) => ipcRenderer.invoke("cobble:save-run-settings", patch),
  deployTargets: (check) => ipcRenderer.invoke("cobble:deploy-targets", check),
  deploys: () => ipcRenderer.invoke("cobble:deploys"),
  deploy: (target, mode) => ipcRenderer.invoke("cobble:deploy", target, mode),
  rollback: (target) => ipcRenderer.invoke("cobble:rollback", target),
  localModels: () => ipcRenderer.invoke("cobble:local-models"),
  startLocalModels: () => ipcRenderer.invoke("cobble:start-local-models"),
  installOllama: () => ipcRenderer.invoke("cobble:install-ollama"),
  startLmStudio: () => ipcRenderer.invoke("cobble:start-lm-studio"),
  addGgufToOllama: (file) => ipcRenderer.invoke("cobble:add-gguf-to-ollama", file),
  downloadLocalModel: (model) => ipcRenderer.invoke("cobble:download-local-model", model),
  cancelLocalDownload: (model) => ipcRenderer.invoke("cobble:cancel-local-download", model),
  deleteLocalModel: (model) => ipcRenderer.invoke("cobble:delete-local-model", model),
  useLocalModel: (provider, model, addMemberAs) => ipcRenderer.invoke("cobble:use-local-model", provider, model, addMemberAs),
  llmServers: () => ipcRenderer.invoke("cobble:llm-servers"),
  checkLlmServer: (address) => ipcRenderer.invoke("cobble:check-llm-server", address),
  saveLlmServer: (input) => ipcRenderer.invoke("cobble:save-llm-server", input),
  useLlmServer: (id) => ipcRenderer.invoke("cobble:use-llm-server", id),
  removeLlmServer: (id) => ipcRenderer.invoke("cobble:remove-llm-server", id),
  previewStatus: () => ipcRenderer.invoke("cobble:preview-status"),
  savePreviewCommand: (command) => ipcRenderer.invoke("cobble:save-preview-command", command),
  previewPanel: (action) => ipcRenderer.invoke("cobble:preview-panel", action),
  onPreviewPanel: (callback) => {
    const listener = (_: unknown, state: { open: boolean; expanded: boolean; width: number; url?: string }) => callback(state);
    ipcRenderer.on("cobble:preview-panel", listener);
    return () => ipcRenderer.removeListener("cobble:preview-panel", listener);
  },
  runChanges: (runId) => ipcRenderer.invoke("cobble:run-changes", runId),
  heldRuns: () => ipcRenderer.invoke("cobble:held-runs"),
  holdForReview: () => ipcRenderer.invoke("cobble:hold-for-review"),
  setHoldForReview: (on) => ipcRenderer.invoke("cobble:set-hold-for-review", on),
  approveRun: (runId) => ipcRenderer.invoke("cobble:approve-run", runId),
  rejectRun: (runId, note) => ipcRenderer.invoke("cobble:reject-run", runId, note),
  openInEditor: (path, line, column) => ipcRenderer.invoke("cobble:open-in-editor", path, line, column),
  forgetLesson: (id) => ipcRenderer.invoke("cobble:forget-lesson", id),
  addLesson: (text) => ipcRenderer.invoke("cobble:add-lesson", text),
  onboarding: (refresh) => ipcRenderer.invoke("cobble:onboarding", refresh),
  startDemoPlan: () => ipcRenderer.invoke("cobble:start-demo-plan"),
  finishOnboarding: () => ipcRenderer.invoke("cobble:finish-onboarding"),
  stageReports: () => ipcRenderer.invoke("cobble:stage-reports"),
  firstScreen: () => ipcRenderer.invoke("cobble:first-screen"),
  paletteSource: () => ipcRenderer.invoke("cobble:palette-source"),
  projectFileTree: () => ipcRenderer.invoke("cobble:project-file-tree"),
  readProjectFile: (path) => ipcRenderer.invoke("cobble:read-project-file", path),
  findSymbols: (query) => ipcRenderer.invoke("cobble:find-symbols", query),
  openProjectFile: (path) => ipcRenderer.invoke("cobble:open-project-file", path),
  runStage: () => ipcRenderer.invoke("cobble:run-stage"),
  uiState: () => ipcRenderer.invoke("cobble:ui-state"),
  setUiState: (state) => ipcRenderer.invoke("cobble:set-ui-state", state),
  notifications: () => ipcRenderer.invoke("cobble:notifications"),
  markNotificationsRead: (which) => ipcRenderer.invoke("cobble:notifications-read", which),
  onNotifications: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("cobble:notifications", listener);
    return () => ipcRenderer.removeListener("cobble:notifications", listener);
  },
  logs: (filter) => ipcRenderer.invoke("cobble:logs", filter),
  agentHealth: (refresh) => ipcRenderer.invoke("cobble:agent-health", refresh),
  giveRolesTo: (from, to) => ipcRenderer.invoke("cobble:give-roles-to", from, to),
  importSettings: () => ipcRenderer.invoke("cobble:import-settings"),
  restoreBackupCopy: () => ipcRenderer.invoke("cobble:restore-backup-copy"),
  maintenance: (days) => ipcRenderer.invoke("cobble:maintenance", days),
  pruneLocalHistory: (days) =>
    ipcRenderer.invoke("cobble:prune-local-history", days),
  state: () => ipcRenderer.invoke("cobble:state"),
  action: (action) => ipcRenderer.invoke("cobble:action", action),
  setupProject: (input) => ipcRenderer.invoke("cobble:project-setup", input),
  chooseWorkspace: () => ipcRenderer.invoke("cobble:choose"),
  bindWorkspace: () => ipcRenderer.invoke("cobble:bind"),
  pairing: () => ipcRenderer.invoke("cobble:pairing"),
  report: () => ipcRenderer.invoke("cobble:report"),
  searchPlan: (query) => ipcRenderer.invoke("cobble:search-plan", query),
  artwork: () => ipcRenderer.invoke("cobble:artwork"),
  copyPairing: () => ipcRenderer.invoke("cobble:copy-pairing"),
  detectIdes: () => ipcRenderer.invoke("cobble:detect-ides"),
  connectIde: (id) => ipcRenderer.invoke("cobble:connect-ide", id),
  installAgent: (agent, remove) =>
    ipcRenderer.invoke("cobble:install-agent", agent, remove),
  previewRevert: (id) => ipcRenderer.invoke("cobble:preview-revert", id),
  applyRevert: (id, token) =>
    ipcRenderer.invoke("cobble:apply-revert", id, token),
  integrateMain: (id) => ipcRenderer.invoke("cobble:integrate-main", id),
  setTeamMaxCost: (runId, usd) =>
    ipcRenderer.invoke("cobble:team-set-max-cost", runId, usd),
  teamUsageLimits: () => ipcRenderer.invoke("cobble:team-usage-limits"),
  teamBuildPlan: () => ipcRenderer.invoke("cobble:team-build-plan"),
  setTeamUsageStopAt: (percent) =>
    ipcRenderer.invoke("cobble:team-usage-stop-at", percent),
  setAgentUsageBudget: (agent, cfg) =>
    ipcRenderer.invoke("cobble:agent-usage-budget", agent, cfg),
  teamMembers: () => ipcRenderer.invoke("cobble:team-members"),
  addTeamMember: (input) => ipcRenderer.invoke("cobble:team-member-add", input),
  updateTeamMember: (name, patch) =>
    ipcRenderer.invoke("cobble:team-member-update", name, patch),
  removeTeamMember: (name) =>
    ipcRenderer.invoke("cobble:team-member-remove", name),
  teamRoles: () => ipcRenderer.invoke("cobble:team-roles"),
  setTeamRole: (role, agent) =>
    ipcRenderer.invoke("cobble:team-set-role", role, agent),
  customAgents: () => ipcRenderer.invoke("cobble:custom-agents"),
  saveCustomAgents: (agents) => ipcRenderer.invoke("cobble:save-custom-agents", agents),
  testCustomAgent: (name) => ipcRenderer.invoke("cobble:test-custom-agent", name),
  detectTeamAgents: () => ipcRenderer.invoke("cobble:team-detect-agents"),
  testTeamAgent: (agent) => ipcRenderer.invoke("cobble:team-test-agent", agent),
  startTeamRun: (goal, budget, policy, options) =>
    ipcRenderer.invoke("cobble:team-start-run", goal, budget, policy, options),
  planRoadmap: (options) =>
    ipcRenderer.invoke("cobble:team-plan-roadmap", options),
  addRoadmap: (options) =>
    ipcRenderer.invoke("cobble:team-add-roadmap", options),
  startAutopilot: (options) =>
    ipcRenderer.invoke("cobble:team-start-autopilot", options),
  stopAutopilot: () => ipcRenderer.invoke("cobble:team-stop-autopilot"),
  teamDaemonStatus: () => ipcRenderer.invoke("cobble:team-daemon-status"),
  autopilotStatus: () => ipcRenderer.invoke("cobble:team-autopilot-status"),
  teamRuns: () => ipcRenderer.invoke("cobble:team-runs"),
  teamRun: (runId) => ipcRenderer.invoke("cobble:team-run", runId),
  teamControlConfirm: (messageId, yes) =>
    ipcRenderer.invoke("cobble:team-control-confirm", messageId, yes),
  teamProposalAdd: (messageId) =>
    ipcRenderer.invoke("cobble:team-proposal-add", messageId),
  teamProposalStartItem: (messageId, item) =>
    ipcRenderer.invoke("cobble:team-proposal-start-item", messageId, item),
  teamAppHub: () => ipcRenderer.invoke("cobble:team-app-hub"),
  teamAppHubAction: (action, answer) =>
    ipcRenderer.invoke("cobble:team-app-hub-action", action, answer),
  teamProjectChat: () => ipcRenderer.invoke("cobble:team-project-chat"),
  startTeamProposal: (messageId, goal, budget, policy, options) =>
    ipcRenderer.invoke(
      "cobble:team-proposal-start",
      messageId,
      goal,
      budget,
      policy,
      options,
    ),
  teamGit: (teamId) => ipcRenderer.invoke("cobble:team-git", teamId),
  teamPullRequests: (teamId) => ipcRenderer.invoke("cobble:team-pull-requests", teamId),
  teamFixCi: (teamId, number) => ipcRenderer.invoke("cobble:team-fix-ci", teamId, number),
  teamFixReviewComments: (teamId, number) => ipcRenderer.invoke("cobble:team-fix-review-comments", teamId, number),
  teamOpenPullRequest: (teamId, input) => ipcRenderer.invoke("cobble:team-open-pull-request", teamId, input),
  teamChat: (runId) => ipcRenderer.invoke("cobble:team-chat", runId),
  agentRoom: () => ipcRenderer.invoke("cobble:agent-room"),
  setLentAgents: (agents) =>
    ipcRenderer.invoke("cobble:agent-room-lend", agents),
  setTeammateRole: (role, memberId, agent) =>
    ipcRenderer.invoke(
      "cobble:agent-room-teammate-role",
      role,
      memberId,
      agent,
    ),
  agentRoomChat: (runId) => ipcRenderer.invoke("cobble:agent-room-chat", runId),
  sayInAgentRoom: (runId, message) =>
    ipcRenderer.invoke("cobble:agent-room-say", runId, message),
  teamAddManualData: (input) => ipcRenderer.invoke("cobble:team:add-manual-data", input),
  sendTeamChat: (runId, message) =>
    ipcRenderer.invoke("cobble:team-chat-send", runId, message),
  teamCommand: (runId, command, taskId, note, answers) =>
    ipcRenderer.invoke(
      "cobble:team-command",
      runId,
      command,
      taskId,
      note,
      answers,
    ),
  teamBackupAgents: () => ipcRenderer.invoke("cobble:team-backup-agents"),
  setTeamBackupAgent: (role, agent) =>
    ipcRenderer.invoke("cobble:team-set-backup-agent", role, agent),
  teamFullAccess: () => ipcRenderer.invoke("cobble:team-full-access"),
  setTeamFullAccess: (roles) =>
    ipcRenderer.invoke("cobble:team-set-full-access", roles),
  teamUserDecisions: () => ipcRenderer.invoke("cobble:team-user-decisions"),
  teamSessionBrief: () => ipcRenderer.invoke("cobble:team-session-brief"),
  saveTeamSessionBrief: (input) =>
    ipcRenderer.invoke("cobble:save-team-session-brief", input),
  skipTeamSessionBrief: () =>
    ipcRenderer.invoke("cobble:skip-team-session-brief"),
  clearTeamSessionBrief: () =>
    ipcRenderer.invoke("cobble:clear-team-session-brief"),
  sessionBriefDefaults: () =>
    ipcRenderer.invoke("cobble:team-session-brief-defaults"),
  forgetTeamUserDecisions: () =>
    ipcRenderer.invoke("cobble:team-forget-user-decisions"),
  openTeamTerminal: (runId, taskId) =>
    ipcRenderer.invoke("cobble:team-open-terminal", runId, taskId),
  phoneNotify: () => ipcRenderer.invoke("cobble:team-phone-notify"),
  teamKeepBuilding: () => ipcRenderer.invoke("cobble:team-keep-building"),
  teamAppUpdate: () => ipcRenderer.invoke("cobble:team-app-update"),
  teamRequests: () => ipcRenderer.invoke("cobble:team-requests"),
  restartApp: () => ipcRenderer.invoke("cobble:restart-app"),
  setTeamKeepBuilding: (on) => ipcRenderer.invoke("cobble:team-set-keep-building", on),
  setPhoneNotify: (patch) =>
    ipcRenderer.invoke("cobble:team-set-phone-notify", patch),
  testPhoneNotify: () => ipcRenderer.invoke("cobble:team-test-phone-notify"),
  signInStart: (agent) => ipcRenderer.invoke("cobble:sign-in-start", agent),
  signInPanel: (action) => ipcRenderer.invoke("cobble:sign-in-panel", action),
  onSignInPanel: (callback) => {
    const listener = (_: unknown, state: SignInPanelView) => callback(state);
    ipcRenderer.on("cobble:sign-in-panel", listener);
    return () => ipcRenderer.removeListener("cobble:sign-in-panel", listener);
  },
  onTeam: (callback) => {
    const listener = (_: unknown, runId: string | null) => callback(runId);
    ipcRenderer.on("cobble:team", listener);
    return () => ipcRenderer.removeListener("cobble:team", listener);
  },
  onTeamPartial: (callback) => {
    const listener = (_: unknown, event: { teamId: string; text: string }) =>
      callback(event);
    ipcRenderer.on("cobble:team-partial", listener);
    return () => ipcRenderer.removeListener("cobble:team-partial", listener);
  },
  onTeamAttention: (callback) => {
    const listener = (_: unknown, event: any) => callback(event);
    ipcRenderer.on("cobble:team-attention", listener);
    return () => ipcRenderer.removeListener("cobble:team-attention", listener);
  },
  transcribe: (audio) => ipcRenderer.invoke("cobble:transcribe", audio),
  open: (tab, voice) => ipcRenderer.invoke("cobble:open", tab, voice),
  companion: (command, point) =>
    ipcRenderer.invoke("cobble:companion", command, point),
  chatWindow: (command) => ipcRenderer.invoke("cobble:chat-window", command),
  onChatWindowState: (callback) => {
    const listener = (
      _: unknown,
      state: { visible?: boolean; minimized: boolean },
    ) => callback(state);
    ipcRenderer.on("cobble:chat-window-state", listener);
    return () =>
      ipcRenderer.removeListener("cobble:chat-window-state", listener);
  },
  onChange: (callback) => {
    const listener = (_: unknown, state: any) => callback(state);
    ipcRenderer.on("cobble:changed", listener);
    return () => ipcRenderer.removeListener("cobble:changed", listener);
  },
  onCompanion: (callback) => {
    const listener = (_: unknown, mode: any) => callback(mode);
    ipcRenderer.on("cobble:pose", listener);
    return () => ipcRenderer.removeListener("cobble:pose", listener);
  },
  onNavigate: (callback) => {
    const listener = (_: unknown, tab: any, voice: boolean) =>
      callback(tab, voice);
    ipcRenderer.on("cobble:navigate", listener);
    return () => ipcRenderer.removeListener("cobble:navigate", listener);
  },
};
contextBridge.exposeInMainWorld("cobble", api);
