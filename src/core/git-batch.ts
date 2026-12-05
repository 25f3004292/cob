/**
 * Fewer, faster Git calls: one long-lived `git cat-file --batch` process per
 * repository answers object reads (files at a branch, branch tips) without
 * starting git each time, which costs about a second on Windows.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface GitObject {
  sha: string;
  type: string;
  content: Buffer;
}

type Pending = { spec: string; resolve: (o: GitObject | null) => void; reject: (e: Error) => void };

export class GitBatch {
  private child: ChildProcessWithoutNullStreams | null = null;
  private queue: Pending[] = [];
  private buffer = Buffer.alloc(0);
  private closed = false;
  /** How many git processes this reader started (for tests and diagnostics). */
  starts = 0;

  private idle: NodeJS.Timeout | null = null;

  constructor(
    private readonly repo: string,
    private readonly git = "git",
    private readonly idleMs = 60_000,
  ) {}

  private start(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) return this.child;
    this.starts++;
    const child = spawn(this.git, ["-C", this.repo, "cat-file", "--batch"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    child.stdout.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    const fail = (error: Error) => {
      if (this.child === child) this.child = null;
      this.buffer = Buffer.alloc(0);
      for (const p of this.queue.splice(0)) p.reject(error);
    };
    child.on("error", fail);
    child.on("close", () => fail(new Error("git cat-file stopped")));
    child.stdin.on("error", () => undefined);
    this.child = child;
    return child;
  }

  private drain(): void {
    while (this.queue.length) {
      const nl = this.buffer.indexOf(10);
      if (nl < 0) return;
      const header = this.buffer.subarray(0, nl).toString("utf8");
      const head = this.queue[0]!;
      if (/ missing$| ambiguous$/.test(header)) {
        this.buffer = this.buffer.subarray(nl + 1);
        this.queue.shift();
        head.resolve(null);
        if (!this.queue.length) this.scheduleIdle();
        continue;
      }
      const m = /^([0-9a-f]{40,64}) (\w+) (\d+)$/.exec(header);
      if (!m) {
        this.buffer = this.buffer.subarray(nl + 1);
        this.queue.shift();
        head.reject(new Error(`Unexpected git output: ${header.slice(0, 120)}`));
        continue;
      }
      const size = Number(m[3]);
      if (this.buffer.length < nl + 1 + size + 1) return;
      const content = Buffer.from(this.buffer.subarray(nl + 1, nl + 1 + size));
      this.buffer = this.buffer.subarray(nl + 1 + size + 1);
      this.queue.shift();
      head.resolve({ sha: m[1]!, type: m[2]!, content });
    }
    if (!this.queue.length) this.scheduleIdle();
  }

  /**
   * An idle reader stops after a while, so it never holds old pack files open
   * (Windows would keep `git gc` from removing them). The clock starts when
   * the last read has finished.
   */
  private scheduleIdle(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (this.queue.length || !this.child) return;
      const child = this.child;
      this.child = null;
      child.stdin.end();
      child.kill();
    }, this.idleMs);
    this.idle.unref?.();
  }

  /** Reads an object by any spec git understands (`branch:path`, a sha, `refs/heads/x`). */
  read(spec: string): Promise<GitObject | null> {
    if (this.closed) return Promise.reject(new Error("The git reader is closed"));
    if (/[\r\n]/.test(spec)) return Promise.reject(new Error("A git spec is one line"));
    if (this.idle) clearTimeout(this.idle);
    return new Promise((resolve, reject) => {
      const child = this.start();
      this.queue.push({ spec, resolve, reject });
      child.stdin.write(`${spec}\n`);
    });
  }

  /** A file's text at a ref, or null when it is not there. */
  async show(ref: string, path: string): Promise<string | null> {
    const o = await this.read(`${ref}:${path}`);
    return o && o.type === "blob" ? o.content.toString("utf8") : null;
  }

  /** The commit a branch or ref points at, or null. */
  async tip(ref: string): Promise<string | null> {
    const o = await this.read(`${ref}^{commit}`);
    return o?.sha ?? null;
  }

  /** Stops the reader; resolves once its git process has exited. */
  close(): Promise<void> {
    this.closed = true;
    if (this.idle) clearTimeout(this.idle);
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 3_000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.end();
      child.kill();
    });
  }
}

/**
 * A value worked out from a branch, kept until the branch moves: the branch
 * tip is checked through the batch reader (cheap), and the slow work runs
 * again only when the tip changed.
 */
export class TipCache<T> {
  private entries = new Map<string, { tip: string; value: T }>();
  computed = 0;

  async get(batch: GitBatch, ref: string, compute: (tip: string | null) => Promise<T>): Promise<T> {
    const tip = await batch.tip(ref).catch(() => null);
    const hit = this.entries.get(ref);
    if (hit && tip && hit.tip === tip) return hit.value;
    this.computed++;
    const value = await compute(tip);
    if (tip) this.entries.set(ref, { tip, value });
    return value;
  }

  clear(): void {
    this.entries.clear();
  }
}
