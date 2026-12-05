# Cobble's architecture

Cobble is a desktop app (Electron) around an engine that runs a team of coding
agents in the user's own Git repository. Everything runs on the user's PC; the
agents are the user's own signed-in CLIs.

## Layers

| Folder | What it is |
| --- | --- |
| `src/core` | The engine. No Electron imports, so the CLI, the background service and tests use it as is. |
| `src/main` | The desktop app's main process: windows, menus, IPC handlers (`main.ts`), the preload bridge (`preload.ts`), window safety, the sign-in side window, the stage's offscreen browser. |
| `src/renderer` | The screens (React). Rarely used panels load on first open. |
| `src/shared` | Types shared by the screens and the engine (`DesktopApi` is the whole screen ↔ engine surface). |
| `src/cli.ts` | The `cobble` command line. |
| `extensions/vscode` | The editor extension. |
| `test/` | One test file per area, run with `tsx --test`. |

## The engine

`src/core/service.ts` (`CobbleService`) is the façade the app, the CLI and the
background service all use. It owns:

- **The store** (`store.ts`): one SQLite file (`node:sqlite`) for settings,
  projects, runs, tasks, chat, research, datasets and notifications.
- **The agent team** (`team/`): the orchestrator splits a goal into tasks for
  the planner, coders and reviewers; the task runner gives each task its own
  Git worktree, runs the agent CLI, then the check; finished work merges into
  the run's branch.
- **Autopilot and Pilot** (`team/autopilot.ts`, `team/pilot.ts`): work through
  the build plan in `docs/BACKLOG.md` on the `cobble/autopilot` branch, item by
  item, and mark each done, flagged or in progress.
- **Keep building** (`keepBuildingTick`, every minute): restarts work, retries
  tasks that failed because of their agent, moves roles off signed-out agents,
  syncs data, runs research and tidies the database.
- **Promotion and app updates** (`team/promote.ts`): finished work passes the
  typecheck and tests before it reaches the app's own branch; only new failures
  block it.
- **Research** (`research/`): topics, sourced findings, the weekly project
  comparison, upgrade proposals with guardrails.
- **Data** (`data-sources/`): sources (MCP, APIs, files, by hand), datasets,
  quality checks and a local push endpoint.
- **The local test stage** (`stage/`): hosts the project on this PC at low
  priority, checks its pages and scenarios without AI, and gates deploys.
- **Memory**: project knowledge (AGENTS.md, lessons, similar earlier work), user
  rules, the work ledger, and the search index (`team/clean-data.ts`,
  `team/doc-index.ts`).

## The desktop app

`src/main/main.ts` creates the service, registers one IPC handler per
`DesktopApi` method (each validates its input), and forwards service events to
the screens. Background work waits for the first screen. A crash leaves a
marker next to the database; the next start logs it, reopens the screen and
hands runs to the background service.

The background service (`team daemon`) is the same engine without windows; runs
started from the app are handed to it, so they keep going when the app closes.

## Flow of a plan item

1. An item is added to `docs/BACKLOG.md` (by the user, research, a fix request
   or the code scan).
2. Pilot picks it and starts a run; the planner writes tasks.
3. Each task runs in its own worktree; its check (typecheck, related tests, the
   smoke test for screen changes) decides pass or fail, with one retry for
   flaky tests.
4. A finished run merges into `cobble/autopilot` and the item is ticked.
5. Promotion runs the tests and moves the work into the app's branch; the app
   offers to restart, and What's new lists the items.

## Rules that hold everywhere

- Credentials never pass through Cobble.
- Every chat command has a screen and every screen action has a chat command
  (`src/core/parity.ts`).
- Every window follows `src/main/window-safety.ts`.
