/**
 * Git and GitHub inside Cobble, with the user's own tools and sign-in:
 * - Git (always): the branch, what changed, recent commits, branches.
 * - GitHub (with the GitHub CLI, `gh`, signed in by the user): open pull
 *   requests with their review state and CI checks, opening a pull request,
 *   review comments to fix, and failing CI logs for the error fix loop.
 * Cobble never asks for, stores or prints a token.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export type CommandRunner = (args: string[], cwd: string) => Promise<string>;

export function commandRunner(binary: string, timeoutMs = 60_000): CommandRunner {
  return async (args, cwd) =>
    (await exec(binary, args, { cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: 16_000_000 })).stdout;
}

export interface GitOverview {
  branch: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  changed: { staged: number; unstaged: number; untracked: number };
  /** The changed files (up to 50), for links into the file viewer. */
  changedFiles?: string[];
  commits: { sha: string; subject: string; when: string }[];
  branches: string[];
}

/** The repository at a glance. */
export async function gitOverview(git: CommandRunner, cwd: string): Promise<GitOverview> {
  const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"], cwd)).trim();
  const upstream = (await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], cwd).catch(() => "")).trim();
  let ahead: number | undefined;
  let behind: number | undefined;
  if (upstream) {
    const [b, a] = (await git(["rev-list", "--left-right", "--count", `${upstream}...HEAD`], cwd).catch(() => ""))
      .trim()
      .split(/\s+/)
      .map(Number);
    if (Number.isFinite(a) && Number.isFinite(b)) [ahead, behind] = [a, b];
  }
  const changed = { staged: 0, unstaged: 0, untracked: 0 };
  const changedFiles: string[] = [];
  for (const line of (await git(["status", "--porcelain"], cwd)).split(/\r?\n/).filter(Boolean)) {
    const file = line.slice(3).replace(/^"|"$/g, "").split(" -> ").pop()!;
    if (file && changedFiles.length < 50) changedFiles.push(file);
    if (line.startsWith("??")) changed.untracked++;
    else {
      if (line[0] !== " ") changed.staged++;
      if (line[1] !== " ") changed.unstaged++;
    }
  }
  const commits = (await git(["log", "-8", "--format=%h%x09%s%x09%cr"], cwd).catch(() => ""))
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      const [sha, subject, when] = l.split("\t");
      return { sha: sha!, subject: (subject ?? "").slice(0, 120), when: when ?? "" };
    });
  const branches = (await git(["for-each-ref", "--sort=-committerdate", "--count=10", "--format=%(refname:short)", "refs/heads"], cwd).catch(() => ""))
    .split(/\r?\n/)
    .filter(Boolean);
  return { branch, ...(upstream ? { upstream } : {}), ...(ahead !== undefined ? { ahead, behind } : {}), changed, ...(changedFiles.length ? { changedFiles } : {}), commits, branches };
}

export function overviewText(o: GitOverview): string {
  const sync =
    o.upstream && o.ahead !== undefined
      ? o.ahead || o.behind
        ? `, ${o.ahead} ahead and ${o.behind} behind ${o.upstream}`
        : `, up to date with ${o.upstream}`
      : ", not linked to a remote branch";
  const changes = o.changed.staged + o.changed.unstaged + o.changed.untracked;
  return [
    `On **${o.branch}**${sync}. ${changes ? `${changes} changed file${changes === 1 ? "" : "s"} (${o.changed.staged} staged, ${o.changed.unstaged} not staged, ${o.changed.untracked} new)` : "No uncommitted changes"}.`,
    o.commits.length ? `Recent commits:\n${o.commits.map((c) => `- ${c.sha} ${c.subject} (${c.when})`).join("\n")}` : "",
    o.branches.length > 1 ? `Branches: ${o.branches.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface PullRequest {
  number: number;
  title: string;
  head: string;
  base: string;
  url: string;
  draft: boolean;
  review: string;
  checks: { passed: number; failed: number; pending: number; failing: string[] };
}

type Rollup = { name?: string; context?: string; conclusion?: string | null; state?: string | null; status?: string | null }[];
/** CI checks of a pull request, counted. */
export function checksSummary(rollup: Rollup | undefined): PullRequest["checks"] {
  const out = { passed: 0, failed: 0, pending: 0, failing: [] as string[] };
  for (const c of rollup ?? []) {
    const result = String(c.conclusion ?? c.state ?? "").toUpperCase();
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(result)) out.passed++;
    else if (["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(result)) {
      out.failed++;
      out.failing.push(String(c.name ?? c.context ?? "check"));
    } else out.pending++;
  }
  return out;
}

const NOT_SET_UP =
  "GitHub needs the GitHub CLI signed in on this computer: install it from https://cli.github.com, then run `gh auth login` in a terminal. Cobble uses your sign-in and never sees a token.";

/** Explains a gh failure plainly. */
export function ghProblem(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (/ENOENT|not recognized|not found/i.test(text)) return NOT_SET_UP;
  if (/auth login|not logged|authentication/i.test(text)) return "The GitHub CLI is not signed in. Run `gh auth login` in a terminal, then ask again.";
  if (/no git remotes|not a git repository|could not determine/i.test(text)) return "This project has no GitHub remote yet.";
  return `GitHub said: ${text.split(/\r?\n/).filter(Boolean).slice(-2).join(" ").slice(0, 300)}`;
}

export async function pullRequests(gh: CommandRunner, cwd: string): Promise<PullRequest[]> {
  const raw = JSON.parse(
    await gh(["pr", "list", "--state", "open", "--limit", "20", "--json", "number,title,headRefName,baseRefName,url,isDraft,reviewDecision,statusCheckRollup"], cwd),
  ) as { number: number; title: string; headRefName: string; baseRefName: string; url: string; isDraft: boolean; reviewDecision: string | null; statusCheckRollup?: Rollup }[];
  return raw.map((p) => ({
    number: p.number,
    title: p.title,
    head: p.headRefName,
    base: p.baseRefName,
    url: p.url,
    draft: p.isDraft,
    review: p.reviewDecision ? p.reviewDecision.toLowerCase().replace(/_/g, " ") : "no review yet",
    checks: checksSummary(p.statusCheckRollup),
  }));
}

export function pullRequestsText(prs: readonly PullRequest[]): string {
  if (!prs.length) return "No open pull requests.";
  return prs
    .map((p) => {
      const ci = p.checks.failed
        ? `CI failing (${p.checks.failing.slice(0, 3).join(", ")})`
        : p.checks.pending
          ? "CI running"
          : p.checks.passed
            ? "CI passed"
            : "no CI";
      return `- #${p.number} ${p.title}${p.draft ? " (draft)" : ""}: ${p.head} → ${p.base}, ${ci}, ${p.review}. ${p.url}`;
    })
    .join("\n");
}

const BRANCH = /^[A-Za-z0-9][\w./-]{0,99}$/;
/** Opens a pull request; returns its link. Only after the user confirmed. */
export async function openPullRequest(
  gh: CommandRunner,
  cwd: string,
  input: { head: string; base?: string; title: string; body: string },
): Promise<string> {
  if (!BRANCH.test(input.head) || (input.base && !BRANCH.test(input.base))) throw new Error("Invalid branch name");
  const out = await gh(
    ["pr", "create", "--head", input.head, ...(input.base ? ["--base", input.base] : []), "--title", input.title.slice(0, 200), "--body", input.body.slice(0, 8_000)],
    cwd,
  );
  return out.trim().split(/\r?\n/).filter((l) => /^https:\/\//.test(l)).pop() ?? out.trim();
}

export interface ReviewComment {
  path?: string;
  line?: number;
  author: string;
  body: string;
}
/** Review comments on a pull request: line comments and review summaries. */
export async function reviewComments(gh: CommandRunner, cwd: string, number: number): Promise<{ head: string; title: string; comments: ReviewComment[] }> {
  const view = JSON.parse(await gh(["pr", "view", String(number), "--json", "headRefName,title,reviews"], cwd)) as {
    headRefName: string;
    title: string;
    reviews?: { author?: { login?: string }; body?: string; state?: string }[];
  };
  const lines = JSON.parse(await gh(["api", `repos/{owner}/{repo}/pulls/${number}/comments`], cwd).catch(() => "[]")) as {
    path?: string;
    line?: number;
    original_line?: number;
    user?: { login?: string };
    body?: string;
  }[];
  const comments: ReviewComment[] = [
    ...lines
      .filter((c) => c.body?.trim())
      .map((c) => ({
        ...(c.path ? { path: c.path } : {}),
        ...((c.line ?? c.original_line) ? { line: (c.line ?? c.original_line)! } : {}),
        author: c.user?.login ?? "reviewer",
        body: c.body!.trim().slice(0, 600),
      })),
    ...(view.reviews ?? [])
      .filter((r) => r.body?.trim() && r.state !== "APPROVED")
      .map((r) => ({ author: r.author?.login ?? "reviewer", body: r.body!.trim().slice(0, 600) })),
  ];
  return { head: view.headRefName, title: view.title, comments: comments.slice(0, 30) };
}

/** The build-plan line that answers a pull request's review comments. */
export function reviewFixItem(number: number, pr: { head: string; title: string; comments: readonly ReviewComment[] }): string {
  const list = pr.comments
    .slice(0, 12)
    .map((c) => `${c.path ? `${c.path}${c.line ? `:${c.line}` : ""}` : "general"} (${c.author}): ${c.body.replace(/\s+/g, " ").slice(0, 240)}`)
    .join("; ");
  return `- [ ] Reported by the user: address the review comments on pull request #${number} “${pr.title.slice(0, 100)}” (branch ${pr.head}): ${list}. Make each requested change, or note in the report why not. — done when: every comment above is handled and the tests touching the changed files pass.`;
}

/** The failing CI log of a branch's latest run (for the error fix loop). */
export async function failedCiLog(gh: CommandRunner, cwd: string, branch: string): Promise<{ runId: string; name: string; log: string } | null> {
  if (!BRANCH.test(branch)) throw new Error("Invalid branch name");
  const runs = JSON.parse(
    await gh(["run", "list", "--branch", branch, "--limit", "5", "--json", "databaseId,conclusion,name,status"], cwd),
  ) as { databaseId: number; conclusion: string | null; name: string; status: string }[];
  const failed = runs.find((r) => r.conclusion === "failure");
  if (!failed) return null;
  const log = await gh(["run", "view", String(failed.databaseId), "--log-failed"], cwd);
  // Log lines look like "job\tstep\t2026-...Z message": keep the message.
  const clean = log
    .split(/\r?\n/)
    .map((l) => l.split("\t").pop()!.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, ""))
    .join("\n");
  return { runId: String(failed.databaseId), name: failed.name, log: clean.slice(-60_000) };
}
