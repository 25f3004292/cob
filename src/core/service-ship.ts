/**
 * CobbleService methods: run and ship. Run settings per project, deploys to
 * the user's own hosts through their own CLIs, and roll back.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { CobbleService } from "./service";
import {
  DEPLOY_TARGETS,
  TARGETS,
  deployCommand,
  deployUrl,
  detectRunSettings,
  lastDeploys,
  rollbackCommand,
  type DeployMode,
  type DeployRecord,
  type DeployTarget,
  type RunSettings,
} from "./run-ship";

/** Runs a command in the project and returns its exit code and output (tests swap it). */
export type ShipRunner = (command: string, cwd: string) => Promise<{ code: number; output: string }>;

export const defaultShipRunner: ShipRunner = (command, cwd) =>
  new Promise((resolve) => {
    // The user's own environment: their CLIs' logins and variables, never Cobble's.
    const child = spawn(command, { cwd, shell: true, windowsHide: true, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (c: Buffer) => (output = (output + c.toString("utf8")).slice(-40_000));
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const timer = setTimeout(() => child.kill(), 20 * 60_000);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code: code ?? 1, output })));
    child.on("error", (e) => (clearTimeout(timer), resolve({ code: 1, output: `${output}\n${e.message}` })));
  });

export interface ShipMethods {
  runSettings(this: CobbleService, teamId?: string): RunSettings;
  saveRunSettings(this: CobbleService, patch: Partial<Pick<RunSettings, "run" | "build" | "test" | "output">>, teamId?: string): RunSettings;
  deploys(this: CobbleService, teamId?: string): DeployRecord[];
  /** Each target: what it needs, and whether its CLI says the user is signed in. */
  deployTargets(this: CobbleService, check?: boolean): { target: DeployTarget; name: string; variables: string[]; signedIn?: boolean; last?: DeployRecord }[];
  /** A deploy through the deployer: preview runs freely, production needs approval and a passing stage. */
  deploy(this: CobbleService, target: DeployTarget, mode: DeployMode, opts?: { approved?: boolean; teamId?: string }): Promise<DeployRecord>;
  /** Puts the previous successful production version back, where the host can. */
  rollback(this: CobbleService, target: DeployTarget, opts?: { approved?: boolean; teamId?: string }): Promise<DeployRecord>;
}

const saveDeploy = (svc: CobbleService, teamId: string, record: DeployRecord) => {
  const list = svc.store.setting<DeployRecord[]>(`teamDeploys:${teamId}`, []) ?? [];
  const next = [record, ...list.filter((r) => r.id !== record.id)].slice(0, 100);
  svc.store.set(`teamDeploys:${teamId}`, next);
};

export const shipMethods: ShipMethods = {
  runSettings(this: CobbleService, teamId: string = this.teamId()): RunSettings {
    const saved = this.store.setting<Partial<RunSettings>>(`teamRunSettings:${teamId}`, {}) ?? {};
    return { ...detectRunSettings(this.workspaceOf(teamId)), ...saved };
  },

  saveRunSettings(this: CobbleService, patch: Partial<Pick<RunSettings, "run" | "build" | "test" | "output">>, teamId: string = this.teamId()): RunSettings {
    const clean: Partial<RunSettings> = {};
    for (const key of ["run", "build", "test", "output"] as const) {
      const v = patch[key];
      if (v === undefined) continue;
      const text = String(v).trim().slice(0, 300);
      if (/[\r\n\0]/.test(text)) throw new Error("Each command is one line.");
      if (text) clean[key] = text;
    }
    this.store.set(`teamRunSettings:${teamId}`, { ...(this.store.setting<Partial<RunSettings>>(`teamRunSettings:${teamId}`, {}) ?? {}), ...clean });
    return this.runSettings(teamId);
  },

  deploys(this: CobbleService, teamId: string = this.teamId()): DeployRecord[] {
    return this.store.setting<DeployRecord[]>(`teamDeploys:${teamId}`, []) ?? [];
  },

  deployTargets(this: CobbleService, check = false) {
    const last = lastDeploys(this.deploys());
    return DEPLOY_TARGETS.map((target) => {
      const info = TARGETS[target];
      let signedIn: boolean | undefined;
      if (check) {
        const [cmd, ...args] = info.loginCheck;
        const r = spawnSync(cmd!, args, { shell: process.platform === "win32", windowsHide: true, timeout: 30_000, encoding: "utf8" });
        signedIn = r.status === 0 && !/not logged in|not authenticated|no authorized accounts|log in|login required/i.test(`${r.stdout}${r.stderr}`);
      }
      return { target, name: info.name, variables: info.variables, ...(signedIn !== undefined ? { signedIn } : {}), ...(last[target] ? { last: last[target] } : {}) };
    });
  },

  async deploy(this: CobbleService, target: DeployTarget, mode: DeployMode, opts: { approved?: boolean; teamId?: string } = {}): Promise<DeployRecord> {
    if (!DEPLOY_TARGETS.includes(target)) throw new Error("Unknown deploy target.");
    const teamId = opts.teamId ?? this.teamId();
    const workspace = this.workspaceOf(teamId);
    const head = spawnSync(this.gitBinary, ["-C", workspace, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true });
    const commit = head.status === 0 ? head.stdout.trim() : "uncommitted";
    const settings = this.runSettings(teamId);
    const command = deployCommand(target, mode, { ...(settings.output ? { output: settings.output } : {}), commit, image: this.store.team(teamId)?.name ?? "app" });
    const record: DeployRecord = { id: randomUUID(), target, mode, command, commit, status: "running", at: new Date().toISOString() };
    const refuse = (detail: string) => {
      const refused = { ...record, status: "refused" as const, detail };
      saveDeploy(this, teamId, refused);
      this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text: `Deploy to ${TARGETS[target].name} (${mode}) was not run: ${detail}` });
      this.emit("team", null);
      return refused;
    };
    // Production is the user's call, and only after the local stage passed for this exact commit.
    if (mode === "production") {
      if (opts.approved !== true) return refuse("a production deploy needs your approval.");
      const gate = this.stageDeployDecision(teamId, commit);
      if (!gate.allowed) return refuse(gate.reason);
    }
    saveDeploy(this, teamId, record);
    this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text: `Deploying to ${TARGETS[target].name} (${mode}): ${command}` });
    const result = await (this.shipRunner ?? defaultShipRunner)(command, workspace);
    const url = deployUrl(target, result.output);
    let ref: string | undefined;
    if (target === "netlify") ref = /"deploy_id"\s*:\s*"([\w-]+)"/.exec(result.output)?.[1];
    const done: DeployRecord = {
      ...record,
      status: result.code === 0 ? "succeeded" : "failed",
      ...(url ? { url } : {}),
      ...(ref ? { ref } : {}),
      ...(result.code === 0 ? {} : { detail: result.output.trim().split(/\r?\n/).slice(-3).join(" ").slice(0, 300) }),
    };
    saveDeploy(this, teamId, done);
    this.teamStore.projectChat(teamId, {
      author: "cobble",
      kind: "message",
      text: done.status === "succeeded" ? `Deployed to ${TARGETS[target].name} (${mode})${url ? `: ${url}` : "."}` : `Deploy to ${TARGETS[target].name} (${mode}) failed: ${done.detail}`,
    });
    this.emit("team", null);
    return done;
  },

  async rollback(this: CobbleService, target: DeployTarget, opts: { approved?: boolean; teamId?: string } = {}): Promise<DeployRecord> {
    const teamId = opts.teamId ?? this.teamId();
    if (opts.approved !== true) throw new Error("Rolling back production needs your approval.");
    const good = this.deploys(teamId).filter((r) => r.target === target && r.mode === "production" && r.status === "succeeded");
    const command = rollbackCommand(target, good[1], { image: this.store.team(teamId)?.name ?? "app" });
    if (!command) throw new Error(`There is no earlier successful ${TARGETS[target].name} production version to go back to.`);
    const record: DeployRecord = { id: randomUUID(), target, mode: "production", command, commit: good[1]!.commit, status: "running", at: new Date().toISOString() };
    const result = await (this.shipRunner ?? defaultShipRunner)(command, this.workspaceOf(teamId));
    const done: DeployRecord = { ...record, status: result.code === 0 ? "succeeded" : "failed", ...(good[1]!.url ? { url: good[1]!.url } : {}), detail: result.code === 0 ? `Rolled back to ${good[1]!.commit.slice(0, 7)}` : result.output.trim().slice(-300) };
    saveDeploy(this, teamId, done);
    this.teamStore.projectChat(teamId, { author: "cobble", kind: "message", text: done.status === "succeeded" ? `Rolled ${TARGETS[target].name} back to ${good[1]!.commit.slice(0, 7)}.` : `Rolling ${TARGETS[target].name} back failed: ${done.detail}` });
    this.emit("team", null);
    return done;
  },
};
