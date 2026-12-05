import { spawn } from "node:child_process";
import { readdir, readFile, stat, mkdtemp, rm } from "node:fs/promises";
import { join, relative, resolve, dirname, basename } from "node:path";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { cleanText } from "../team/clean-data";
import {
  validatePerfReport,
  type PerfReport,
  type PerfMetric,
} from "./perf-contract";

export interface ProcessRequest {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}
export interface ProcessResult {
  output: string;
  elapsedMs: number;
}
export interface CollectorDependencies {
  run(request: ProcessRequest): Promise<ProcessResult>;
  files(path: string): Promise<string[]>;
  size(path: string): Promise<number>;
  read(path: string): Promise<string>;
  temporary(): Promise<string>;
  remove(path: string): Promise<void>;
  now(): Date;
}

/** Bounded output and process-tree termination, including Electron helpers. */
export async function runProcess(
  request: ProcessRequest,
  lifecycle = {
    spawn,
    setTimeout,
    clearTimeout,
    platform: process.platform,
    killGroup: process.kill,
  },
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = lifecycle.spawn(request.command, request.args, {
      cwd: request.cwd,
      env: request.env,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let failure: Error | undefined;
    let killer: ReturnType<typeof spawn> | undefined;
    let terminating = false;
    let settled = false;
    const kill = () => {
      if (terminating || !child.pid) return;
      terminating = true;
      if (lifecycle.platform === "win32") {
        killer = lifecycle.spawn(
          "taskkill",
          ["/pid", String(child.pid), "/T", "/F"],
          {
            windowsHide: true,
            stdio: "ignore",
            timeout: 5000,
          },
        );
        killer.on("error", () => child.kill("SIGKILL"));
      } else {
        try {
          lifecycle.killGroup(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    };
    const timer = lifecycle.setTimeout(() => {
      failure = new Error("Measurement process timed out");
      kill();
    }, request.timeoutMs);
    const hardStop = lifecycle.setTimeout(() => {
      failure = new Error("Measurement process did not stop after timeout");
      kill();
      child.stdout.destroy();
      child.stderr.destroy();
      child.kill("SIGKILL");
      lifecycle.clearTimeout(timer);
      lifecycle.clearTimeout(hardStop);
      killer?.kill("SIGKILL");
      settled = true;
      reject(failure);
    }, request.timeoutMs + 10_000);
    const append = (data: Buffer) => {
      if (failure) return;
      output += data.toString();
      if (Buffer.byteLength(output) > 8_000_000) {
        failure = new Error("Measurement output exceeded limit");
        output = "";
        kill();
      }
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", (error) => {
      lifecycle.clearTimeout(timer);
      lifecycle.clearTimeout(hardStop);
      kill();
      child.stdout.destroy();
      child.stderr.destroy();
      settled = true;
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      lifecycle.clearTimeout(timer);
      lifecycle.clearTimeout(hardStop);
      // Always remove owned descendants, even when the parent failed first.
      if (!killer) kill();
      const elapsedMs = performance.now() - started;
      const finish = () =>
        failure
          ? reject(failure)
          : code !== 0
            ? reject(new Error(`Measurement process exited ${code}`))
            : resolve({ output, elapsedMs });
      if (killer && killer.exitCode === null) killer.once("close", finish);
      else finish();
    });
  });
}

async function files(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true });
  return (
    await Promise.all(
      entries.map((entry) =>
        entry.isDirectory()
          ? files(join(path, entry.name))
          : entry.isFile()
            ? [join(path, entry.name)]
            : [],
      ),
    )
  ).flat();
}
export const defaultCollectorDependencies: CollectorDependencies = {
  run: runProcess,
  files,
  size: async (path) => (await stat(path)).size,
  read: (path) => readFile(path, "utf8"),
  temporary: () => mkdtemp(join(tmpdir(), "cobble-perf-")),
  remove: async (path) => {
    const target = resolve(path);
    if (
      dirname(target) !== resolve(tmpdir()) ||
      !/^cobble-perf-[\w-]+$/.test(basename(target))
    )
      throw new Error("Refusing to remove an unrecognized measurement profile");
    await rm(target, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  },
  now: () => new Date(),
};
export interface CollectPerfOptions {
  cwd?: string;
  skipTests?: boolean;
  diagnostic?: (message: string) => void;
  dependencies?: CollectorDependencies;
}

/** A test file's TAP total, emitted by the actual node:test runner. */
export function parseTestDurations(
  output: string,
  identifier: string,
): PerfMetric {
  const durations = [...output.matchAll(/^# duration_ms ([\d.]+)\s*$/gm)];
  if (durations.length !== 1 || /^(?:not ok|\s*# fail [1-9])/m.test(output))
    throw new Error("Failed or missing tests");
  const value = Number(durations[0][1]);
  if (!Number.isFinite(value) || value < 0)
    throw new Error("Invalid test duration");
  return { key: `test:${identifier}`, value, unit: "ms" };
}

export async function collectPerfReport(
  options: CollectPerfOptions = {},
): Promise<PerfReport> {
  const d = options.dependencies ?? defaultCollectorDependencies;
  const cwd = options.cwd ?? process.cwd();
  const metrics: PerfMetric[] = [];
  const diagnostic = (message: string) =>
    options.diagnostic?.(cleanText(message).slice(0, 1000));
  const attempt = async (name: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      diagnostic(
        `${name} unavailable: ${error instanceof Error ? error.message : "measurement failed"}. Build with npm run build and check local runtime/display prerequisites.`,
      );
    }
  };
  const version = String(
    JSON.parse(await d.read(join(cwd, "package.json"))).version,
  );
  let electronMajor = "unavailable";
  try {
    const installed = JSON.parse(
      await d.read(join(cwd, "node_modules/electron/package.json")),
    ).version;
    if (typeof installed === "string" && /^\d+\./.test(installed))
      electronMajor = installed.split(".")[0];
  } catch {
    // A missing installation is diagnosed by the desktop collector below.
  }
  const temporary = await d.temporary();
  // Deliberate allowlist: never inherit renderer URLs, user data paths or agent credentials.
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "Path",
    "SystemRoot",
    "WINDIR",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "LANG",
  ])
    if (process.env[key]) env[key] = process.env[key];
  Object.assign(env, {
    HOME: temporary,
    USERPROFILE: temporary,
    APPDATA: temporary,
    LOCALAPPDATA: temporary,
    TMP: temporary,
    TEMP: temporary,
    COBBLE_DATA: join(temporary, "cli.sqlite"),
  });
  const run = (
    command: string,
    args: string[],
    timeoutMs: number,
    extra = {},
  ) => d.run({ command, args, timeoutMs, cwd, env: { ...env, ...extra } });
  try {
    await attempt("CLI startup", async () => {
      await d.size(join(cwd, "dist/cli.cjs"));
      const result = await run(
        process.execPath,
        [join(cwd, "dist/cli.cjs"), "--help"],
        30_000,
      );
      metrics.push({ key: "cli.startup", value: result.elapsedMs, unit: "ms" });
    });
    await attempt("Renderer bundle", async () => {
      const assets = (await d.files(join(cwd, "dist/renderer"))).filter(
        (file) => /\.(js|css)$/.test(file),
      );
      if (!assets.length) throw new Error("No built assets");
      const sizes = await Promise.all(assets.map((file) => d.size(file)));
      metrics.push({
        key: "renderer.bundle",
        value: sizes.reduce((a, b) => a + b, 0),
        unit: "bytes",
      });
    });
    await attempt("Desktop startup and idle memory", async () => {
      await d.size(join(cwd, "dist/main/main.cjs"));
      const electron = (
        await d.read(join(cwd, "node_modules/electron/path.txt"))
      ).trim();
      const result = await run(
        join(cwd, "node_modules/electron/dist", electron),
        [cwd],
        60_000,
        {
          COBBLE_PERF_PROFILE: temporary,
          COBBLE_PERF_LAUNCHED_AT: String(Date.now()),
        },
      );
      const probes = result.output
        .split(/\r?\n/)
        .filter((line) => line.startsWith("COBBLE_DESKTOP_PERF "));
      if (probes.length !== 1)
        throw new Error("Missing desktop probe; rebuild app");
      const probe = JSON.parse(probes[0].slice(20));
      if (
        !Number.isFinite(probe.launchedAt) ||
        probe.launchedAt <= 0 ||
        !Number.isFinite(probe.readyAt) ||
        !Number.isFinite(probe.workingSetBytes) ||
        probe.workingSetBytes <= 0 ||
        probe.readyAt < probe.launchedAt
      )
        throw new Error("Invalid desktop probe");
      metrics.push(
        {
          key: "desktop.startup",
          value: probe.readyAt - probe.launchedAt,
          unit: "ms",
        },
        {
          key: "desktop.idleMemory",
          value: probe.workingSetBytes,
          unit: "bytes",
        },
      );
    });
    if (!options.skipTests)
      await attempt("Tests (failed runs are excluded)", async () => {
        const tests = (await d.files(join(cwd, "test")))
          .filter((file) => /\.test\.ts$/.test(file))
          .sort();
        if (!tests.length) throw new Error("No tests");
        const durations: PerfMetric[] = [];
        const deadline = Date.now() + 20 * 60_000;
        for (const file of tests) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error("Test measurement timed out");
          const identifier = relative(cwd, file).replace(/\\/g, "/");
          const result = await run(
            process.execPath,
            ["--import", "tsx", "--test", "--test-reporter=tap", identifier],
            Math.min(120_000, remaining),
          );
          durations.push(parseTestDurations(result.output, identifier));
        }
        metrics.push(
          ...durations.sort((a, b) => b.value - a.value).slice(0, 20),
        );
      });
  } finally {
    await d.remove(temporary);
  }
  return validatePerfReport({
    schemaVersion: 1,
    version,
    measuredAt: d.now().toISOString(),
    environment: `${process.platform}/${process.arch};node=${process.versions.node.split(".")[0]};electron=${electronMajor}`,
    metrics,
  });
}
