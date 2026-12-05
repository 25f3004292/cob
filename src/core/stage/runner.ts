/**
 * The local test stage: hosts the project on this PC so it can be checked
 * before anything is deployed. No AI is involved.
 *
 * - Started from the project's run command on a free port (PORT is set).
 * - Light on the PC: low process priority and a Node memory cap.
 * - Waits until the server answers, stops when asked or after 10 idle minutes.
 * - One stage at a time; anything left running is stopped on close, and a
 *   stage left behind by a crash is stopped the next time one starts.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { constants as osConstants, setPriority } from "node:os";
import { join } from "node:path";

export const STAGE_DEFAULTS = {
  memoryMb: 400,
  readyTimeoutMs: 60_000,
  idleMs: 10 * 60_000,
  logLines: 200,
};

/** The command that serves the project, read from its files. */
export function detectRunCommand(workspace: string): string | undefined {
  const pkgPath = join(workspace, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const scripts: Record<string, string> = JSON.parse(readFileSync(pkgPath, "utf8")).scripts ?? {};
      const name = ["preview", "start", "serve", "dev"].find((n) => scripts[n]);
      if (name) return `npm run ${name}`;
    } catch {
      return undefined;
    }
  }
  if (existsSync(join(workspace, "manage.py"))) return "python manage.py runserver 127.0.0.1:%PORT%";
  if (existsSync(join(workspace, "index.html"))) return "npx --yes serve -l %PORT% .";
  return undefined;
}

/** A free port on this PC. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Stops a process and everything it started. */
export function killTree(pid: number): void {
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    else process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

export interface ResourceUse {
  /** Peak memory of the whole process tree, in MB. */
  peakMemoryMb: number;
  /** CPU time used by the whole process tree, in seconds. */
  cpuSeconds: number;
  processes: number;
}

/**
 * Memory and CPU used by a process and everything it started, measured once
 * (one PowerShell or ps call), so measuring stays light.
 */
export function measureProcessTree(pid: number): ResourceUse | null {
  try {
    if (process.platform === "win32") {
      const script =
        `$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId; ` +
        `$ids = @(${pid}); $i = 0; while ($i -lt $ids.Count) { $p = $ids[$i]; $ids += @($all | Where-Object { $_.ParentProcessId -eq $p } | ForEach-Object { $_.ProcessId }); $i++ }; ` +
        `$procs = Get-Process -Id $ids -ErrorAction SilentlyContinue; ` +
        `"{0} {1} {2}" -f (($procs | Measure-Object PeakWorkingSet64 -Sum).Sum), (($procs | ForEach-Object { $_.TotalProcessorTime.TotalSeconds } | Measure-Object -Sum).Sum), $procs.Count`;
      const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
      const [bytes, cpu, count] = r.stdout.trim().split(/\s+/).map(Number);
      if (!count) return null;
      return { peakMemoryMb: Math.round((bytes ?? 0) / 1024 / 1024), cpuSeconds: Math.round((cpu ?? 0) * 10) / 10, processes: count };
    }
    const r = spawnSync("ps", ["-A", "-o", "pid=,ppid=,rss=,time="], { encoding: "utf8", timeout: 10_000 });
    const rows = r.stdout.trim().split("\n").map((l) => l.trim().split(/\s+/));
    const ids = new Set([pid]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [p, pp] of rows) if (ids.has(Number(pp)) && !ids.has(Number(p))) (ids.add(Number(p)), (grew = true));
    }
    const mine = rows.filter(([p]) => ids.has(Number(p)));
    if (!mine.length) return null;
    const seconds = (t: string) => t.split(/[:-]/).map(Number).reduce((a, n) => a * 60 + n, 0);
    return {
      peakMemoryMb: Math.round(mine.reduce((s, r) => s + Number(r[2] ?? 0), 0) / 1024),
      cpuSeconds: mine.reduce((s, r) => s + seconds(r[3] ?? "0"), 0),
      processes: mine.length,
    };
  } catch {
    return null;
  }
}

export interface StageStartOptions {
  workspace: string;
  /** Defaults to the detected run command. `%PORT%` is replaced with the port. */
  command?: string;
  memoryMb?: number;
  readyTimeoutMs?: number;
  idleMs?: number;
  /** The path polled until the server answers. */
  readyPath?: string;
  env?: Record<string, string>;
}

export interface StageInfo {
  port: number;
  url: string;
  pid: number;
  command: string;
  memoryMb: number;
  lowPriority: boolean;
  startedAt: string;
}

type StopReason = "done" | "idle" | "failed" | "closed";

export class StageRunner {
  private child: ChildProcess | null = null;
  private info: StageInfo | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private idleMs = STAGE_DEFAULTS.idleMs;
  private log: string[] = [];
  private starting = false;
  private pidFile: string | null = null;
  lastStop: StopReason | null = null;

  /** @param stateDir where the PID of a running stage is kept, to stop it after a crash. */
  constructor(private readonly stateDir?: string, private readonly onStop?: (reason: StopReason) => void) {}

  get running(): StageInfo | null {
    return this.info;
  }

  logTail(lines = 40): string {
    return this.log.slice(-lines).join("\n");
  }

  /** Stops a stage a crashed Cobble left running. */
  stopLeftover(): boolean {
    if (!this.stateDir) return false;
    const file = join(this.stateDir, "stage.pid");
    if (!existsSync(file)) return false;
    const pid = Number(readFileSync(file, "utf8").trim());
    rmSync(file, { force: true });
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    killTree(pid);
    return true;
  }

  async start(options: StageStartOptions): Promise<StageInfo> {
    if (this.info || this.starting) throw new Error("A stage is already running. Only one stage runs at a time.");
    this.starting = true;
    try {
      this.stopLeftover();
      const base = options.command ?? detectRunCommand(options.workspace);
      if (!base) throw new Error("No way to run this project was found. Add a start or preview script.");
      const port = await freePort();
      const memoryMb = options.memoryMb ?? STAGE_DEFAULTS.memoryMb;
      const command = base.replace(/%PORT%/g, String(port));
      const nodeOptions = [process.env.NODE_OPTIONS ?? "", `--max-old-space-size=${memoryMb}`].join(" ").trim();
      // Started at low priority so everything the command starts inherits it.
      const lowCommand = process.platform === "win32" ? `start "" /B /BELOWNORMAL /WAIT ${command}` : `nice -n 10 ${command}`;
      const child = spawn(lowCommand, {
        cwd: options.workspace,
        shell: true,
        detached: process.platform !== "win32",
        windowsHide: true,
        env: { ...process.env, ...options.env, PORT: String(port), HOST: "127.0.0.1", NODE_OPTIONS: nodeOptions, BROWSER: "none" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (!child.pid) throw new Error(`The stage could not start: ${command}`);
      let lowPriority = false;
      try {
        setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
        lowPriority = true;
      } catch {
        // not allowed here; the memory cap still applies
      }
      this.log = [];
      const keep = (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split(/\r?\n/)) if (line.trim()) this.log.push(line);
        if (this.log.length > STAGE_DEFAULTS.logLines) this.log.splice(0, this.log.length - STAGE_DEFAULTS.logLines);
      };
      child.stdout?.on("data", keep);
      child.stderr?.on("data", keep);
      this.child = child;
      if (this.stateDir) {
        mkdirSync(this.stateDir, { recursive: true });
        this.pidFile = join(this.stateDir, "stage.pid");
        writeFileSync(this.pidFile, String(child.pid));
      }
      const url = `http://127.0.0.1:${port}`;
      this.info = { port, url, pid: child.pid, command, memoryMb, lowPriority, startedAt: new Date().toISOString() };
      child.once("exit", () => {
        if (this.child === child) this.finish("failed", false);
      });
      await this.waitReady(url + (options.readyPath ?? "/"), options.readyTimeoutMs ?? STAGE_DEFAULTS.readyTimeoutMs, child);
      this.idleMs = options.idleMs ?? STAGE_DEFAULTS.idleMs;
      this.touch();
      return this.info;
    } catch (error) {
      if (this.child) this.finish("failed", true);
      throw error;
    } finally {
      this.starting = false;
    }
  }

  private async waitReady(url: string, timeoutMs: number, child: ChildProcess): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (child.exitCode !== null || this.child !== child)
        throw new Error(`The project stopped before it answered.\n${this.logTail(15)}`);
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
        await response.body?.cancel();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    throw new Error(`The project did not answer within ${Math.round(timeoutMs / 1000)} seconds.\n${this.logTail(15)}`);
  }

  /** Marks the stage as in use; it stops after the idle time with no use. */
  touch(): void {
    if (!this.info) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.finish("idle", true), this.idleMs);
    this.idleTimer.unref();
  }

  /** Stops the stage when the checks are done. */
  stop(reason: StopReason = "done"): void {
    if (this.child) this.finish(reason, true);
  }

  private finish(reason: StopReason, kill: boolean): void {
    const child = this.child;
    this.child = null;
    this.info = null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (kill && child?.pid && child.exitCode === null) killTree(child.pid);
    if (this.pidFile) rmSync(this.pidFile, { force: true });
    this.pidFile = null;
    this.lastStop = reason;
    this.onStop?.(reason);
  }
}
