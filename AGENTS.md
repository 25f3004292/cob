# Notes for agents working on Cobble

Cobble is an Electron desktop app plus a CLI (`src/cli.ts`) around a local SQLite database. Read these before changing code.

## Layout
- `src/core/service.ts`: the service the app, CLI and daemon share. `src/core/team/*`: the agent team (orchestrator, task runner, planner turns, Autopilot, Pilot, Your chat in `project-chat.ts`, chat commands in `control-commands.ts` and `control-center.ts`).
- `src/main/*`: Electron main process and `preload.ts` (every new IPC call needs main + preload + `src/shared/types.ts` + the renderer's api list).
- `src/renderer/*`: React UI. Team UI: `team-panel.tsx`, `team-chat.tsx`; styles in `src/renderer/components/ui/ui.css`.
- `test/*.test.ts`: node:test files run with tsx.

## Commands
- Typecheck: `npm run typecheck`. One test file: `npx tsx --test test/<name>.test.ts`. Whole suite: `npm test` (about 15 minutes; never needed for a small change).
- Build: `npm run build`. Desktop smoke check: `npm run test:desktop` (prints COBBLE_SMOKE_OK).
- Never run `npm install`, `npm ci` or `npm update`: `node_modules` may be shared with the user's checkout. Ask for a new dependency instead.

## Conventions
- Plain, friendly wording in anything the user reads (chat replies, UI). No internal names ("digest", "backlog markers") in user-facing text.
- Every behaviour change comes with a test in `test/`; keep the existing tests passing, never weaken them.
- Text the app stores goes through `cleanText`/`redactSecrets`: never store or print keys, tokens or passwords.
- Use the existing helpers before writing new ones: work record in `work-ledger.ts`, matching in `triage.ts`, search in `clean-data.ts`, errors in `error-fix.ts`.

## Files that need care
- `src/core/service.ts` contains a few non-UTF-8 bytes and CRLF lines in places: edit it with tools that keep the bytes as they are; do not re-encode the file.
- Many files use CRLF line endings; keep each file's existing endings.
- `docs/BACKLOG.md` is the build plan Autopilot works from: change only the item you were asked to, and never rewrite other lines.

## Known slow or flaky tests
- The internet relay test can time out on a busy machine; Windows file-lock errors (EBUSY) in temp folders are environmental. Rerun the file alone before calling it a failure.
