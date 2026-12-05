import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { deployCommand, deployUrl, detectRunSettings, rollbackCommand, type DeployRecord } from "../src/core/run-ship";
import { recordStageResult } from "../src/core/stage/gate";
import { RunPanelView } from "../src/renderer/run-panel";
import { CobbleService } from "../src/core/service";

test("run settings are detected for Node, Vite and Python projects", () => {
  const root = mkdtempSync(join(tmpdir(), "cobble-run-"));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { start: "node s.js", build: "tsc", test: "node --test" } }));
    assert.deepEqual(detectRunSettings(root), { kind: "node", run: "npm start", build: "npm run build", test: "npm test", output: "build" });
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { dev: "vite", build: "vite build" }, devDependencies: { vite: "5" } }));
    assert.deepEqual(detectRunSettings(root), { kind: "vite", run: "npm run dev", build: "npm run build", output: "dist" });
    rmSync(join(root, "package.json"));
    writeFileSync(join(root, "requirements.txt"), "flask\n");
    writeFileSync(join(root, "app.py"), "");
    assert.deepEqual(detectRunSettings(root), { kind: "python", run: "python app.py", test: "python -m pytest -q" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("each target has its CLI command, its address read from output, and a rollback command", () => {
  assert.equal(deployCommand("vercel", "preview", { commit: "abcdef123" }), "npx --yes vercel deploy --yes");
  assert.equal(deployCommand("vercel", "production", { commit: "abcdef123" }), "npx --yes vercel deploy --prod --yes");
  assert.equal(deployCommand("netlify", "preview", { commit: "abc", output: "dist" }), "npx --yes netlify deploy --dir dist --json");
  assert.equal(deployCommand("firebase", "preview", { commit: "abcdef123" }), "npx --yes firebase-tools hosting:channel:deploy preview-abcdef1 --expires 7d");
  assert.equal(deployCommand("docker", "production", { commit: "abcdef123", image: "My Shop" }), "docker build -t my-shop:abcdef1 -t my-shop:latest .");
  assert.equal(deployUrl("vercel", "Inspect: https://vercel.com/x\nPreview: https://shop-abc123.vercel.app [2s]"), "https://shop-abc123.vercel.app");
  assert.equal(deployUrl("netlify", 'Deploying...\n{"site_id":"s","deploy_id":"d1","deploy_url":"https://d1--shop.netlify.app"}'), "https://d1--shop.netlify.app");
  assert.equal(deployUrl("firebase", "Channel URL (shop): https://shop--preview-abc-xyz.web.app [expires 2026-12-08]"), "https://shop--preview-abc-xyz.web.app");
  const prev = (over: Partial<DeployRecord>): DeployRecord => ({ id: "1", target: "vercel", mode: "production", command: "", commit: "1234567abc", status: "succeeded", at: "", ...over });
  assert.equal(rollbackCommand("vercel", prev({ url: "https://shop-old.vercel.app" })), "npx --yes vercel rollback https://shop-old.vercel.app --yes");
  assert.equal(rollbackCommand("netlify", prev({ target: "netlify", ref: "d0" })), 'npx --yes netlify api restoreSiteDeploy --data "{\\"deploy_id\\":\\"d0\\"}"');
  assert.equal(rollbackCommand("docker", prev({ target: "docker" }), { image: "shop" }), "docker tag shop:1234567 shop:latest");
  assert.equal(rollbackCommand("vercel", prev({ status: "failed" })), null, "only a version that worked");
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "cobble-ship-"));
  execFileSync("git", ["init", "-q", root]);
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { dev: "vite", build: "vite build" }, devDependencies: { vite: "5" } }));
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "."], { cwd: root });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: root });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const service = new CobbleService(join(root, ".c.sqlite"), undefined, { teamWorktreeRoot: join(root, ".trees"), teamAdapters: {} });
  service.store.saveProfile("Owner", "");
  const team = service.store.createTeam("Shop", "Plan", root);
  service.store.set("activeTeamId", team.id);
  const ran: string[] = [];
  service.shipRunner = async (command) => (ran.push(command), { code: 0, output: command.includes("vercel rollback") ? "Rolled back" : `Production: https://shop-${ran.length}.vercel.app` });
  return { root, service, team, commit, ran };
}

test("a preview deploy runs freely and reports its address; production is refused without approval or a passing stage", async () => {
  const { root, service, team, commit, ran } = setup();
  try {
    const preview = await service.deploy("vercel", "preview");
    assert.equal(preview.status, "succeeded");
    assert.equal(preview.command, "npx --yes vercel deploy --yes");
    assert.equal(preview.url, "https://shop-1.vercel.app");
    assert.match(service.teamStore.projectChatMessages(team.id).at(-1)!.text, /^Deployed to Vercel \(preview\): https:\/\/shop-1\.vercel\.app$/);

    const unapproved = await service.deploy("vercel", "production");
    assert.equal(unapproved.status, "refused");
    assert.match(unapproved.detail!, /needs your approval/);
    const noStage = await service.deploy("vercel", "production", { approved: true });
    assert.equal(noStage.status, "refused", "the local stage has not passed for this commit");
    assert.match(noStage.detail!, /local stage has not run/);
    assert.equal(ran.length, 1, "nothing ran for the refused deploys");

    recordStageResult(service.store.db, { teamId: team.id, commit, passed: true, failures: [] });
    const first = await service.deploy("vercel", "production", { approved: true });
    const second = await service.deploy("vercel", "production", { approved: true });
    assert.deepEqual([first.status, second.status], ["succeeded", "succeeded"]);
    await assert.rejects(service.rollback("vercel"), /needs your approval/);
    const back = await service.rollback("vercel", { approved: true });
    assert.equal(back.status, "succeeded");
    assert.equal(ran.at(-1), `npx --yes vercel rollback ${first.url} --yes`, "back to the version before the last");

    const targets = service.deployTargets(false);
    assert.equal(targets.find((t) => t.target === "vercel")!.last!.status, "succeeded");
    assert.deepEqual(service.saveRunSettings({ run: "npm run preview" }).run, "npm run preview");
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Run panel renders the settings and the last deploys", () => {
  const html = renderToStaticMarkup(
    React.createElement(RunPanelView, {
      settings: { kind: "vite", run: "npm run dev", build: "npm run build", output: "dist" },
      targets: [
        { target: "vercel", name: "Vercel", variables: ["VERCEL_TOKEN"], signedIn: true, last: { id: "1", target: "vercel", mode: "production", command: "", commit: "abc", status: "succeeded", url: "https://shop.vercel.app", at: "2026-12-01T10:00:00Z" } },
        { target: "docker", name: "Docker image", variables: [], last: { id: "2", target: "docker", mode: "preview", command: "", commit: "abc", status: "failed", detail: "docker is not running", at: "2026-12-01T10:00:00Z" } },
      ],
      onSave: () => undefined,
      onDeploy: () => undefined,
      onRollback: () => undefined,
      onCheck: () => undefined,
    }),
  );
  assert.match(html, /aria-label="run command" value="npm run dev"/);
  assert.match(html, /Detected: vite/);
  assert.match(html, /<td title="Uses: VERCEL_TOKEN">Vercel<\/td><td>Yes<\/td><td>production · succeeded · .* · <span class="run-url">https:\/\/shop\.vercel\.app<\/span>/);
  assert.match(html, /preview · failed .*<div class="run-detail">docker is not running<\/div>/);
  for (const label of ["Preview deploy", "Production…", "Roll back", "Check sign-ins"]) assert.match(html, new RegExp(`>${label}</button>`));
});
