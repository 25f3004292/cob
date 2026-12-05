import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentsPage } from "../src/renderer/agents-page";
import {
  AgentsPageModel,
  agentsApi,
  type AgentsApi,
} from "../src/renderer/agents-page-model";

import type { CustomAgentsPageState } from "../src/shared/types";

const render = (model: AgentsPageModel) =>
  renderToStaticMarkup(React.createElement(AgentsPage, { model }));
function fixture() {
  let state: CustomAgentsPageState = {
    file: "C:/Cobble/agents.json",
    agents: [
      {
        name: "helper",
        command: "helper-cli",
        args: ["a path with spaces", "--flag"],
        readOnlyArgs: ["read only"],
        output: "json",
        textPath: "result",
        fullAccessArgs: ["--allow"],
        versionArgs: ["version"],
        sessionPath: "session.id",
        resumeArgs: ["resume", "{session}"],
      },
    ],
  };
  let failure = "";
  let release: (() => void) | undefined;
  let hold = false;
  const tested: string[] = [];
  const api: AgentsApi = {
    customAgents: async () => state,
    saveCustomAgents: async (agents) => {
      if (hold)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      if (failure) throw new Error(failure);
      state = { ...state, agents };
      return state;
    },
    testCustomAgent: async (name) => {
      tested.push(name);
      return {
        agent: "custom",
        installed: true,
        version: "1.2",
        error: "Detection detail",
      };
    },
  };
  return {
    model: new AgentsPageModel(api),
    tested,
    fail: (text: string) => {
      failure = text;
    },
    hold: () => {
      hold = true;
    },
    release: () => release?.(),
  };
}

test("Settings lists saved fields, supports edits and keeps spaces and advanced fields", async () => {
  const { model } = fixture();
  await model.load();
  const original = model.state.agents[0];
  assert.match(render(model), /C:\/Cobble\/agents.json/);
  assert.match(render(model), /session.id/);
  model.edit(0);
  model.update("command", "new-helper");
  assert.match(render(model), /Edit agent/);
  assert.match(render(model), /one argument per line/);
  await model.save();
  assert.equal(model.form, undefined);
  assert.deepEqual(model.state.agents[0], {
    ...original,
    command: "new-helper",
  });
});

test("failed validation is displayed beside the retained form and never changes the list", async () => {
  const f = fixture();
  await f.model.load();
  f.model.edit(0);
  f.model.update("name", "INVALID");
  f.fail("agents.json: name must be lower case <letters>");
  await f.model.save();
  assert.equal(f.model.state.agents[0].name, "helper");
  assert.equal(f.model.form?.name, "INVALID");
  const html = render(f.model);
  assert.match(html, /role="alert"/);
  assert.match(html, /lower case &lt;letters&gt;/);
  assert.match(html, /value="INVALID"/);
  f.fail("");
  await f.model.save();
  assert.equal(f.model.state.agents[0].name, "INVALID");
});

test("add, cancel and remove update only after successful saves and block pending edits", async () => {
  const f = fixture();
  await f.model.load();
  f.model.edit();
  f.model.update("name", "second");
  f.model.update("command", "second-cli");
  f.model.update("args", "a b\r\n--option\n");
  f.hold();
  const saving = f.model.save();
  assert.equal(f.model.pending, true);
  assert.equal(f.model.state.agents.length, 1);
  assert.match(render(f.model), /<fieldset disabled=""/);
  f.model.cancel();
  assert.ok(f.model.form);
  f.release();
  await saving;
  assert.deepEqual(f.model.state.agents[1].args, ["a b", "--option", ""]);
  f.model.edit();
  f.model.cancel();
  assert.equal(f.model.form, undefined);
  // A separate immediate API lets removal finish without a held save.
  const model = new AgentsPageModel({
    customAgents: async () => f.model.state,
    saveCustomAgents: async (agents) => ({ file: "agents.json", agents }),
    testCustomAgent: f.model.api!.testCustomAgent,
  });
  await model.load();
  await model.remove(1);
  await model.remove(0);
  assert.match(render(model), /No custom agents saved yet/);
});

test("remove failures retain the saved row, and Test reports only the selected row", async () => {
  const f = fixture();
  await f.model.load();
  f.fail("File could not be written");
  await f.model.remove(0);
  assert.equal(f.model.state.agents.length, 1);
  assert.match(render(f.model), /File could not be written/);
  await f.model.test("helper");
  assert.deepEqual(f.tested, ["helper"]);
  assert.match(render(f.model), /helper: Installed - 1.2 - Detection detail/);
  f.model.api!.testCustomAgent = async () => {
    throw new Error("Program unavailable");
  };
  await f.model.test("helper");
  assert.match(render(f.model), /helper: Program unavailable/);
});

test("malformed files, load failures and older desktop builds have readable states", async () => {
  assert.equal(agentsApi({ customAgents: () => [] }), undefined);
  assert.match(render(new AgentsPageModel()), /Update Cobble/);
  const api: AgentsApi = {
    customAgents: async () => ({
      file: "agents.json",
      agents: [],
      error: "Invalid JSON at line 2",
    }),
    saveCustomAgents: async () => {
      throw new Error("unused");
    },
    testCustomAgent: async () => {
      throw new Error("unused");
    },
  };
  const model = new AgentsPageModel(api);
  await model.load();
  assert.match(render(model), /Invalid JSON at line 2/);
  assert.match(render(model), /Repair the file/);
  assert.doesNotMatch(render(model), /No custom agents saved yet/);
  api.customAgents = async () => {
    throw new Error("Cannot read agents.json");
  };
  await model.load();
  assert.match(render(model), /Cannot read agents.json/);
});


test("unrelated edits preserve empty arguments, optional absence and advanced fields", async () => {
  const arrays = [[], [""], ["", "first", "", "last", ""], ["", ""]];
  for (const args of arrays) {
    for (const readOnlyArgs of [undefined, ...arrays]) {
      const { model } = fixture();
      await model.load();
      const original = { ...model.state.agents[0], args };
      delete original.readOnlyArgs;
      if (readOnlyArgs !== undefined) original.readOnlyArgs = readOnlyArgs;
      model.state.agents = [original];
      model.edit(0);
      model.update("command", "changed-command");
      await model.save();
      assert.deepEqual(model.state.agents[0], { ...original, command: "changed-command" });
      assert.equal(Object.hasOwn(model.state.agents[0], "readOnlyArgs"), readOnlyArgs !== undefined);
    }
  }
});

test("edited argument fields retain every line, while an empty field clears arguments", async () => {
  const { model } = fixture();
  await model.load();
  model.edit(0);
  model.update("args", "\npath with spaces\r\n\nlast\n");
  model.update("readOnlyArgs", "\n\n");
  assert.match(render(model), /every line is an argument, including blank lines/);
  await model.save();
  assert.deepEqual(model.state.agents[0].args, ["", "path with spaces", "", "last", ""]);
  assert.deepEqual(model.state.agents[0].readOnlyArgs, ["", "", ""]);
  model.edit(0);
  model.update("args", "");
  model.update("readOnlyArgs", "");
  await model.save();
  assert.deepEqual(model.state.agents[0].args, []);
  assert.deepEqual(model.state.agents[0].readOnlyArgs, []);
});

test("loading and working states use readable punctuation", () => {
  const { model } = fixture();
  model.pending = true;
  assert.match(render(model), /Loading agents\.\.\./);
  assert.match(render(model), /Working\.\.\./);
});
