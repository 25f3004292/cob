/**
 * Run and ship: per-project run settings (run, build, test), detected from
 * the project and editable, and deploy targets (Vercel, Netlify, Firebase
 * Hosting, a Docker build), each through the user's own signed-in CLI.
 * Cobble never types secrets: it says which variables a target needs and
 * checks the CLI's own login. Preview deploys run freely; production needs
 * the user's approval and a passing local stage for that commit.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface RunSettings {
  run?: string;
  build?: string;
  test?: string;
  /** Where the build writes the site (for static hosts). */
  output?: string;
  kind: "node" | "vite" | "python" | "unknown";
}

/** Run settings worked out from the project's files. */
export function detectRunSettings(workspace: string): RunSettings {
  const pkgPath = join(workspace, "package.json");
  if (existsSync(pkgPath)) {
    let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
    try {
      pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    } catch {
      /* unreadable */
    }
    const scripts = pkg.scripts ?? {};
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const vite = !!deps.vite || /\bvite\b/.test(Object.values(scripts).join(" "));
    return {
      kind: vite ? "vite" : "node",
      ...(scripts.dev ? { run: "npm run dev" } : scripts.start ? { run: "npm start" } : {}),
      ...(scripts.build ? { build: "npm run build" } : {}),
      ...(scripts.test ? { test: "npm test" } : {}),
      output: vite ? "dist" : existsSync(join(workspace, "public")) ? "public" : "build",
    };
  }
  const python = ["pyproject.toml", "requirements.txt", "setup.py", "manage.py"].some((f) => existsSync(join(workspace, f)));
  if (python) {
    const entry = existsSync(join(workspace, "manage.py"))
      ? "python manage.py runserver"
      : ["app.py", "main.py", "server.py"].map((f) => existsSync(join(workspace, f)) && `python ${f}`).find(Boolean) || undefined;
    return { kind: "python", ...(entry ? { run: entry } : {}), test: "python -m pytest -q" };
  }
  return { kind: "unknown" };
}

export type DeployTarget = "vercel" | "netlify" | "firebase" | "docker";
export type DeployMode = "preview" | "production";
export const DEPLOY_TARGETS: readonly DeployTarget[] = ["vercel", "netlify", "firebase", "docker"];

export interface TargetInfo {
  target: DeployTarget;
  name: string;
  /** The CLI command that says whether the user is signed in. */
  loginCheck: string[];
  /** Variables the target can use instead of a CLI login (never typed by Cobble). */
  variables: string[];
  rollback: boolean;
}

export const TARGETS: Record<DeployTarget, TargetInfo> = {
  vercel: { target: "vercel", name: "Vercel", loginCheck: ["npx", "--yes", "vercel", "whoami"], variables: ["VERCEL_TOKEN (only without vercel login)", "VERCEL_ORG_ID and VERCEL_PROJECT_ID (for a linked project in CI)"], rollback: true },
  netlify: { target: "netlify", name: "Netlify", loginCheck: ["npx", "--yes", "netlify", "status"], variables: ["NETLIFY_AUTH_TOKEN (only without netlify login)", "NETLIFY_SITE_ID (or run netlify link once)"], rollback: true },
  firebase: { target: "firebase", name: "Firebase Hosting", loginCheck: ["npx", "--yes", "firebase-tools", "login:list"], variables: ["FIREBASE_TOKEN is deprecated: use firebase login"], rollback: true },
  docker: { target: "docker", name: "Docker image", loginCheck: ["docker", "info"], variables: [], rollback: true },
};

/** The command a deploy runs, through the user's own CLI. */
export function deployCommand(target: DeployTarget, mode: DeployMode, opts: { output?: string; commit: string; image?: string }): string {
  const short = opts.commit.slice(0, 7) || "local";
  const dir = opts.output ?? "dist";
  switch (target) {
    case "vercel":
      return mode === "production" ? "npx --yes vercel deploy --prod --yes" : "npx --yes vercel deploy --yes";
    case "netlify":
      return mode === "production" ? `npx --yes netlify deploy --prod --dir ${dir} --json` : `npx --yes netlify deploy --dir ${dir} --json`;
    case "firebase":
      return mode === "production" ? "npx --yes firebase-tools deploy --only hosting" : `npx --yes firebase-tools hosting:channel:deploy preview-${short} --expires 7d`;
    case "docker": {
      const image = (opts.image ?? "app").toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
      return mode === "production" ? `docker build -t ${image}:${short} -t ${image}:latest .` : `docker build -t ${image}:${short} .`;
    }
  }
}

/** The address a deploy reports, from the CLI's output. */
export function deployUrl(target: DeployTarget, output: string): string | undefined {
  const clean = output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
  if (target === "netlify") {
    try {
      const json = JSON.parse(clean.slice(clean.indexOf("{"), clean.lastIndexOf("}") + 1)) as { deploy_url?: string; url?: string };
      if (json.deploy_url || json.url) return json.deploy_url ?? json.url;
    } catch {
      /* not JSON */
    }
  }
  if (target === "docker") {
    const m = /naming to ([^\s]+:[\w.-]+)|Successfully tagged ([^\s]+)/i.exec(clean);
    return m ? `docker://${(m[1] ?? m[2])!.replace(/^docker\.io\/library\//, "")}` : undefined;
  }
  const patterns: Record<Exclude<DeployTarget, "docker">, RegExp> = {
    vercel: /https:\/\/[\w.-]+\.vercel\.app\b/i,
    netlify: /https:\/\/[\w-]+(?:--[\w-]+)?\.netlify\.app\b/i,
    firebase: /https:\/\/[\w.-]+\.(?:web\.app|firebaseapp\.com)\b/i,
  };
  return patterns[target].exec(clean)?.[0];
}

export interface DeployRecord {
  id: string;
  target: DeployTarget;
  mode: DeployMode;
  command: string;
  commit: string;
  status: "running" | "succeeded" | "failed" | "refused";
  url?: string;
  /** Host id used to roll back (Netlify deploy id, Firebase channel, Docker tag). */
  ref?: string;
  at: string;
  detail?: string;
}

/** The command that puts the previous successful production version back, where the host can. */
export function rollbackCommand(target: DeployTarget, previous: DeployRecord | undefined, opts: { image?: string } = {}): string | null {
  if (!previous || previous.status !== "succeeded" || previous.mode !== "production") return null;
  switch (target) {
    case "vercel":
      return previous.url ? `npx --yes vercel rollback ${previous.url} --yes` : null;
    case "netlify":
      return previous.ref ? `npx --yes netlify api restoreSiteDeploy --data "{\\"deploy_id\\":\\"${previous.ref}\\"}"` : null;
    case "firebase":
      return previous.ref ? `npx --yes firebase-tools hosting:clone ${previous.ref} live` : null;
    case "docker": {
      const image = (opts.image ?? "app").toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
      return `docker tag ${image}:${previous.commit.slice(0, 7)} ${image}:latest`;
    }
  }
}

/** The last deploy of each target, newest first per target. */
export function lastDeploys(records: readonly DeployRecord[]): Partial<Record<DeployTarget, DeployRecord>> {
  const out: Partial<Record<DeployTarget, DeployRecord>> = {};
  for (const r of records) if (!out[r.target]) out[r.target] = r;
  return out;
}
