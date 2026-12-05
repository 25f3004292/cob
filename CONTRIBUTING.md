# Contributing to Cobble

Thanks for helping. Cobble is a desktop coding window where a team of AI agents
plans, builds, checks and merges work in your own repository, on your own PC.

## Get it running

Requirements: Node.js 24 or newer, Git, and (for the agent team) at least one
coding agent CLI you are signed in to yourself: Claude Code, Codex or Gemini.

```sh
npm install
npm run build
npm start            # the desktop app
npm run cli -- help  # the command line
```

`npm run dev` rebuilds the screens as you edit them.

## Checks before a pull request

```sh
npm run typecheck
npx tsx --test test/<area>*.test.ts   # the tests for what you changed
npm test                              # everything (takes a while)
npm run test:desktop                  # starts the app offscreen; prints COBBLE_SMOKE_OK
```

Cobble's own automatic check does the same for each change: the typecheck,
the tests that import what changed, and the desktop smoke test when screens
change.

## How the code is laid out

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). In short: `src/core` is the
engine (no Electron), `src/main` is the desktop app's main process,
`src/renderer` is the screens, and `test/` has one file per area.

## House rules

- **Plain words.** Messages people see say what happened and what to do, in
  short sentences. No jargon in the app's own text.
- **Everything from chat has a screen, and everything on a screen has a chat
  command.** Add new commands and screen actions to `src/core/parity.ts`; the
  parity test fails otherwise.
- **No secrets anywhere.** Keys, tokens and passwords never go into the
  database, logs, exports or prompts. Agents sign in through their own CLIs;
  Cobble never handles credentials.
- **Safe windows.** Every new window or view goes through
  `src/main/window-safety.ts`: no Node access, a content security policy, and
  navigation kept to its allowed hosts.
- **Tests with the change.** Each feature comes with a test file that shows it
  working, using fakes for agents and networks.
- **Light on the PC.** Background work waits for the first screen; long-lived
  helpers stop when idle.
- `src/core/service.ts` has mixed line endings; edit it with a tool that keeps
  them as they are.

## Pull requests

Keep each pull request to one change, say what it does and how you checked it,
and link the plan item it finishes if there is one. Never commit to `main`
directly.

## Licence

The licence has not been chosen yet. Until it is, contributions are accepted on
the understanding that they may be published under the licence the maintainers
choose.
