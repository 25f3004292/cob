# Cobble build plan v2

Cobble v1 codes by itself: you describe what you want, a team of agents plans, builds, checks and merges it, and your app updates. v2 makes Cobble keep researching and keep upgrading itself, from data you give it or that a data collector brings in, while staying light on your PC.

The 50 items are at the end of `docs/BACKLOG.md` under "Build plan v2", each with its own test. Autopilot starts on them once the remaining v1 items are done.

## What v2 adds

| Area | Items | What you get |
| --- | --- | --- |
| Data intake | 9 | A data collector (your scraper) connects over MCP, an API, a watched folder, or pushes batches to a local endpoint; you can also drop files or paste text into Your chat. Data is stored as datasets with schema, provenance, quality reports and secrets removed, and used in answers, data questions and plans. |
| Research | 9 | A researcher is always on the team. With "research mode on" it works through a topic queue (from you, the brief, new data, failures and earlier findings) on a small daily budget, with cited findings and confidence. A weekly scout compares the project with similar open-source work; plain-code scans find code-quality and performance problems. |
| Self-upgrade loop | 5 | Findings become upgrades that go research → plan → build → local test stage → merge → measure. An upgrade that makes the numbers worse is undone automatically. Guardrails: a daily limit, protected paths, and risky changes always asked first. |
| Local test stage | 6 | Cobble hosts the project on your PC with low priority and a memory cap, visits its pages and health routes, runs simple scenario files, takes screenshots and records resource use, all without AI. Deploys are refused until the stage passes for that commit. |
| Sign-in and agents | 3 | A Sign in button opens the agent's exact sign-in page in a side window that you can resize, expand or close; the waiting task carries on once you're signed in. Agent health on one screen; roles move to available agents by themselves. |
| The coding window | 5 | Command palette (Ctrl+K), notifications, a file tree and code viewer, every chat command matched by a screen, and a five-minute onboarding. |
| Light and fast | 6 | The 5,000-line service and 3,000-line main screen split into modules, fewer and faster Git calls, startup under 2 seconds, small tidy data, and a lean bundle. |
| Fixes and hardening | 7 | Flaky tests handled, safe windows, crash recovery, settings you can move to another PC, readable logs, open-source groundwork, and one end-to-end scenario for the whole flow. |

## Decisions left for you

- The open-source licence (MIT, Apache-2.0 or another): Cobble's `package.json` still says UNLICENSED.
- How much the continuous researcher may spend per day (the default is small).
- Whether the self-upgrade loop may merge upgrades by itself in auto mode, or always asks first.
