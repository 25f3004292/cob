/**
 * Live preview: runs the project's own dev server and finds its address from
 * what it prints. Only the project's own scripts (dev, then start) or the
 * user's saved run setting are ever run. The server is stopped when the
 * preview closes or Cobble quits; its output is kept in a bounded log.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { killTree } from "./stage/runner";

/** The command that serves the project for a preview. */
export function previewCommand(workspace: string, saved?: string | null): { command: string; from: "saved" | "dev" | "start" } | null {
  if (saved && saved.trim()) return { command: saved.trim(), from: "saved" };
  try {
    const scripts: Record<string, string> = JSON.parse(readFileSync(join(workspace, "package.json"), "utf8")).scripts ?? {};
    if (scripts.dev) return { command: "npm run dev", from: "dev" };
    if (scripts.start) return { command: "npm run start", from: "start" };
  } catch {
    /* no package.json */
  }
  return null;
}

/** The local address a dev server says it is serving on, from its output. */
export function previewAddress(output: string): { port: number; url: string } | null {
  const clean = output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
  const url = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})[^\s'"]*/i.exec(clean);
  if (url) {
    const port = Number(url[1]);
    return { port, url: `http://localhost:${port}/` };
  }
  const bare = /\b(?:localhost|127\.0\.0\.1):(\d{2,5})\b/i.exec(clean) ?? /\b(?:listening|running|started|serving|available)\b[^\n]*?\bport\s+(\d{2,5})\b/i.exec(clean) ?? /\bport\s+(\d{2,5})\b[^\n]*\b(?:listening|ready)\b/i.exec(clean);
  if (bare) {
    const port = Number(bare[1]);
    if (port > 0 && port < 65536) return { port, url: `http://localhost:${port}/` };
  }
  return null;
}

export interface PreviewStatus {
  running: boolean;
  command?: string;
  url?: string;
  log: string[];
}

export class PreviewServer {
  private child: ChildProcess | null = null;
  private log: string[] = [];
  private address: { port: number; url: string } | null = null;
  private command?: string;
  private waiters: ((a: { port: number; url: string } | null) => void)[] = [];

  status(): PreviewStatus {
    return { running: !!this.child, ...(this.command ? { command: this.command } : {}), ...(this.address ? { url: this.address.url } : {}), log: this.log.slice(-40) };
  }

  /** Starts the dev server and resolves with its address (or null if it printed none in time). */
  start(workspace: string, command: string, timeoutMs = 60_000): Promise<{ port: number; url: string } | null> {
    this.stop();
    if (!existsSync(workspace)) return Promise.reject(new Error("The project folder is missing."));
    this.log = [];
    this.address = null;
    this.command = command;
    const child = spawn(command, {
      cwd: workspace,
      shell: true,
      detached: process.platform !== "win32",
      windowsHide: true,
      env: { ...process.env, BROWSER: "none", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    const keep = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const line of text.split(/\r?\n/)) if (line.trim()) this.log.push(line.slice(0, 500));
      if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
      if (!this.address) {
        const found = previewAddress(this.log.slice(-20).join("\n"));
        if (found) {
          this.address = found;
          for (const w of this.waiters.splice(0)) w(found);
        }
      }
    };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.on("exit", () => {
      if (this.child === child) this.child = null;
      for (const w of this.waiters.splice(0)) w(null);
    });
    return new Promise((resolve) => {
      if (this.address) return resolve(this.address);
      this.waiters.push(resolve);
      setTimeout(() => {
        const i = this.waiters.indexOf(resolve);
        if (i >= 0) (this.waiters.splice(i, 1), resolve(null));
      }, timeoutMs).unref?.();
    });
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    if (child?.pid && child.exitCode === null) killTree(child.pid);
  }
}
