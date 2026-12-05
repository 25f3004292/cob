import { useEffect, useRef, useState } from "react";
import type { DesktopApi } from "../shared/types";
import type { GitOverview, PullRequest } from "../core/git-hub";
import "./git-panel.css";
import { openFileInApp } from "./open-file";

const apiMethods = [
  "teamGit",
  "teamPullRequests",
  "teamFixCi",
  "teamFixReviewComments",
  "teamOpenPullRequest",
] as const;
type GitApi = Required<Pick<DesktopApi, (typeof apiMethods)[number]>>;
const errorText = (error: unknown) =>
  String(error instanceof Error ? error.message : error);

export function GitPanel({ teamId }: { teamId: string }) {
  const api = window.cobble;
  if (!api || !apiMethods.every((key) => typeof api[key] === "function"))
    return (
      <section className="panel git-panel">
        <h2>Git</h2>
        <p>Git requires the current desktop app.</p>
      </section>
    );
  return <GitPanelContent key={teamId} teamId={teamId} api={api as GitApi} />;
}

export function GitPanelContent({
  teamId,
  api,
}: {
  teamId: string;
  api: GitApi;
}) {
  const [overview, setOverview] = useState<GitOverview>();
  const [prs, setPrs] = useState<PullRequest[]>();
  const [gitError, setGitError] = useState("");
  const [prError, setPrError] = useState("");
  const [loadingGit, setLoadingGit] = useState(true);
  const [loadingPrs, setLoadingPrs] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [base, setBase] = useState("");
  const [busy, setBusy] = useState("");
  const [feedback, setFeedback] = useState("");
  const [actionError, setActionError] = useState("");
  const openButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirm)
      return () => {
        openButton.current?.focus();
      };
  }, [confirm]);
  const lock = useRef(false);
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    let current = true;
    setLoadingGit(true);
    setLoadingPrs(true);
    setGitError("");
    setPrError("");
    void Promise.resolve()
      .then(() => api.teamGit(teamId))
      .then((result) => {
        if (!current) return;
        if (result.ok) setOverview(result.overview);
        else setGitError(result.error);
      })
      .catch((error: unknown) => {
        if (current) setGitError(errorText(error));
      })
      .finally(() => {
        if (current) setLoadingGit(false);
      });
    void Promise.resolve()
      .then(() => api.teamPullRequests(teamId))
      .then((result) => {
        if (!current) return;
        if (result.ok) setPrs(result.pullRequests);
        else setPrError(result.error);
      })
      .catch((error: unknown) => {
        if (current) setPrError(errorText(error));
      })
      .finally(() => {
        if (current) setLoadingPrs(false);
      });
    return () => {
      current = false;
    };
  }, [api, teamId, refresh]);

  async function act(label: string, action: () => Promise<string>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(label);
    setFeedback("");
    setActionError("");
    try {
      const result = await action();
      if (alive.current) setFeedback(result);
    } catch (error) {
      if (alive.current) setActionError(errorText(error));
    } finally {
      lock.current = false;
      if (alive.current) setBusy("");
    }
  }
  const validHead =
    overview &&
    overview.branch !== "HEAD" &&
    /^[A-Za-z0-9][\w./-]{0,99}$/.test(overview.branch);
  return (
    <section className="panel git-panel">
      <div className="git-toolbar">
        <h2>Git</h2>
        <button type="button" onClick={() => setRefresh((value) => value + 1)}>
          Refresh Git and pull requests
        </button>
      </div>
      {loadingGit && <p role="status">Loading Git...</p>}
      {gitError && <p role="alert">{gitError}</p>}
      {overview && (
        <>
          <h3>Branch: {overview.branch}</h3>
          <p>
            {overview.upstream
              ? `Upstream: ${overview.upstream}`
              : "No upstream branch."}{" "}
            {overview.ahead !== undefined && `${overview.ahead} ahead. `}
            {overview.behind !== undefined && `${overview.behind} behind.`}
          </p>
          <p>
            {overview.changed.staged} staged, {overview.changed.unstaged}{" "}
            unstaged, {overview.changed.untracked} new files
          </p>
          {overview.changedFiles?.length ? (
            <ul className="git-changed-files">
              {overview.changedFiles.map((file) => (
                <li key={file}>
                  <button type="button" className="file-link" onClick={() => openFileInApp(file)}>
                    {file}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <h3>Recent commits</h3>
          {overview.commits.length ? (
            <ul>
              {overview.commits.map((commit) => (
                <li key={commit.sha}>
                  <code>{commit.sha}</code> {commit.subject}{" "}
                  <span>{commit.when}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p>No recent commits.</p>
          )}
          <h3>Branches</h3>
          {overview.branches.length ? (
            <ul>
              {overview.branches.map((branch) => (
                <li key={branch}>{branch}</li>
              ))}
            </ul>
          ) : (
            <p>No branches.</p>
          )}
        </>
      )}
      <button
        type="button"
        ref={openButton}
        disabled={!validHead || !!busy || loadingGit || !!gitError}
        onClick={() => {
          setBase("");
          setConfirm(true);
        }}
      >
        Open a pull request
      </button>
      <h3>Open pull requests</h3>
      {loadingPrs && <p role="status">Loading pull requests...</p>}
      {prError && <p role="alert">{prError}</p>}
      {prs?.length === 0 && <p>No open pull requests.</p>}
      {prs?.map((pr) => (
        <article className="git-pr" key={pr.number}>
          <h4>
            #{pr.number} {pr.title}
            {pr.draft ? " (draft)" : ""}
          </h4>
          <p>
            {pr.head} into {pr.base}; {pr.review}
          </p>
          <p>
            CI: {pr.checks.passed} passed, {pr.checks.pending} running,{" "}
            {pr.checks.failed} failing
          </p>
          {!!pr.checks.failing.length && (
            <ul>
              {pr.checks.failing.map((name, index) => (
                <li key={index}>{name}</li>
              ))}
            </ul>
          )}
          <button
            type="button"
            disabled={!!busy}
            onClick={() =>
              void act(`Fixing CI for #${pr.number}...`, () =>
                api.teamFixCi(teamId, pr.number),
              )
            }
          >
            Fix CI
          </button>
          <button
            type="button"
            disabled={!!busy}
            onClick={() =>
              void act(`Fixing review comments for #${pr.number}...`, () =>
                api.teamFixReviewComments(teamId, pr.number),
              )
            }
          >
            Fix review comments
          </button>
        </article>
      ))}
      {(busy || feedback) && <p role="status">{busy || feedback}</p>}
      {actionError && <p role="alert">{actionError}</p>}
      {confirm && overview && (
        <div className="git-confirm-backdrop">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="git-confirm-title"
            className="git-confirm"
            onKeyDown={(event) => {
              if (event.key === "Escape") setConfirm(false);
              if (event.key === "Tab") {
                const controls = Array.from(
                  event.currentTarget.querySelectorAll<HTMLElement>(
                    "input, button:not(:disabled)",
                  ),
                );
                const first = controls[0];
                const last = controls[controls.length - 1];
                if (event.shiftKey && document.activeElement === first) {
                  event.preventDefault();
                  last?.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                  event.preventDefault();
                  first?.focus();
                }
              }
            }}
          >
            <h3 id="git-confirm-title">Open a pull request?</h3>
            <p>Head: {overview.branch}</p>
            <label>
              Base branch (optional)
              <input
                value={base}
                onChange={(event) => setBase(event.currentTarget.value)}
              />
            </label>
            <p>
              {base.trim()
                ? `Base: ${base.trim()}`
                : "Use the repository's default base branch."}
            </p>
            <button type="button" autoFocus onClick={() => setConfirm(false)}>
              Cancel
            </button>
            <button
              type="button"
              disabled={
                !!busy ||
                (!!base.trim() &&
                  !/^[A-Za-z0-9][\w./-]{0,99}$/.test(base.trim()))
              }
              onClick={() => {
                setConfirm(false);
                void act("Opening pull request...", () =>
                  api.teamOpenPullRequest(teamId, {
                    head: overview.branch,
                    ...(base.trim() ? { base: base.trim() } : {}),
                    confirmed: true,
                  }),
                );
              }}
            >
              Confirm opening pull request
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
