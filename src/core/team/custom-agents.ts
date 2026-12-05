/**
 * Bring any command-line coding agent: list it in agents.json (next to
 * Cobble's database, or set COBBLE_AGENTS) and it works like Claude Code,
 * Codex and Gemini: as planner, coder, reviewer or any other role.
 *
 * {
 *   "agents": [
 *     {
 *       "name": "aider",
 *       "command": "aider",
 *       "args": ["--yes-always", "--no-pretty", "--message-file", "{promptFile}"],
 *       "readOnlyArgs": ["--dry-run"],
 *       "output": "text"
 *     },
 *     {
 *       "name": "opencode",
 *       "command": "opencode",
 *       "args": ["run", "--format", "json"],
 *       "output": "json",
 *       "textPath": "text"
 *     }
 *   ]
 * }
 *
 * The prompt goes to the agent's standard input, or, when an argument holds
 * {promptFile}, into a temporary file whose path replaces it. {cwd} is the
 * working folder and {session} a session to resume. Say "make aider the
 * coder" in Your chat, or choose the agent "custom" for a member.
 */
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { redactSecrets } from "./project-memory";
import { CliAdapter, clipReply, type AdapterResult, type AdapterRunInput, type AgentAdapter, type CliSpec } from "./adapters";
import type { AgentDetection } from "./types";

export interface CustomAgentConfig {
  name: string;
  command: string;
  args: string[];
  /** Added when the task must not change files (reviewer, researcher, chat). */
  readOnlyArgs?: string[];
  /** Added when the user gave this role full access. */
  fullAccessArgs?: string[];
  versionArgs?: string[];
  /** "text": the reply is everything printed; "json": one JSON object per line. */
  output?: "text" | "json";
  /** For "json": the field holding the reply text, e.g. "result" or "message.content". */
  textPath?: string;
  /** For "json": the field holding a session id to resume, if any. */
  sessionPath?: string;
  /** Arguments that resume a session; {session} is the id. */
  resumeArgs?: string[];
}

const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const PLACEHOLDERS = /\{(promptFile|cwd|session)\}/g;
/** Arguments may hold paths, but never shell symbols or line breaks. */
const CUSTOM_ARG = /^[^\0\r\n"%^&|<>`]{1,1000}$/;

function strings(value: unknown, field: string, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || Array.from(value).some((v) => typeof v !== "string" || v.length > 500 || /[\0\r\n]/.test(v)) || value.length > 40)
    throw new Error(`agents.json: "${name}".${field} must be a list of short one-line texts`);
  return value as string[];
}

/** Checks one agent entry; throws a plain message on a mistake. */
export function validCustomAgent(entry: unknown): CustomAgentConfig {
  if (!entry || typeof entry !== "object") throw new Error("agents.json: each agent must be an object");
  const e = entry as Record<string, unknown>;
  if (typeof e.name !== "string") throw new Error("agents.json: name must be lower case letters, digits and dashes");
  const name = e.name;
  if (!NAME.test(name)) throw new Error(`agents.json: name "${name}" must be lower case letters, digits and dashes`);
  if (["claude", "codex", "gemini", "free", "custom", "teammate", "claude-api"].includes(name))
    throw new Error(`agents.json: "${name}" is a built-in agent name`);
  if (typeof e.command !== "string") throw new Error(`agents.json: "${name}".command must be a program name or path`);
  const command = e.command;
  if (!command || command.length > 300 || /[\0\r\n"&|<>^;`$]/.test(command))
    throw new Error(`agents.json: "${name}".command must be a program name or path, without shell symbols`);
  const output = e.output === undefined ? "text" : e.output;
  if (output !== "text" && output !== "json") throw new Error(`agents.json: "${name}".output must be "text" or "json"`);
  const path = (v: unknown, f: string) => {
    if (v === undefined) return undefined;
    if (typeof v !== "string" || !/^[\w.]{1,100}$/.test(v)) throw new Error(`agents.json: "${name}".${f} must be a field path like "result"`);
    return v;
  };
  const args = strings(e.args, "args", name) ?? [];
  const checkedReadOnlyArgs = strings(e.readOnlyArgs, "readOnlyArgs", name) ?? [];
  if ([...args, ...checkedReadOnlyArgs].some((a) => typeof a === "string" && a.includes("{prompt}")))
    throw new Error(`agents.json: "${name}" cannot take the prompt as an argument; it gets it on standard input, or use {promptFile}`);
  const config: CustomAgentConfig = {
    name,
    command,
    args,
    output,
  };
  const readOnlyArgs = strings(e.readOnlyArgs, "readOnlyArgs", name);
  const fullAccessArgs = strings(e.fullAccessArgs, "fullAccessArgs", name);
  const versionArgs = strings(e.versionArgs, "versionArgs", name);
  const resumeArgs = strings(e.resumeArgs, "resumeArgs", name);
  const textPath = path(e.textPath, "textPath");
  const sessionPath = path(e.sessionPath, "sessionPath");
  return {
    ...config,
    ...(readOnlyArgs ? { readOnlyArgs } : {}),
    ...(fullAccessArgs ? { fullAccessArgs } : {}),
    ...(versionArgs ? { versionArgs } : {}),
    ...(resumeArgs ? { resumeArgs } : {}),
    ...(textPath ? { textPath } : {}),
    ...(sessionPath ? { sessionPath } : {}),
  };
}

/** Validate before touching disk; injected operations let tests exercise write failures. */
export async function saveCustomAgentsFile(
  file: string | undefined,
  entries: unknown,
  io: { writeFile: typeof writeFile; rename: typeof rename; rm: typeof rm } = { writeFile, rename, rm },
): Promise<void> {
  if (!file) throw new Error("Choose a database file or set COBBLE_AGENTS before saving custom agents");
  const existing = loadCustomAgents(file);
  if (existing.error) throw new Error(`Repair agents.json before saving: ${redactSecrets(existing.error)}`);
  if (!Array.isArray(entries)) throw new Error("agents.json needs an agents list");
  let agents: CustomAgentConfig[];
  try {
    agents = Array.from(entries, validCustomAgent);
    const names = new Set<string>();
    for (const agent of agents) {
      if (names.has(agent.name)) throw new Error(`agents.json: "${agent.name}" is listed twice`);
      names.add(agent.name);
    }
  } catch (error) {
    throw new Error(redactSecrets(error instanceof Error ? error.message : String(error)));
  }
  const contents = JSON.stringify({ agents }, null, 2) + "\n";
  if (redactSecrets(contents) !== contents) throw new Error("Remove secrets from the custom agent configuration before saving");
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await io.writeFile(temporary, contents, { encoding: "utf8", flag: "wx" });
    await io.rename(temporary, file);
  } catch (error) {
    throw new Error(redactSecrets(error instanceof Error ? error.message : String(error)));
  } finally {
    await io.rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Reads agents.json; a missing file means no custom agents. */
export function loadCustomAgents(file: string | undefined): { agents: CustomAgentConfig[]; error?: string } {
  if (!file) return { agents: [] };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { agents?: unknown };
    if (!raw || !Array.isArray(raw.agents)) return { agents: [], error: 'agents.json needs an "agents" list' };
    const agents = raw.agents.map(validCustomAgent);
    const names = new Set<string>();
    for (const a of agents) {
      if (names.has(a.name)) throw new Error(`agents.json: "${a.name}" is listed twice`);
      names.add(a.name);
    }
    return { agents };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { agents: [] };
    return { agents: [], error: redactSecrets(error instanceof Error ? error.message : String(error)) };
  }
}

function field(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((v, key) => (v && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined), value);
}
function jsonLines(stdout: string): unknown[] {
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .map((l) => {
      try {
        return JSON.parse(l) as unknown;
      } catch {
        return undefined;
      }
    })
    .filter((v) => v !== undefined);
}

/** The CLI description Cobble's adapter runs, for one agent and one run. */
export function customSpec(config: CustomAgentConfig, promptFile?: string): CliSpec {
  const fill = (args: string[], input: AdapterRunInput) =>
    args.map((a) =>
      a.replace(PLACEHOLDERS, (_, key: string) =>
        key === "promptFile" ? (promptFile ?? "") : key === "cwd" ? input.cwd : (input.resumeSessionId ?? ""),
      ),
    );
  return {
    id: "custom",
    safeArg: CUSTOM_ARG,
    command: config.command,
    versionArgs: config.versionArgs ?? ["--version"],
    args: (input) => [
      ...fill(config.args, input),
      ...(input.readOnly ? fill(config.readOnlyArgs ?? [], input) : []),
      ...(input.fullAccess ? fill(config.fullAccessArgs ?? [], input) : []),
      ...(input.resumeSessionId && config.resumeArgs ? fill(config.resumeArgs, input) : []),
    ],
    parse(stdout) {
      if (config.output !== "json") return { finalText: clipReply(stdout.trim()) };
      const events = jsonLines(stdout);
      const texts = events.map((e) => field(e, config.textPath ?? "result")).filter((t): t is string => typeof t === "string");
      const session = config.sessionPath
        ? events.map((e) => field(e, config.sessionPath!)).findLast((s): s is string => typeof s === "string")
        : undefined;
      return { finalText: clipReply(texts.join("\n").trim() || stdout.trim()), ...(session ? { sessionId: session } : {}) };
    },
  };
}

/** Whether the agent reads the prompt from a file rather than stdin. */
function promptInFile(config: CustomAgentConfig): boolean {
  return [...config.args, ...(config.readOnlyArgs ?? [])].some((a) => a.includes("{promptFile}"));
}

/**
 * The "custom" agent: runs the listed agent named by the member's model (or
 * the only listed one). Reloads agents.json when it changes.
 */
export class CustomAgentsAdapter implements AgentAdapter {
  readonly id = "custom" as const;
  constructor(
    private readonly file: () => string | undefined,
    /** The agent the custom roles use when a member names none. */
    private readonly defaultName: () => string | undefined = () => undefined,
    private readonly detectConfig: (config: CustomAgentConfig) => Promise<AgentDetection> = (config) => new CliAdapter(customSpec(config)).detect(),
  ) {}
  agents(): CustomAgentConfig[] {
    return loadCustomAgents(this.file()).agents;
  }
  private pick(model: string | undefined): CustomAgentConfig {
    const { agents, error } = loadCustomAgents(this.file());
    if (error) throw new Error(error);
    if (!agents.length) throw new Error(`No custom agents yet: list one in ${this.file() ?? "agents.json"}`);
    const wanted = model || this.defaultName();
    const chosen = wanted ? agents.find((a) => a.name === wanted) : agents.length === 1 ? agents[0] : undefined;
    if (!chosen)
      throw new Error(
        wanted
          ? `No custom agent named "${wanted}" in agents.json (listed: ${agents.map((a) => a.name).join(", ")})`
          : `Several custom agents are listed; choose one as the member's model (${agents.map((a) => a.name).join(", ")})`,
      );
    return chosen;
  }
  async detect(name?: string): Promise<AgentDetection> {
    const agents = name === undefined ? this.agents() : [this.pick(name)];
    for (const config of agents) {
      const found = await this.detectConfig(config).catch(() => undefined);
      if (name !== undefined && found) return { ...found, agent: "custom" };
      if (found?.installed) return { ...found, agent: "custom" };
    }
    return { agent: "custom", installed: false, ...(agents.length ? { error: "None of the agents in agents.json could be started" } : {}) };
  }
  async run(input: AdapterRunInput): Promise<AdapterResult> {
    const config = this.pick(input.model);
    let dir: string | undefined;
    let promptFile: string | undefined;
    if (promptInFile(config)) {
      dir = await mkdtemp(join(tmpdir(), "cobble-prompt-"));
      promptFile = join(dir, "prompt.md");
      await writeFile(promptFile, input.prompt, "utf8");
    }
    try {
      // The member's model names the agent, so it is not passed on as a model.
      const { model: _model, ...rest } = input;
      return await new CliAdapter(customSpec(config, promptFile)).run(rest);
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
