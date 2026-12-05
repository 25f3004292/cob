/**
 * CobbleService methods: agents. Attached to CobbleService's
 * prototype in service.ts, so callers use them as before.
 */
import { rescueDecision, UNUSABLE_FOR_MS, type RunRescue } from "./team/agent-availability";
import { agentHealth, HEALTH_AGENTS, type AgentHealthRow, type HealthAgent } from "./agent-health";
import { startSignIn, SIGN_IN_AGENTS, type SignInAgent } from "./sign-in";
import { CustomAgentsAdapter, loadCustomAgents, saveCustomAgentsFile, type CustomAgentConfig } from "./team/custom-agents";
import { CHAT_ROLES, type ChatRole, type RoleAgent } from "./team/control-commands";
import { activeWork, areaOf, type WorkArea, type WorkItem } from "./team/work-map";
import type { RoomWork } from "./team/room";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { openBacklogItems } from "./team/autopilot";
import { type AgentLimitConfig } from "./team/usage-limits";
import type { UsageLimitsView } from "../shared/usage-view";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fingerprint } from "./plan";
import { Autopilot } from "./team/autopilot";
import { type PhoneNotifyView } from "./team/notify";
import { type AgentAdapter } from "./team/adapters";
import { type TeammateAssignment } from "./team/teammates";
import { LENDABLE_AGENTS, TEAMMATE_ROLES, type RoomResult } from "./team/room";
import { FREE_PROVIDER_IDS, FREE_PROVIDERS, normalizeModelConfig, type ModelWorkerConfig } from "./team/api-agent";
import { type TeamMember, type TeamMemberInput, TEAM_AGENTS, TEAM_ROLES, type AgentDetection, type TeamAgentId, type TeamChatMessage, type TeamRole } from "./team/types";
import { tmpdir } from "node:os";
import type { Team } from "../shared/types";
import { CobbleService, AGENT_NAMES } from "./service";
import type { RoomRoster } from "./team/room";
import type { RoomRun } from "./team/room";
import type { FreeProviderId } from "./team/api-agent";

export interface AgentsMethods {
  waitRoomResult(this: CobbleService, teamId: string, requestId: string, signal: AbortSignal): Promise<RoomResult>;
  /** Agents this member lets teammates' planners use (per team, opt-in). */
  lentAgents(this: CobbleService, teamId?: string | undefined): TeamAgentId[];
  setLentAgents(this: CobbleService, agents: unknown): { shared: boolean; roster: never[]; runs: never[]; lends: never[]; teammateRoles: {}; me?: undefined; } | { shared: boolean; roster: RoomRoster[]; runs: RoomRun[]; me: string | undefined; lends: TeamAgentId[]; teammateRoles: Partial<Record<TeamRole, TeammateAssignment>>; };
  /** Worker roles that run on a teammate's lent agent, per team. */
  teammateRoles(this: CobbleService, teamId?: string | undefined): Partial<Record<TeamRole, TeammateAssignment>>;
  /** Assigns a worker role to a teammate's lent agent (null clears it). */
  setTeammateRole(this: CobbleService, role: string, memberId: string | null, agent?: string): Partial<Record<TeamRole, TeammateAssignment>>;
  shareRoom(this: CobbleService, teamId: string, task: () => Promise<unknown>): void;
  /**
   * An agent really reached its usage limit and no backup can take over: ask
   * in Your chat whether another available agent takes its roles.
   */
  askAboutLimit(this: CobbleService, teamId: string, agent: TeamAgentId, resetsAt?: string): void;
  /** This run's active tasks for the team's work map. */
  runWork(this: CobbleService, runId: string): RoomWork[];
  shareRun(this: CobbleService, runId: string): Promise<void>;
  /**
   * Pebble's work map: active tasks in your runs and, in a shared team, in
   * every teammate's runs (from the team room).
   */
  teamWorkItems(this: CobbleService, teamId?: string): WorkItem[];
  /** Shares this member's agents and roles with the team (shared teams only). */
  shareRoster(this: CobbleService, detections: AgentDetection[]): void;
  /** The shared agent room of the active team. */
  agentRoom(this: CobbleService): { shared: boolean; roster: never[]; runs: never[]; lends: never[]; teammateRoles: {}; me?: undefined; } | { shared: boolean; roster: RoomRoster[]; runs: RoomRun[]; me: string | undefined; lends: TeamAgentId[]; teammateRoles: Partial<Record<TeamRole, TeammateAssignment>>; };
  agentRoomChat(this: CobbleService, runId: string): TeamChatMessage[];
  /** Writes into a teammate's run; their planner reads it as a suggestion. */
  sayInAgentRoom(this: CobbleService, runId: string, text: string): Promise<{ shared: boolean; roster: never[]; runs: never[]; lends: never[]; teammateRoles: {}; me?: undefined; } | { shared: boolean; roster: RoomRoster[]; runs: RoomRun[]; me: string | undefined; lends: TeamAgentId[]; teammateRoles: Partial<Record<TeamRole, TeammateAssignment>>; }>;
  /** Signed out, or set aside because its account cannot do the work. */
  agentAway(this: CobbleService, agent: TeamAgentId, now?: number): boolean;
  /** Sets an agent aside for a while; its roles move to an agent that can work. */
  setAgentAside(this: CobbleService, agent: TeamAgentId, reason: string, now?: number): void;
  /**
   * Starts an agent's own sign-in and returns the exact link it printed; the
   * desktop app opens it in a side window ("sign-in" event). Once the agent
   * reports it is signed in, its roles come back and the waiting work
   * carries on by itself.
   */
  signInAgent(this: CobbleService, agent: string, teamId?: string): Promise<{ agent: SignInAgent; url: string }>;
  cancelSignIn(this: CobbleService, agent: string): void;
  refreshSignIns(this: CobbleService, now?: number): Promise<void>;
  /**
   * Work never stays stuck on a broken try: a task that failed because of
   * its agent (a usage limit, a sign-in, a crash or a time-out) is retried by
   * itself once a working agent is available, on that agent, at most twice a
   * day per task.
   */
  autoRetryFailedTasks(this: CobbleService, teamId?: string, now?: number): Promise<number>;
  /**
   * Roles follow availability: an agent that is signed out (or at its limit
   * with no limit switch in place) hands its roles to the next available
   * agent by the user's fallback rule, and takes them back once it is
   * available again. One line in Your chat each way.
   */
  rolesByAvailability(this: CobbleService, teamId?: string): { moved: string[]; returned: string[] };
  rescueStuckRuns(this: CobbleService, teamId?: string, now?: number): Promise<number>;
  /** After a limit reset, the agent that ran out takes its roles back. */
  switchBackAfterLimit(this: CobbleService, teamId?: string, now?: number): boolean;
  /** Where custom agents are listed: COBBLE_AGENTS, or agents.json beside the database. */
  customAgentsFile(this: CobbleService): string | undefined;
  saveCustomAgents(this: CobbleService, agents: CustomAgentConfig[]): Promise<import("../shared/types").CustomAgentsPageState>;
  testCustomAgent(this: CobbleService, name: string): Promise<import("./team/types").AgentDetection>;
  /** The custom agents listed in agents.json, and any mistake in it. */
  customAgents(this: CobbleService): import("../shared/types").CustomAgentsPageState;
  /**
   * Each agent's health: installed, signed in, usage and limits, last error
   * and roles, with the fixes that apply.
   */
  agentHealthNow(this: CobbleService, teamId?: string, refresh?: boolean): Promise<AgentHealthRow[]>;
  /** One-click fix: an agent's roles go to another agent. */
  giveRolesTo(this: CobbleService, from: string, to: string, teamId?: string): string[];
  teamUsageLimits(this: CobbleService): UsageLimitsView;
  setTeamUsageStopAt(this: CobbleService, percent: number): UsageLimitsView;
  setAgentUsageBudget(this: CobbleService, agent: string, cfg: AgentLimitConfig | null): UsageLimitsView;
  teamMembers(this: CobbleService): TeamMember[];
  addTeamMember(this: CobbleService, input: TeamMemberInput): TeamMember[];
  updateTeamMember(this: CobbleService, name: string, patch: Partial<TeamMemberInput>): TeamMember[];
  removeTeamMember(this: CobbleService, name: string): TeamMember[];
  teamRoles(this: CobbleService): Partial<Record<TeamRole, TeamAgentId>>;
  setTeamRole(this: CobbleService, role: string, agent: string | null): Partial<Record<TeamRole, TeamAgentId>>;
  /** Settings for the API-model workers (Claude API model, free/local model). */
  modelWorkerConfig(this: CobbleService): ModelWorkerConfig;
  setModelWorkerConfig(this: CobbleService, patch: unknown): ModelWorkerConfig;
  freeModelProviders(this: CobbleService): { id: FreeProviderId; label: string; local: boolean; keyEnv: string | null; }[];
  memberPlannerAdapter(this: CobbleService, teamId: string): AgentAdapter | null;
  detectTeamAgents(this: CobbleService): Promise<AgentDetection[]>;
  /** Sends a one-line prompt to an agent to prove headless mode and sign-in. */
  testTeamAgent(this: CobbleService, agent: string): Promise<{ ok: boolean; exitCode: number; signInNeeded: boolean; rateLimited: boolean; output: string; durationMs: number; }>;
  /** Phone alerts (ntfy): current settings and subscribe link. */
  phoneNotify(this: CobbleService): PhoneNotifyView;
  setPhoneNotify(this: CobbleService, patch: {
    enabled?: unknown;
    server?: unknown;
    regenerateTopic?: unknown;
  }): PhoneNotifyView;
  /** Polls the reply topic while an alert with answer buttons is waiting. */
  watchPhoneReplies(this: CobbleService): void;
  /** Applies taps on phone buttons; returns how many were applied. */
  checkPhoneReplies(this: CobbleService): Promise<number>;
  testPhoneNotify(this: CobbleService): Promise<PhoneNotifyView>;
}

export const agentsMethods: AgentsMethods = {

  waitRoomResult(this: CobbleService, 
    teamId: string,
    requestId: string,
    signal: AbortSignal,
  ): Promise<RoomResult> {
    const known = this.network.room.result(teamId, requestId);
    if (known) return Promise.resolve(known);
    return new Promise((resolve, reject) => {
      const done = () => {
        this.roomWaiters.delete(requestId);
        signal.removeEventListener("abort", stop);
      };
      const stop = () => {
        done();
        reject(new Error("Stopped waiting"));
      };
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      this.roomWaiters.set(requestId, (result) => {
        done();
        resolve(result);
      });
    });
  },

  /** Agents this member lets teammates' planners use (per team, opt-in). */
  lentAgents(this: CobbleService, teamId: string | undefined = this.activeTeam()?.id): TeamAgentId[] {
    if (!teamId) return [];
    return this.store
      .setting<TeamAgentId[]>(`lendAgents:${teamId}`, [])
      .filter((a) => LENDABLE_AGENTS.includes(a));
  },

  setLentAgents(this: CobbleService, agents: unknown): { shared: boolean; roster: never[]; runs: never[]; lends: never[]; teammateRoles: {}; me?: undefined; } | { shared: boolean; roster: RoomRoster[]; runs: RoomRun[]; me: string | undefined; lends: TeamAgentId[]; teammateRoles: Partial<Record<TeamRole, TeammateAssignment>>; } {
    const team = this.activeTeam();
    if (!team) throw new Error("Select a team first");
    if (
      !Array.isArray(agents) ||
      agents.some((a) => !LENDABLE_AGENTS.includes(a as TeamAgentId))
    )
      throw new Error("Choose agents you have installed");
    this.store.set(`lendAgents:${team.id}`, [...new Set(agents)]);
    if (this.lastDetection) this.shareRoster(this.lastDetection);
    this.emit("team", null);
    return this.agentRoom();
  },

  /** Worker roles that run on a teammate's lent agent, per team. */
  teammateRoles(this: CobbleService, 
    teamId: string | undefined = this.activeTeam()?.id,
  ): Partial<Record<TeamRole, TeammateAssignment>> {
    if (!teamId) return {};
    return this.store.setting(`teammateRoles:${teamId}`, {});
  },

  /** Assigns a worker role to a teammate's lent agent (null clears it). */
  setTeammateRole(this: CobbleService, role: string, memberId: string | null, agent?: string): Partial<Record<TeamRole, TeammateAssignment>> {
    const team = this.activeTeam();
    if (!team) throw new Error("Select a team first");
    if (!TEAMMATE_ROLES.includes(role as TeamRole))
      throw new Error(
        "Only coder, generator and reviewer can use a teammate's agent",
      );
    const roles = { ...this.teammateRoles(team.id) };
    if (memberId === null) {
      delete roles[role as TeamRole];
      if (this.teamStore.roles(team.id)[role as TeamRole] === "teammate")
        this.teamStore.setRole(team.id, role as TeamRole, null);
    } else {
      const lender = this.network.room
        .roster(team.id)
        .find((r) => r.memberId === memberId);
      if (
        memberId === this.store.profile()?.id ||
        !lender ||
        !(lender.lends ?? []).includes(agent as TeamAgentId)
      )
        throw new Error("That teammate does not lend this agent");
      roles[role as TeamRole] = { memberId, agent: agent as TeamAgentId };
      this.teamStore.setRole(team.id, role as TeamRole, "teammate");
    }
    this.store.set(`teammateRoles:${team.id}`, roles);
    this.emit("team", null);
    if (this.lastDetection) this.shareRoster(this.lastDetection);
    return this.teammateRoles(team.id);
  },

  shareRoom(this: CobbleService, teamId: string, task: () => Promise<unknown>): void {
    if (this.network.sharedTeamId() !== teamId) return;
    this.roomQueue = this.roomQueue
      .then(task)
      .catch((error) =>
        this.emit(
          "diagnostic",
          `Agent room: ${error instanceof Error ? error.message : error}`,
        ),
      );
  },

  /**
   * An agent really reached its usage limit and no backup can take over: ask
   * in Your chat whether another available agent takes its roles.
   */
  askAboutLimit(this: CobbleService, teamId: string, agent: TeamAgentId, resetsAt?: string): void {
    const names: Record<string, string> = {
      codex: "Codex",
      claude: "Claude",
      gemini: "Gemini",
      free: "the local model",
      "claude-api": "the Claude API",
    };
    const name = (a: string) => names[a] ?? a;
    const members = this.teamStore.members(teamId);
    const roles = [
      ...new Set(members.filter((m) => m.agent === agent).map((m) => m.role)),
    ].filter((r): r is ChatRole => (CHAT_ROLES as readonly string[]).includes(r));
    const usable = (a: TeamAgentId) =>
      a !== agent &&
      a !== "teammate" &&
      !!this.teamAdapters[a] &&
      !this.limits.status(a).stopped &&
      !this.agentAway(a) &&
      (this.lastDetection?.find((d) => d.agent === a)?.installed ?? a !== "claude-api");
    const plannerAgent = members.find((m) => m.role === "planner")?.agent;
    const choice = ([plannerAgent, "claude", "gemini", "free", "claude-api"] as (TeamAgentId | undefined)[]).find(
      (a): a is TeamAgentId => !!a && usable(a),
    );
    const when = resetsAt
      ? new Date(resetsAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "";
    if (!choice || !roles.length) {
      this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        text: `${name(agent)} reached its usage limit${when ? ` (resets at ${when})` : ""}. No other agent is free to take over, so its work continues by itself after the reset.`,
      });
      this.emit("team", null);
      return;
    }
    const list =
      roles.length > 1 ? `${roles.slice(0, -1).join(", ")} and ${roles.at(-1)}` : roles[0]!;
    // Your standing rule ("when Codex runs out, use Claude"): switch now,
    // without asking, and switch back after the reset.
    // Nobody may be around to answer, so with no rule set the best available
    // agent takes over by itself instead of the team waiting for a reply.
    const saved = this.store.setting<TeamAgentId | null>(`teamLimitFallback:${teamId}`, null);
    const rule = saved && usable(saved) ? saved : choice;
    if (rule && usable(rule)) {
      for (const role of roles) this.setTeamRole(role, rule);
      this.store.set(`teamLimitSwitch:${teamId}`, { from: agent, to: rule, roles, until: resetsAt ?? null });
      for (const run of this.teamStore.runs(teamId).filter((r) => r.state === "paused" && r.retryAt))
        void this.teamRunCommand(run.id, "resume").catch(() => undefined);
      this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        text: `${name(agent)} reached its usage limit${when ? ` (resets at ${when})` : ""}. ${saved === rule ? "As you asked, " : ""}${name(rule)} is now the ${list}, so work carries on; ${name(agent)} takes its roles back after the reset.`,
      });
      this.emit("team", null);
      return;
    }
    this.controlCenter.propose(
      teamId,
      { kind: "roles", agent: choice as RoleAgent, roles },
      `${name(agent)} reached its usage limit${when ? ` (resets at ${when})` : ""}. Shall I make ${name(choice)} the ${list} too, so work continues now? Or tell me what to do instead.`,
    );
  },

  /** This run's active tasks for the team's work map. */
  runWork(this: CobbleService, runId: string): RoomWork[] {
    return this.teamStore
      .tasks(runId)
      .filter((t) => activeWork(t.state) && t.role !== "planner")
      .slice(0, 40)
      .map((t) => ({
        taskId: t.id,
        title: t.title.slice(0, 200),
        area: areaOf({ title: t.title, instructions: t.instructions, files: t.files ?? t.drift?.paths }),
        files: (t.files ?? t.drift?.paths ?? []).slice(0, 20),
        state: t.state,
        agent: t.agent,
        ...(t.member ? { member: t.member } : {}),
      }));
  },

  async shareRun(this: CobbleService, runId: string): Promise<void> {
    const run = this.teamStore.run(runId);
    if (!run) return;
    const work = this.runWork(run.id);
    // Shared again when the run's state or its work in progress changes.
    const fingerprint = JSON.stringify([run.state, work.map((w) => [w.taskId, w.state])]);
    if (this.sharedRunStates.get(run.id) === fingerprint) return;
    this.sharedRunStates.set(run.id, fingerprint);
    await this.network.publishRoom(run.teamId, {
      type: "run",
      run: {
        id: run.id,
        goal: run.goal.slice(0, 4_000),
        state: run.state,
        updatedAt: run.updatedAt,
        work,
      },
    });
  },

  /**
   * Pebble's work map: active tasks in your runs and, in a shared team, in
   * every teammate's runs (from the team room).
   */
  teamWorkItems(this: CobbleService, teamId: string = this.teamId()): WorkItem[] {
    const items: WorkItem[] = [];
    for (const run of this.teamStore.runs(teamId)) {
      if (["done", "failed", "stopped"].includes(run.state)) continue;
      for (const w of this.runWork(run.id))
        items.push({ who: "you", mine: true, runId: run.id, ...w, area: w.area as WorkArea });
    }
    const me = this.store.profile()?.id;
    for (const run of this.network.room.runs(teamId)) {
      if (run.ownerId === me || ["done", "failed", "stopped"].includes(run.state)) continue;
      for (const w of run.work ?? [])
        items.push({ who: run.ownerName, mine: false, runId: run.id, ...w, area: w.area as WorkArea });
    }
    return items;
  },

  /** Shares this member's agents and roles with the team (shared teams only). */
  shareRoster(this: CobbleService, detections: AgentDetection[]): void {
    const team = this.activeTeam();
    if (!team) return;
    const roles = this.teamStore.roles(team.id);
    this.shareRoom(team.id, () =>
      this.network.publishRoom(team.id, {
        type: "roster",
        agents: detections.map((d) => ({
          agent: d.agent,
          installed: d.installed,
          ...(d.version ? { version: d.version } : {}),
        })),
        roles: roles as Record<string, string>,
        lends: this.lentAgents(team.id),
      }),
    );
  },

  /** The shared agent room of the active team. */
  agentRoom(this: CobbleService): { shared: boolean; roster: never[]; runs: never[]; lends: never[]; teammateRoles: {}; me?: undefined; } | { shared: boolean; roster: RoomRoster[]; runs: RoomRun[]; me: string | undefined; lends: TeamAgentId[]; teammateRoles: Partial<Record<TeamRole, TeammateAssignment>>; } {
    const team = this.activeTeam();
    const me = this.store.profile()?.id;
    if (!team)
      return {
        shared: false,
        roster: [],
        runs: [],
        lends: [],
        teammateRoles: {},
      };
    const roster = this.network.room.roster(team.id);
    // Joined after detecting agents: share this member's roster once.
    if (
      this.lastDetection &&
      this.network.sharedTeamId() === team.id &&
      !roster.some((r) => r.memberId === me)
    )
      this.shareRoster(this.lastDetection);
    return {
      shared: this.network.sharedTeamId() === team.id,
      roster,
      // Other members' runs; your own runs are in your Team Chat.
      runs: this.network.room.runs(team.id).filter((r) => r.ownerId !== me),
      me,
      lends: this.lentAgents(team.id),
      teammateRoles: this.teammateRoles(team.id),
    };
  },

  agentRoomChat(this: CobbleService, runId: string): TeamChatMessage[] {
    const team = this.activeTeam();
    if (!team || !this.network.room.run(team.id, runId))
      throw new Error("Unknown shared run");
    return this.network.room.chat(team.id, runId);
  },

  /** Writes into a teammate's run; their planner reads it as a suggestion. */
  async sayInAgentRoom(this: CobbleService, runId: string, text: string): Promise<{ shared: boolean; roster: never[]; runs: never[]; lends: never[]; teammateRoles: {}; me?: undefined; } | { shared: boolean; roster: RoomRoster[]; runs: RoomRun[]; me: string | undefined; lends: TeamAgentId[]; teammateRoles: Partial<Record<TeamRole, TeammateAssignment>>; }> {
    const team = this.activeTeam();
    if (!team || this.network.sharedTeamId() !== team.id)
      throw new Error("Host or join this team to talk in teammates' runs");
    const run = this.network.room.run(team.id, runId);
    if (!run) throw new Error("Unknown shared run");
    if (run.ownerId === this.store.profile()?.id)
      throw new Error("Use your own Team Chat for your runs");
    if (["done", "failed", "stopped"].includes(run.state))
      throw new Error("That run has ended");
    const clean = String(text ?? "").trim();
    if (!clean || clean.length > 4_000)
      throw new Error("Messages must be 1-4000 characters");
    await this.network.publishRoom(team.id, {
      type: "say",
      id: randomUUID(),
      runId,
      text: clean,
    });
    return this.agentRoom();
  },

  /** Signed out, or set aside because its account cannot do the work. */
  agentAway(this: CobbleService, agent: TeamAgentId, now: number = Date.now()): boolean {
    if (!this.asideLoaded) {
      this.asideLoaded = true;
      const saved = this.store.setting<Record<string, { until: number; reason: string }>>("agentsAside", {}) ?? {};
      for (const [a, v] of Object.entries(saved)) if (v && v.until > now && !this.unusable.has(a as TeamAgentId)) this.unusable.set(a as TeamAgentId, v);
    }
    const aside = this.unusable.get(agent);
    if (aside && aside.until <= now) this.unusable.delete(agent);
    return this.signedOut.has(agent) || (this.unusable.get(agent)?.until ?? 0) > now;
  },

  /** Sets an agent aside for a while; its roles move to an agent that can work. */
  setAgentAside(this: CobbleService, agent: TeamAgentId, reason: string, now: number = Date.now()): void {
    const already = this.agentAway(agent, now) && (this.unusable.get(agent)?.until ?? 0) > now;
    this.unusable.set(agent, { until: now + UNUSABLE_FOR_MS, reason });
    this.store.set("agentsAside", Object.fromEntries(this.unusable));
    if (already) return;
    const teamId = this.store.setting<string | null>("activeTeamId", null);
    if (!teamId || !this.hasTeam(teamId)) return;
    this.teamStore.projectChat(teamId, {
      author: "cobble",
      kind: "message",
      text: `${AGENT_NAMES[agent] ?? agent} cannot do this work right now (“${reason}”). Its roles go to an agent that can; Cobble tries ${AGENT_NAMES[agent] ?? agent} again in 6 hours.`,
    });
    this.rolesByAvailability(teamId);
    this.emit("team", null);
  },

  /**
   * Starts an agent's own sign-in and returns the exact link it printed; the
   * desktop app opens it in a side window ("sign-in" event). Once the agent
   * reports it is signed in, its roles come back and the waiting work
   * carries on by itself.
   */
  async signInAgent(this: CobbleService, agent: string, teamId: string = this.store.setting<string | null>("activeTeamId", null) ?? ""): Promise<{ agent: SignInAgent; url: string }> {
    if (!(SIGN_IN_AGENTS as readonly string[]).includes(agent)) throw new Error("This agent signs in another way.");
    const id = agent as SignInAgent;
    this.signIns.get(id)?.cancel();
    const session = await startSignIn(id, this.signInOptions);
    this.signIns.set(id, session);
    this.emit("sign-in", { agent: id, url: session.url });
    void session.done.then(async (ok) => {
      if (this.signIns.get(id) === session) this.signIns.delete(id);
      if (!ok || this.closed) return;
      this.signedOut.delete(id);
      this.signInCheckedAt = 0;
      this.emit("sign-in-done", { agent: id });
      // Before the first project there is no work waiting yet.
      if (!teamId || !this.hasTeam(teamId)) return;
      this.rolesByAvailability(teamId);
      // Runs that stopped for this sign-in carry on.
      for (const run of this.teamStore.runs(teamId).filter((r) => r.state === "paused" && /sign|auth/i.test(`${r.pausedReason ?? ""} ${r.gate?.message ?? ""}`)))
        await this.teamRunCommand(run.id, "resume").catch(() => undefined);
      await this.autoRetryFailedTasks(teamId).catch(() => 0);
      this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text: `${AGENT_NAMES[id]} is signed in; the work that waited for it carries on.` });
      this.emit("team", null);
    });
    return { agent: id, url: session.url };
  },

  cancelSignIn(this: CobbleService, agent: string): void {
    this.signIns.get(agent as SignInAgent)?.cancel();
    this.signIns.delete(agent as SignInAgent);
  },

  async refreshSignIns(this: CobbleService, now: number = Date.now()): Promise<void> {
    if (now - this.signInCheckedAt < 10 * 60_000) return;
    this.signInCheckedAt = now;
    const checks: [TeamAgentId, string[], (out: string, code: number) => boolean][] = [
      ["claude", ["auth", "status", "--json"], (out) => /"loggedIn"\s*:\s*false/.test(out)],
      ["codex", ["login", "status"], (out, code) => code !== 0 || /not logged in/i.test(out)],
    ];
    for (const [agent, args, out] of checks) {
      try {
        const r = await promisify(execFile)(agent, args, { windowsHide: true, timeout: 15_000, shell: process.platform === "win32" }).then(
          (x) => ({ text: `${x.stdout}${x.stderr}`, code: 0 }),
          (e: { stdout?: string; stderr?: string; code?: number }) => ({ text: `${e.stdout ?? ""}${e.stderr ?? ""}`, code: typeof e.code === "number" ? e.code : 1 }),
        );
        if (/not recognized|ENOENT|command not found/i.test(r.text)) continue;
        if (out(r.text, r.code)) this.signedOut.add(agent);
        else this.signedOut.delete(agent);
      } catch {
        /* A check that cannot run says nothing. */
      }
    }
  },

  /**
   * Work never stays stuck on a broken try: a task that failed because of
   * its agent (a usage limit, a sign-in, a crash or a time-out) is retried by
   * itself once a working agent is available, on that agent, at most twice a
   * day per task.
   */
  async autoRetryFailedTasks(this: CobbleService, teamId: string = this.teamId(), now: number = Date.now()): Promise<number> {
    const roles = this.teamStore.roles(teamId) as Record<string, TeamAgentId | undefined>;
    const working = (a: TeamAgentId | undefined): a is TeamAgentId => !!a && !this.limits.status(a).stopped && !this.agentAway(a);
    const day = new Date(now).toISOString().slice(0, 10);
    const key = `teamAutoRetry:${teamId}`;
    const counts = this.store.setting<Record<string, number>>(key, {});
    let retried = 0;
    for (const run of this.teamStore.runs(teamId).filter((r) => ["paused", "failed"].includes(r.state) && !r.gate)) {
      if (run.retryAt && Date.parse(run.retryAt) > now) continue;
      if (this.agentTeam.isLeasedElsewhere(run.id)) continue;
      const failed = this.teamStore
        .tasks(run.id)
        .filter((t) => (t.state === "failed" || t.state === "interrupted") && /usage limit|sign|auth|Exited with code|Timed out|interrupted|not available/i.test(t.error ?? "interrupted"));
      if (!failed.length) continue;
      const picks: { task: (typeof failed)[number]; agent: TeamAgentId; from: TeamAgentId }[] = [];
      for (const task of failed) {
        const id = `${day}:${run.id}:${task.id}`;
        if ((counts[id] ?? 0) >= 2) continue;
        const agent = working(task.agent) ? task.agent : roles[task.role];
        if (!working(agent)) continue;
        picks.push({ task, agent, from: task.agent });
      }
      if (!picks.length) continue;
      for (const { task, agent } of picks) {
        counts[`${day}:${run.id}:${task.id}`] = (counts[`${day}:${run.id}:${task.id}`] ?? 0) + 1;
        const from = task.agent;
        task.agent = agent;
        task.attempt = 0;
        task.state = "queued";
        task.error = undefined;
        task.finishedAt = undefined;
        task.delivered = false;
        this.teamStore.saveTask(task);
        this.teamStore.event(run.id, "task", `${task.id} retried by itself on ${agent}${from !== agent ? ` (it failed on ${from})` : ""}`, task.id);
        retried++;
      }
      run.state = "paused";
      this.teamStore.saveRun(run);
      await this.teamRunCommand(run.id, "resume").catch(() => undefined);
      const name = run.goal.replace(/^Backlog item:\s*/i, "").split(/ — done when:|: /)[0]!.slice(0, 70);
      this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        text: `\u201c${name}\u201d had ${picks.length === 1 ? "a task" : `${picks.length} tasks`} fail because of the agent (${picks.map((p) => `${p.task.id} on ${AGENT_NAMES[p.from] ?? p.from}`).join(", ")}); retried by itself on ${[...new Set(picks.map((p) => AGENT_NAMES[p.agent]))].join(" and ")}.`,
      });
    }
    // Keep only today's counts.
    this.store.set(key, Object.fromEntries(Object.entries(counts).filter(([k]) => k.startsWith(day))));
    if (retried) this.emit("team", null);
    return retried;
  },

  /**
   * Roles follow availability: an agent that is signed out (or at its limit
   * with no limit switch in place) hands its roles to the next available
   * agent by the user's fallback rule, and takes them back once it is
   * available again. One line in Your chat each way.
   */
  rolesByAvailability(this: CobbleService, teamId: string = this.teamId()): { moved: string[]; returned: string[] } {
    // Roles are set on the open project only.
    if (teamId !== this.teamId()) return { moved: [], returned: [] };
    const key = `teamAvailabilitySwitch:${teamId}`;
    const switches = this.store.setting<{ role: string; from: TeamAgentId; to: TeamAgentId }[]>(key, []) ?? [];
    const limitSwitch = this.store.setting<{ from: TeamAgentId } | null>(`teamLimitSwitch:${teamId}`, null);
    const away = (a: TeamAgentId) => this.agentAway(a) || (this.limits.status(a).stopped && limitSwitch?.from !== a);
    const usable = (a: TeamAgentId | undefined): a is TeamAgentId =>
      !!a && a !== "teammate" && !away(a) &&
      (this.lastDetection ? this.lastDetection.find((d) => d.agent === a)?.installed === true : ["codex", "claude", "gemini"].includes(a));
    const roles = this.teamStore.roles(teamId) as Record<string, TeamAgentId | undefined>;
    const why = (a: TeamAgentId) => (this.signedOut.has(a) ? "is signed out" : this.agentAway(a) ? "cannot do this work right now" : "is at its usage limit");
    const returned: string[] = [];
    const kept: typeof switches = [];
    // Back first: an agent that is available again takes back the roles it lent.
    const back = new Map<TeamAgentId, string[]>();
    for (const sw of switches) {
      if (!away(sw.from) && this.teamAdapters[sw.from]) {
        if (roles[sw.role] === sw.to) {
          this.setTeamRole(sw.role as never, sw.from);
          roles[sw.role] = sw.from;
          back.set(sw.from, [...(back.get(sw.from) ?? []), sw.role]);
          returned.push(sw.role);
        }
      } else kept.push(sw);
    }
    for (const [agent, list] of back)
      this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text: `${AGENT_NAMES[agent]} is available again, so it is the ${list.join(", ")} again.` });
    // Then away: roles held by an unavailable agent move to the fallback.
    // Only the coding agents take over by themselves; a small local model or
    // the paid API only when the user's own rule names it.
    const rule = this.store.setting<TeamAgentId | null>(`teamLimitFallback:${teamId}`, null) ?? undefined;
    const STRONG: TeamAgentId[] = ["codex", "claude", "gemini"];
    const pick = (not: TeamAgentId) =>
      ([rule, roles.planner, ...STRONG] as (TeamAgentId | undefined)[]).find(
        (a): a is TeamAgentId => !!a && a !== not && usable(a) && (STRONG.includes(a) || a === rule),
      );
    // A stand-in that is not a coding agent hands the role up as soon as one can work.
    // With none free yet, the role goes back to its own agent and the work waits
    // for a reset rather than running on a model too small for it.
    for (const sw of [...kept]) {
      if (STRONG.includes(sw.to) || sw.to === rule || roles[sw.role] !== sw.to) continue;
      const better = pick(sw.from) ?? sw.from;
      this.setTeamRole(sw.role as never, better);
      roles[sw.role] = better;
      if (better === sw.from) kept.splice(kept.indexOf(sw), 1);
      else sw.to = better;
    }
    const moved = new Map<string, string[]>();
    for (const [role, agent] of Object.entries(roles)) {
      if (!agent || !away(agent) || !(CHAT_ROLES as readonly string[]).includes(role)) continue;
      const to = pick(agent);
      if (!to) continue;
      this.setTeamRole(role as never, to);
      kept.push({ role, from: agent, to });
      const k = `${agent}>${to}`;
      moved.set(k, [...(moved.get(k) ?? []), role]);
    }
    for (const [k, list] of moved) {
      const [from, to] = k.split(">") as [TeamAgentId, TeamAgentId];
      this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        text: `${AGENT_NAMES[from]} ${why(from)}, so ${AGENT_NAMES[to]} is the ${list.join(", ")} for now; ${AGENT_NAMES[from]} takes ${list.length === 1 ? "it" : "them"} back when it is available.`,
      });
    }
    this.store.set(key, kept);
    if (moved.size || back.size) this.emit("team", null);
    return { moved: [...moved.values()].flat(), returned };
  },

  async rescueStuckRuns(this: CobbleService, teamId: string = this.teamId(), now: number = Date.now()): Promise<number> {
    const key = `teamRunRescues:${teamId}`;
    const rescues = this.store.setting<Record<string, RunRescue>>(key, {}) ?? {};
    const kept: Record<string, RunRescue> = {};
    let parked = 0;
    const coding: TeamAgentId[] = ["codex", "claude", "gemini"];
    const canWork = coding.filter((a) => !this.agentAway(a, now) && !this.limits.status(a).stopped && (this.lastDetection?.find((d) => d.agent === a)?.installed ?? true));
    for (const run of this.teamStore.runs(teamId)) {
      if (run.state !== "paused" || run.gate || (run.retryAt && Date.parse(run.retryAt) > now)) continue;
      const reason = (run.pausedReason ?? "paused").slice(0, 200);
      // Paused by the user: that is theirs to resume.
      if (/paused by you|by the user|you paused/i.test(reason)) continue;
      if (!canWork.length) {
        const resets = coding.map((a) => this.limits.status(a).resetsAt).filter((t): t is string => !!t && Date.parse(t) > now).sort();
        const at = resets[0] ?? new Date(now + 30 * 60_000).toISOString();
        this.teamStore.saveRun({ ...run, retryAt: at });
        const when = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        const said = this.store.setting<string | null>(`teamNoAgentSaid:${teamId}`, null);
        if (said !== at) {
          this.store.set(`teamNoAgentSaid:${teamId}`, at);
          const why = coding
            .map((a) => `${AGENT_NAMES[a]}: ${this.signedOut.has(a) ? "signed out" : this.unusable.get(a) ? "its account cannot do this work" : this.limits.status(a).stopped ? "at its usage limit" : "not installed"}`)
            .join("; ");
          this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text: `No agent can work right now (${why}). The team carries on by itself at ${when}.` });
        }
        kept[run.id] = rescues[run.id] ?? { tries: 0, reason };
        continue;
      }
      const decision = rescueDecision(rescues[run.id], reason);
      if (decision.action === "retry") {
        kept[run.id] = decision.next;
        continue;
      }
      // Parked: the run ends as failed; Autopilot flags its item and takes the next one.
      parked++;
      this.teamStore.saveRun({ ...run, state: "failed", pausedReason: `Parked after ${decision.next.tries - 1} tries: ${reason}` });
      const name = run.goal.replace(/^Backlog item:\s*/i, "").split(/ — done when:|: /)[0]!.slice(0, 70);
      this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        text: `“${name}” got stuck three times on the same problem (${reason}). It is parked so other work goes ahead; its branch ${run.runBranch} is kept and it is marked for another try.`,
      });
      if (run.goal.startsWith("Backlog item: ")) {
        const { text } = await this.planBacklog(teamId).catch(() => ({ text: "" }));
        const full = run.goal.slice("Backlog item: ".length).split(/\r?\n\r?\n/)[0]!.trim();
        const item = openBacklogItems(text).map((i) => i.text).find((o) => full === o || (o.length >= 200 && full.startsWith(o)));
        if (item) await this.completeAutopilotRun(run.id, { item }).catch(() => undefined);
      }
    }
    this.store.set(key, kept);
    if (parked) this.emit("team", null);
    return parked;
  },

  /** After a limit reset, the agent that ran out takes its roles back. */
  switchBackAfterLimit(this: CobbleService, teamId: string = this.teamId(), now: number = Date.now()): boolean {
    const key = `teamLimitSwitch:${teamId}`;
    const sw = this.store.setting<{ from: TeamAgentId; to: TeamAgentId; roles: string[]; until: string | null } | null>(key, null);
    if (!sw) return false;
    const resetAt = sw.until ? Date.parse(sw.until) : NaN;
    if ((Number.isFinite(resetAt) && now < resetAt) || this.limits.status(sw.from).stopped) return false;
    const current = this.teamStore.roles(teamId) as Record<string, TeamAgentId | undefined>;
    const back = sw.roles.filter((role) => current[role] === sw.to);
    for (const role of back) this.setTeamRole(role, sw.from);
    this.store.set(key, null);
    if (back.length)
      this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        text: `${AGENT_NAMES[sw.from]}'s usage limit has reset, so it is the ${back.join(", ")} again.`,
      });
    this.emit("team", null);
    return back.length > 0;
  },

  /** Where custom agents are listed: COBBLE_AGENTS, or agents.json beside the database. */
  customAgentsFile(this: CobbleService): string | undefined {
    if (process.env.COBBLE_AGENTS) return process.env.COBBLE_AGENTS;
    const file = this.databaseFile;
    return file && file !== ":memory:" ? join(dirname(file), "agents.json") : undefined;
  },

  saveCustomAgents(this: CobbleService, agents: CustomAgentConfig[]): Promise<import("../shared/types").CustomAgentsPageState> {
    const save = this.customAgentsSave.then(async () => {
      await saveCustomAgentsFile(this.customAgentsFile(), agents);
      return this.customAgents();
    });
    this.customAgentsSave = save.catch(() => undefined);
    return save;
  },

  async testCustomAgent(this: CobbleService, name: string): Promise<import("./team/types").AgentDetection> {
    if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(name)) throw new Error("Choose a valid custom agent name");
    return new CustomAgentsAdapter(() => this.customAgentsFile()).detect(name);
  },

  /** The custom agents listed in agents.json, and any mistake in it. */
  customAgents(this: CobbleService): import("../shared/types").CustomAgentsPageState {
    const { agents, error } = loadCustomAgents(this.customAgentsFile());
    return { file: this.customAgentsFile() ?? "", agents, ...(error ? { error } : {}) };
  },

  /**
   * Each agent's health: installed, signed in, usage and limits, last error
   * and roles, with the fixes that apply.
   */
  async agentHealthNow(this: CobbleService, teamId: string = this.teamId(), refresh: boolean = false): Promise<AgentHealthRow[]> {
    if (refresh || !this.lastDetection) await this.detectTeamAgents().catch(() => undefined);
    await this.refreshSignIns().catch(() => undefined);
    const installed: Partial<Record<HealthAgent, boolean>> = {};
    for (const d of this.lastDetection ?? []) if ((HEALTH_AGENTS as readonly string[]).includes(d.agent)) installed[d.agent as HealthAgent] = d.installed;
    const usage: Partial<Record<HealthAgent, { percent: number; stopped: boolean; resetsAt?: string }>> = {};
    for (const a of HEALTH_AGENTS) {
      const s = this.limits.status(a);
      usage[a] = { percent: s.percent, stopped: s.stopped, ...(s.stopped && s.resetsAt ? { resetsAt: s.resetsAt } : {}) };
    }
    const lastErrors: Partial<Record<HealthAgent, string>> = {};
    const since = Date.now() - 2 * 86_400_000;
    for (const run of this.teamStore.runs(teamId).slice(0, 15))
      for (const t of this.teamStore.tasks(run.id))
        if (t.state === "failed" && t.error && (HEALTH_AGENTS as readonly string[]).includes(t.agent) && Date.parse(t.finishedAt ?? t.createdAt) > since)
          lastErrors[t.agent as HealthAgent] ??= t.error;
    return agentHealth({
      installed,
      signedOut: this.signedOut,
      usage,
      roles: this.teamStore.roles(teamId) as Record<string, string | undefined>,
      lastErrors,
      fallback: this.store.setting<string | null>(`teamLimitFallback:${teamId}`, null) ?? undefined,
    });
  },

  /** One-click fix: an agent's roles go to another agent. */
  giveRolesTo(this: CobbleService, from: string, to: string, teamId: string = this.teamId()): string[] {
    const roles = Object.entries(this.teamStore.roles(teamId) as Record<string, string | undefined>)
      .filter(([, a]) => a === from)
      .map(([r]) => r);
    for (const role of roles) this.setTeamRole(role, to);
    if (roles.length)
      this.teamStore.projectChat(teamId, {
        author: "cobble",
        kind: "message",
        text: `${AGENT_NAMES[to as TeamAgentId] ?? to} is now the ${roles.join(", ")} (instead of ${AGENT_NAMES[from as TeamAgentId] ?? from}).`,
      });
    this.emit("team", null);
    return roles;
  },

  teamUsageLimits(this: CobbleService): UsageLimitsView {
    return {
      stopAt: this.limits.settings().stopAt,
      agents: this.limits.all([...TEAM_AGENTS]).map((usage) => ({
        agent: usage.agent,
        loginType:
          this.teamAdapters?.[usage.agent]?.currentLoginType?.() ??
          this.lastDetection?.find(
            (detection) => detection.agent === usage.agent,
          )?.loginType ??
          (usage.agent === "claude-api" || usage.agent === "free"
            ? "api"
            : "unknown"),
        percent:
          usage.source === "estimated" && !usage.budgetTokens
            ? null
            : usage.percent,
        source: usage.source,
        windowHours:
          (usage.source === "estimated" && !usage.budgetTokens) ||
          usage.windowMinutes === undefined
            ? null
            : usage.windowMinutes / 60,
        resetsAt:
          usage.source === "estimated" && !usage.budgetTokens
            ? null
            : (usage.resetsAt ?? null),
        stopped: usage.stopped,
        budgetTokens: usage.budgetTokens ?? null,
      })),
    };
  },

  setTeamUsageStopAt(this: CobbleService, percent: number): UsageLimitsView {
    this.limits.setStopAt(percent);
    this.emit("team", null);
    return this.teamUsageLimits();
  },

  setAgentUsageBudget(this: CobbleService, 
    agent: string,
    cfg: AgentLimitConfig | null,
  ): UsageLimitsView {
    if (!TEAM_AGENTS.includes(agent as TeamAgentId))
      throw new Error("Unsupported agent");
    this.limits.setBudget(agent as TeamAgentId, cfg);
    this.emit("team", null);
    return this.teamUsageLimits();
  },

  teamMembers(this: CobbleService): TeamMember[] {
    return this.teamStore.members(this.teamId());
  },

  addTeamMember(this: CobbleService, input: TeamMemberInput): TeamMember[] {
    const members = this.teamStore.addMember(this.teamId(), input);
    this.emit("team", null);
    if (this.lastDetection) this.shareRoster(this.lastDetection);
    return members;
  },

  updateTeamMember(this: CobbleService, 
    name: string,
    patch: Partial<TeamMemberInput>,
  ): TeamMember[] {
    const members = this.teamStore.updateMember(this.teamId(), name, patch);
    this.emit("team", null);
    if (this.lastDetection) this.shareRoster(this.lastDetection);
    return members;
  },

  removeTeamMember(this: CobbleService, name: string): TeamMember[] {
    const members = this.teamStore.removeMember(this.teamId(), name);
    this.emit("team", null);
    if (this.lastDetection) this.shareRoster(this.lastDetection);
    return members;
  },

  teamRoles(this: CobbleService): Partial<Record<TeamRole, TeamAgentId>> {
    return this.teamStore.roles(this.teamId());
  },

  setTeamRole(this: CobbleService, role: string, agent: string | null): Partial<Record<TeamRole, TeamAgentId>> {
    if (!TEAM_ROLES.includes(role as TeamRole)) throw new Error("Unknown role");
    if (agent !== null && !TEAM_AGENTS.includes(agent as TeamAgentId))
      throw new Error("Unsupported agent");
    const previous = this.teamStore.roles(this.teamId())[role as TeamRole];
    this.teamStore.setRole(
      this.teamId(),
      role as TeamRole,
      agent as TeamAgentId | null,
    );
    // Running work follows: a new planner takes over, queued tasks move.
    if (agent !== null)
      this.agentTeam.roleChanged(
        this.teamId(),
        role as TeamRole,
        agent as TeamAgentId,
        previous,
      );
    this.emit("team", null);
    if (this.lastDetection) this.shareRoster(this.lastDetection);
    return this.teamRoles();
  },

  /** Settings for the API-model workers (Claude API model, free/local model). */
  modelWorkerConfig(this: CobbleService): ModelWorkerConfig {
    try {
      return normalizeModelConfig(
        this.store.setting<unknown>("modelWorkers", {}),
      );
    } catch {
      return normalizeModelConfig({});
    }
  },

  setModelWorkerConfig(this: CobbleService, patch: unknown): ModelWorkerConfig {
    const next = normalizeModelConfig(patch, this.modelWorkerConfig());
    this.store.set("modelWorkers", next);
    this.emit("team", null);
    return next;
  },

  freeModelProviders(this: CobbleService): { id: FreeProviderId; label: string; local: boolean; keyEnv: string | null; }[] {
    return FREE_PROVIDER_IDS.map((id) => ({
      id,
      label: FREE_PROVIDERS[id].label,
      local: FREE_PROVIDERS[id].local,
      keyEnv: FREE_PROVIDERS[id].keyEnv,
    }));
  },

  memberPlannerAdapter(this: CobbleService, teamId: string): AgentAdapter | null {
    const member = this.teamStore.planner(teamId);
    if (!member) return null;
    const adapter = this.teamAdapters[member.agent];
    return {
      id: adapter.id,
      detect: () => adapter.detect(),
      run: (input) => adapter.run({ ...input, model: member.model }),
    };
  },

  async detectTeamAgents(this: CobbleService): Promise<AgentDetection[]> {
    const found = await Promise.all(
      TEAM_AGENTS.map((id) => this.teamAdapters[id].detect()),
    );
    const team = this.activeTeam();
    if (team && this.teamStore.initializeMembers(team.id, found))
      this.emit("team", null);
    this.lastDetection = found;
    this.shareRoster(found);
    return found;
  },

  /** Sends a one-line prompt to an agent to prove headless mode and sign-in. */
  async testTeamAgent(this: CobbleService, agent: string): Promise<{ ok: boolean; exitCode: number; signInNeeded: boolean; rateLimited: boolean; output: string; durationMs: number; }> {
    if (!TEAM_AGENTS.includes(agent as TeamAgentId))
      throw new Error("Unsupported agent");
    const result = await this.teamAdapters[agent as TeamAgentId].run({
      cwd: this.activeTeam()?.workspace || tmpdir(),
      prompt:
        "Reply with exactly the word READY and nothing else. Do not use any tools.",
      readOnly: true,
      network: false,
      timeoutMs: 120_000,
    });
    return {
      ok: result.exitCode === 0 && /READY/i.test(result.finalText),
      exitCode: result.exitCode,
      signInNeeded: !!result.authRequired,
      rateLimited: !!result.rateLimited,
      output: result.finalText.slice(0, 500),
      durationMs: result.durationMs,
    };
  },

  /** Phone alerts (ntfy): current settings and subscribe link. */
  phoneNotify(this: CobbleService): PhoneNotifyView {
    return this.phone.view();
  },

  setPhoneNotify(this: CobbleService, patch: {
    enabled?: unknown;
    server?: unknown;
    regenerateTopic?: unknown;
  }): PhoneNotifyView {
    return this.phone.update({
      ...(typeof patch?.enabled === "boolean"
        ? { enabled: patch.enabled }
        : {}),
      ...(typeof patch?.server === "string" ? { server: patch.server } : {}),
      ...(patch?.regenerateTopic === true ? { regenerateTopic: true } : {}),
    });
  },

  /** Polls the reply topic while an alert with answer buttons is waiting. */
  watchPhoneReplies(this: CobbleService): void {
    if (this.closed || this.phoneReplyTimer || !this.phone.hasPendingReplies())
      return;
    this.phoneReplyTimer = setInterval(
      () => void this.checkPhoneReplies(),
      CobbleService.PHONE_REPLY_POLL_MS,
    );
    this.phoneReplyTimer.unref?.();
  },

  /** Applies taps on phone buttons; returns how many were applied. */
  async checkPhoneReplies(this: CobbleService): Promise<number> {
    if (this.phonePolling) return 0;
    this.phonePolling = true;
    try {
      const replies = await this.phone.pollReplies(async (reply) => {
        let outcome: string;
        try {
          this.agentTeam.resolveGate(reply.runId, reply.action, reply.taskId);
          outcome =
            reply.action === "approve"
              ? "Approved"
              : reply.action === "deny"
                ? "Denied"
                : "The planner will decide";
        } catch {
          outcome = "Already handled on your PC";
        }
        await this.phone.notify({
          runId: reply.runId,
          kind: "info",
          message: `${outcome}: ${reply.label}`,
        });
      });
      return replies.length;
    } catch (error) {
      this.emit(
        "diagnostic",
        `Phone replies: ${error instanceof Error ? error.message : error}`,
      );
      return 0;
    } finally {
      this.phonePolling = false;
      if (!this.phone.hasPendingReplies()) {
        clearInterval(this.phoneReplyTimer);
        this.phoneReplyTimer = undefined;
      }
    }
  },

  async testPhoneNotify(this: CobbleService): Promise<PhoneNotifyView> {
    await this.phone.test();
    return this.phone.view();
  },
};
