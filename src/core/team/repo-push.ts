/**
 * "Push the code to <repo link>" from Cobble's chat: sends the workspace's
 * current branch to a repository the user names, after a confirmation card.
 * Never force-pushes. Refuses when tracked files hold something that looks
 * like a key or password. Uses the user's own Git sign-in.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** https://host/owner/repo(.git) or git@host:owner/repo(.git); nothing else. */
const REPO_URL =
  /^(?:https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[\w.-]+(?:\/[\w.-]+)+?(?:\.git)?\/?|git@[A-Za-z0-9.-]+:[\w.-]+(?:\/[\w.-]+)+?(?:\.git)?)$/;

/** No passwords or tokens inside the link: the host part cannot hold "@". */
export function validRepoUrl(url: string): boolean {
  return REPO_URL.test(url);
}

/** A branch name git accepts and that cannot be read as an option. */
export function validBranchName(name: string): boolean {
  return (
    /^[A-Za-z0-9][\w./-]{0,99}$/.test(name) &&
    !/\.\.|\/\/|\.lock$|\/$|\.$|@\{/.test(name)
  );
}

/** Patterns for keys, tokens and passwords in tracked files. */
const SECRET_PATTERNS = [
  "sk-(ant-)?[A-Za-z0-9_-]{20,}",
  "ghp_[A-Za-z0-9]{30,}",
  "github_pat_[A-Za-z0-9_]{30,}",
  "AIza[0-9A-Za-z_-]{35}",
  "xox[abp]-[A-Za-z0-9-]{20,}",
  "AKIA[0-9A-Z]{16}",
  "-----BEGIN [A-Z ]*PRIVATE KEY-----",
];

export type PushOutcome =
  | { ok: true; branch: string; target: string; url: string; message: string }
  | { ok: false; message: string };

export async function pushToRepo(opts: {
  repo: string;
  url: string;
  /** Branch on the other repository; default: the same name as here. */
  target?: string;
  git?: string;
  /** Tests push to a local folder; the app always uses validRepoUrl. */
  urlCheck?: (url: string) => boolean;
}): Promise<PushOutcome> {
  const gitBin = opts.git ?? "git";
  const git = async (...args: string[]) =>
    (
      await exec(gitBin, ["-C", opts.repo, ...args], {
        windowsHide: true,
        timeout: 180_000,
        maxBuffer: 8_000_000,
        // Never wait on a terminal prompt; the user's credential helper still works.
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      })
    ).stdout.trim();
  const url = opts.url.trim().replace(/\/$/, "");
  if (!(opts.urlCheck ?? validRepoUrl)(url))
    return {
      ok: false,
      message:
        "That doesn't look like a repository link. Use one like https://github.com/owner/repo.",
    };
  let branch: string;
  try {
    branch = await git("symbolic-ref", "--short", "HEAD");
  } catch {
    return {
      ok: false,
      message: "The project folder isn't on a branch, so there is nothing to push.",
    };
  }
  const target = (opts.target ?? branch).trim();
  if (!validBranchName(target))
    return { ok: false, message: `"${target}" isn't a valid branch name.` };
  const dirty = await git("status", "--porcelain", "--untracked-files=no").catch(() => "");
  // Look for secrets in what would be sent (tracked files at HEAD).
  const found = await git(
    "grep",
    "-I",
    "-l",
    "-E",
    ...SECRET_PATTERNS.flatMap((p) => ["-e", p]),
    "HEAD",
    "--",
  ).catch(() => "");
  if (found) {
    const files = found
      .split(/\r?\n/)
      .map((f) => f.replace(/^HEAD:/, ""))
      .filter(Boolean);
    return {
      ok: false,
      message: `Not pushed: ${files.length === 1 ? "a file looks" : `${files.length} files look`} like ${files.length === 1 ? "it holds" : "they hold"} a key or password (${files.slice(0, 5).join(", ")}). Remove it from the code first.`,
    };
  }
  try {
    await git("push", "--porcelain", url, `HEAD:refs/heads/${target}`);
  } catch (error) {
    const text = String((error as { stderr?: string }).stderr ?? error);
    if (/non-fast-forward|fetch first|rejected/i.test(text))
      return {
        ok: false,
        message: `Not pushed: that repository already has different work on ${target}. Push to a new branch instead, for example “push the code to ${url} on branch cobble-${branch.replace(/[^\w.-]+/g, "-")}”.`,
      };
    if (/authentication|could not read username|permission|403|denied/i.test(text))
      return {
        ok: false,
        message: "Not pushed: Git isn't signed in for that repository, or this account can't write to it. Sign in to Git (for example with Git Credential Manager) and try again.",
      };
    if (/not found|does not exist|repository .* not/i.test(text))
      return {
        ok: false,
        message: "Not pushed: that repository wasn't found. Check the link, or create the repository first.",
      };
    return {
      ok: false,
      message: `Not pushed: ${text.split(/\r?\n/).find((l) => /error|fatal/i.test(l))?.trim() ?? "git push failed"}`,
    };
  }
  return {
    ok: true,
    branch,
    target,
    url,
    message: `Pushed ${branch} to ${url} (branch ${target}).${dirty ? " Uncommitted edits in the folder were not included." : ""}`,
  };
}
