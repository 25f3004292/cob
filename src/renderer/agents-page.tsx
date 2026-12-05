import React, { useEffect, useState } from "react";
import {
  agentsApi,
  AgentsPageModel,
  type AgentForm,
} from "./agents-page-model";

export function AgentsPage({
  api,
  model: supplied,
}: {
  api?: unknown;
  model?: AgentsPageModel;
}) {
  const [, refresh] = useState(0);
  const [model] = useState(
    () =>
      supplied ??
      new AgentsPageModel(agentsApi(api), () => refresh((n) => n + 1)),
  );
  useEffect(() => {
    void model.load();
  }, [model]);
  const field = (key: keyof AgentForm, label: string, multiline = false) => (
    <label>
      {label}
      {multiline ? (
        <textarea
          value={model.form?.[key] ?? ""}
          onChange={(e) => model.update(key, e.target.value)}
        />
      ) : (
        <input
          required={key === "name" || key === "command"}
          value={model.form?.[key] ?? ""}
          onChange={(e) => model.update(key, e.target.value)}
        />
      )}
    </label>
  );
  return (
    <section className="panel agents-settings" aria-label="Agents settings">
      <h2>Agents</h2>
      {!model.api ? (
        <p>
          This desktop build does not support agent settings. Update Cobble to
          manage custom agents.
        </p>
      ) : (
        <>
          <p>
            Custom command-line agents from{" "}
            <code>{model.state.file || "agents.json"}</code>
          </p>
          {model.state.error && (
            <p role="alert">
              {model.state.error} Repair the file before saving changes.
            </p>
          )}
          {model.error && <p role="alert">{model.error}</p>}
          {!model.loaded && !model.error && <p>Loading agents...</p>}
          {model.loaded &&
            !model.state.error &&
            !model.error &&
            model.state.agents.length === 0 && (
              <p>No custom agents saved yet.</p>
            )}
          <fieldset disabled={model.pending}>
            <button
              type="button"
              disabled={!!model.form || !!model.state.error || !model.loaded}
              onClick={() => model.edit()}
            >
              Add agent
            </button>
            <ul className="agents-settings-list">
              {model.state.agents.map((agent, index) => (
                <li key={agent.name}>
                  <h3>{agent.name}</h3>
                  <dl>
                    {Object.entries(agent)
                      .filter(([key]) => key !== "name")
                      .map(([key, value]) => (
                        <React.Fragment key={key}>
                          <dt>
                            {(
                              {
                                command: "Command",
                                args: "Arguments",
                                readOnlyArgs: "Read-only arguments",
                                output: "Output",
                                textPath: "Text field",
                                fullAccessArgs: "Full access arguments",
                                versionArgs: "Version arguments",
                                sessionPath: "Session field",
                                resumeArgs: "Resume arguments",
                              } as Record<string, string>
                            )[key] ?? key}
                          </dt>
                          <dd>
                            <pre>
                              {Array.isArray(value)
                                ? value.join("\n")
                                : String(value)}
                            </pre>
                          </dd>
                        </React.Fragment>
                      ))}
                  </dl>
                  <div role="group" aria-label={`${agent.name} actions`}>
                    <button
                      type="button"
                      disabled={!!model.form}
                      onClick={() => model.edit(index)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      disabled={!!model.form}
                      onClick={() => void model.remove(index)}
                    >
                      Remove
                    </button>
                    <button
                      type="button"
                      disabled={!!model.form}
                      onClick={() => void model.test(agent.name)}
                    >
                      Test
                    </button>
                  </div>
                  {model.results[agent.name] && (
                    <p role="status">
                      {agent.name}: {model.results[agent.name]}
                    </p>
                  )}
                </li>
              ))}
            </ul>
            {model.form && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void model.save();
                }}
              >
                <h3>
                  {model.editing === undefined ? "Add agent" : "Edit agent"}
                </h3>
                {field("name", "Name")}
                {field("command", "Command")}
                <p className="small">
                  Enter one argument per line. Spaces stay inside each argument;
                  do not add shell quotes. An empty field means no arguments. Otherwise,
                  every line is an argument, including blank lines at the start,
                  middle or end. Unchanged fields keep their saved arguments.
                </p>
                {field("args", "Arguments", true)}
                {field("readOnlyArgs", "Read-only arguments", true)}
                <label>
                  Output
                  <select
                    value={model.form.output}
                    onChange={(e) => model.update("output", e.target.value)}
                  >
                    <option value="text">text</option>
                    <option value="json">json</option>
                  </select>
                </label>
                {field("textPath", "Text field")}
                {model.formError && <p role="alert">{model.formError}</p>}
                <button type="submit">Save</button>
                <button type="button" onClick={() => model.cancel()}>
                  Cancel
                </button>
              </form>
            )}
          </fieldset>
          {model.pending && <p role="status">Working...</p>}
        </>
      )}
    </section>
  );
}
