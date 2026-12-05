import type {
  CustomAgentConfig,
  CustomAgentsPageState,
  DesktopApi,
} from "../shared/types";

export type AgentsApi = Required<
  Pick<DesktopApi, "customAgents" | "saveCustomAgents" | "testCustomAgent">
>;
export const agentsApiMethods = [
  "customAgents",
  "saveCustomAgents",
  "testCustomAgent",
] as const;
export function agentsApi(value: unknown): AgentsApi | undefined {
  if (!value || typeof value !== "object") return;
  const candidate = value as Record<string, unknown>;
  if (agentsApiMethods.every((key) => typeof candidate[key] === "function"))
    return value as AgentsApi;
}
export interface AgentForm {
  name: string;
  command: string;
  args: string;
  readOnlyArgs: string;
  output: "text" | "json";
  textPath: string;
}
const message = (error: unknown) =>
  String(error instanceof Error ? error.message : error).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/,
    "",
  );
export function agentForm(agent?: CustomAgentConfig): AgentForm {
  return {
    name: agent?.name ?? "",
    command: agent?.command ?? "",
    args: agent?.args.join("\n") ?? "",
    readOnlyArgs: agent?.readOnlyArgs?.join("\n") ?? "",
    output: agent?.output ?? "text",
    textPath: agent?.textPath ?? "",
  };
}
const lines = (text: string) => text === "" ? [] : text.split(/\r?\n/);
export function formAgent(
  form: AgentForm,
  original?: CustomAgentConfig,
): CustomAgentConfig {
  const initial = agentForm(original);
  const agent = {
    ...original,
    name: form.name,
    command: form.command,
    args:
      original && form.args === initial.args
        ? original.args
        : lines(form.args),
    ...(original && form.readOnlyArgs === initial.readOnlyArgs
      ? {}
      : { readOnlyArgs: lines(form.readOnlyArgs) }),
    output: form.output,
    textPath: form.textPath || undefined,
  };
  return agent;
}
export class AgentsPageModel {
  state: CustomAgentsPageState = { file: "", agents: [] };
  loaded = false;
  pending = false;
  error = "";
  formError = "";
  form?: AgentForm;
  editing?: number;
  results: Record<string, string> = {};
  constructor(
    readonly api?: AgentsApi,
    private readonly changed: () => void = () => {},
  ) {}
  async load() {
    if (!this.api || this.pending) return;
    this.pending = true;
    this.changed();
    try {
      this.state = await this.api.customAgents();
      this.error = "";
    } catch (error) {
      this.error = message(error);
    } finally {
      this.loaded = true;
      this.pending = false;
      this.changed();
    }
  }
  edit(index?: number) {
    if (this.pending) return;
    this.editing = index;
    this.form = agentForm(
      index === undefined ? undefined : this.state.agents[index],
    );
    this.formError = "";
    this.changed();
  }
  cancel() {
    if (!this.pending) {
      this.form = undefined;
      this.formError = "";
      this.changed();
    }
  }
  update(field: keyof AgentForm, value: string) {
    if (!this.form || this.pending) return;
    this.form = { ...this.form, [field]: value };
    this.changed();
  }
  async save() {
    if (!this.form || !this.api || this.pending) return;
    const next = this.state.agents.slice();
    const agent = formAgent(
      this.form,
      this.editing === undefined ? undefined : next[this.editing],
    );
    if (this.editing === undefined) next.push(agent);
    else next[this.editing] = agent;
    await this.persist(next, true);
  }
  async remove(index: number) {
    if (this.form) return;
    await this.persist(
      this.state.agents.filter((_, i) => i !== index),
      false,
    );
  }
  private async persist(agents: CustomAgentConfig[], form: boolean) {
    if (!this.api || this.pending) return;
    this.pending = true;
    this.formError = "";
    this.error = "";
    this.changed();
    try {
      const saved = await this.api.saveCustomAgents(agents);
      if (saved.error) throw new Error(saved.error);
      this.state = saved;
      this.results = {};
      if (form) this.form = undefined;
    } catch (error) {
      if (form) this.formError = message(error);
      else this.error = message(error);
    } finally {
      this.pending = false;
      this.changed();
    }
  }
  async test(name: string) {
    if (!this.api || this.pending || this.form) return;
    this.pending = true;
    this.changed();
    try {
      const result = await this.api.testCustomAgent(name);
      this.results[name] = [
        result.installed ? "Installed" : "Not installed",
        result.version,
        result.error,
      ]
        .filter(Boolean)
        .join(" - ");
    } catch (error) {
      this.results[name] = message(error);
    } finally {
      this.pending = false;
      this.changed();
    }
  }
}
