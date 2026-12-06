# Cobble

**Cobble is a workspace where your AI agents work as a team.** Give it a goal in the Team Chat. A planner agent splits the work, the other agents build, test and review it in their own Git branches, and you watch and steer in one conversation. Cobble checks every task against your plan (**Plan Guard**). Production deploys and sign-ins always wait for you. Use the agents you already have (Claude Code, Codex, Gemini CLI), pay-per-use API keys, or free and local models (Ollama, LM Studio, free API tiers). The app opens on **Agent Team**. Plan Guard, Discussions and Workspace & Plan are the side features.

Status: a working Windows desktop app you run from source (an installer is not published yet). It is MIT licensed.


## Start in 5 minutes

You need Windows, Node.js 24.13 or newer, Git, and at least one agent: Claude Code, Codex or Gemini CLI signed in on your PC, or a free local model through [Ollama](https://ollama.com) (no account needed).

1. **Install and open the app** from this folder:

   ```powershell
   npm install
   npm run build
   npm start
   ```

2. **Create a project.** Click **New project**, give it a name, paste a short plan (a few lines of goals and rules) and choose your code folder.

3. **Check your agents** and pick who does what. The app can do this on the **Agent Team** page; from a terminal:

   ```powershell
   npm run cli -- team detect
   npm run cli -- team members add planner1 planner codex
   npm run cli -- team members add coder1 coder codex
   ```

   No paid agent? Open **Profile & Settings → Local models**. Cobble lists the models already on your PC (Ollama, LM Studio, loose `.gguf` files), and can download one such as Qwen 3.5 4B and start it for you. From a terminal: `npm run cli -- team model free ollama qwen3-coder`, then add members with the agent `free`.

4. **Give the team a goal** in **Team Chat**: `@planner start: add a dark mode toggle`. The planner splits the work, the agents build and test it on their own branches, and you watch it happen in the chat.

5. **Steer from the chat.** These answer at once, without an AI call:

   - `status`: what is happening, in a few lines (`status details` for everything)
   - `what needs me`: questions and approvals waiting for you
   - `stop` / `continue`: pause everything, then pick up where it stopped
   - `@coder1 …` or `@T2 …`: talk to one agent; anything else goes to the planner

**Let it work for days:** answer the session brief once (`npm run cli -- team brief`), then start Pilot (`npm run cli -- team pilot`). Pilot asks the planner for the next work each cycle, waits out usage limits and keeps going until the brief's end date. A 3-minute walkthrough is in [docs/DEMO.md](docs/DEMO.md).


## New in v2

- **Self-upgrade loop.** Findings become upgrades that go through research, plan, build, a local test stage, merge and measure. An upgrade that makes the numbers worse (failing tests, stage errors, slower startup, more memory, a bigger bundle) is undone automatically.
- **Try two ways.** For a risky item, two agents build different approaches. Cobble keeps the one that passes its checks with the better numbers.
- **Live preview.** Starts the project's dev server and shows it in a pane next to the chat, with a screenshot the agents can look at.
- **Run and ship.** Detects run, build and test commands (Node, Vite, Python). Deploys to Vercel, Netlify, Firebase or a Docker image through your own signed-in CLIs. Production needs your click and a passing local stage for that exact commit, and Roll back puts the previous version back.
- **See changes before they land.** Optionally holds finished runs for your review. You see the changed files and diff, then approve or reject.
- **Memory page.** Shows what the team has learned, the project notes files, and similar past work, and lets you forget a lesson.
- **Web answers.** Questions that need current facts get a short web lookup. Project names, people, paths and emails are stripped from the query first. You can turn it off.
- **Clickable file links.** `src/app.ts:42:7` in any chat message opens in your editor at that line, or in the built-in viewer.
- **Never stops on its own.** If an agent is signed out, out of quota or can't use its model, Cobble sets it aside, hands its role to another strong agent and retries. A run stuck three times for the same reason is parked, and work moves to the next item.
- **Small local helpers (optional).** A small Ollama model can sort chat messages, word the digest and shorten long logs. Every job has a strict JSON format, a short timeout and a plain fallback. Off by default.
- **Local models and LLM servers in Settings.** Finds models you already downloaded, with or without Cobble, downloads new ones (or any Hugging Face GGUF link) and starts Ollama or LM Studio for you. Your own GPU server (Kaggle, Colab, RunPod, vLLM) connects by address, with step-by-step guides and a connection test.

## How Cobble uses Claude

- **Claude Code as a team member.** Any role (planner, coder, reviewer, tester) can be Claude Code running on your own login. Cobble reads its JSON output for token usage and cost, and stops new turns before a usage limit.
- **Claude through the API.** With an API key in your environment, the `claude-api` agent works the same way, billed per use.
- **Built with Claude.** Much of v2 (the items marked "built by Claude" in `docs/BACKLOG.md`) was written by Claude Code, working alongside the Cobble agent team that builds Cobble itself.

## Other features

- **Plan Guard.** Watches saved files in your project and flags work that conflicts with your plan (for example a plan line saying “Do not modify `legacy/`”). Reverts show the exact reverse patch and need your confirmation.
- **Discussions.** An "Everyone" channel and private chats for the people on your team, alongside the agents.
- **Team hosting.** Host your team on your LAN or the internet with encrypted connections and a join code. Each person brings their own agents and can lend them to teammates. The host can read team traffic; there is no end-to-end encryption yet. See [internet setup](docs/INTERNET-RELAY.md) and [the two-PC test](docs/TWO-PC-TEST.md).
- **IDE connection.** **Connect IDE** installs Cobble's extension into VS Code or Cursor and opens your folder, so saves and focus reach Cobble.
- **Offline voice.** Record a message; a bundled whisper.cpp model turns it into an editable draft on your PC. Nothing is sent anywhere.
- **Storage.** Everything is in a local SQLite database (`%APPDATA%\cobble\cobble.sqlite`; `--data PATH` uses another one).

## Agent Team CLI

`--data PATH` uses a separate SQLite database. The default is `%APPDATA%\cobble\cobble.sqlite` on Windows (`~/.config/cobble/cobble.sqlite` otherwise, when `APPDATA` is unset). Create a plan file first, then initialize an isolated trial:

```powershell
npm run cli -- --data .\.cobble\team-trial.sqlite init --name "Trial" --display-name "Me" --plan-file .\plan.md --workspace C:\projects\my-app
```

`--display-name` is only needed when that database has no profile yet. Pass the same `--data` on every later command, as below. Do not run `team run` while the desktop app is open on the same data.

Detect lists agent CLIs and checks installed versions; it only runs `<cli> --version` for CLIs found on PATH. The optional `team test AGENT` performs a one-line headless round trip and **does call the agent**.

```powershell
npm run cli -- --data .\.cobble\team-trial.sqlite team detect
npm run cli -- --data .\.cobble\team-trial.sqlite team test claude
npm run cli -- --data .\.cobble\team-trial.sqlite team roles
npm run cli -- --data .\.cobble\team-trial.sqlite team role planner claude
npm run cli -- --data .\.cobble\team-trial.sqlite team role coder codex
```

`team role ROLE AGENT|none` assigns or clears a role. `team backup` lists backup agents; `team backup ROLE AGENT|none` sets or clears the backup used when a role's agent hits a usage limit. `team access` lists roles with **FULL ACCESS (no agent sandbox)**; `team access ROLE...` sets those roles and `team access none` clears them.

```powershell
npm run cli -- --data .\.cobble\team-trial.sqlite team backup
npm run cli -- --data .\.cobble\team-trial.sqlite team backup coder claude
npm run cli -- --data .\.cobble\team-trial.sqlite team access
npm run cli -- --data .\.cobble\team-trial.sqlite team access coder deployer
npm run cli -- --data .\.cobble\team-trial.sqlite team access none
```

Phone alerts use ntfy: `team notify status|on|off|test|new-topic|server URL` shows settings, toggles alerts, sends a test, regenerates the topic, or sets the server.

```powershell
npm run cli -- --data .\.cobble\team-trial.sqlite team notify status
```

Runs require a planner and at least one worker role (coder, generator, reviewer or deployer); all assigned agents must have installed CLIs. Run syntax is `team run "GOAL" [--max-tasks N] [--max-turns N] [--check "npm test"] [--base BRANCH] [--share-deps]`. Budgets are whole numbers: `--max-tasks` 1-100 and `--max-turns` 1-50. `--base` selects the starting branch; `--share-deps` links the workspace's existing, git-ignored `node_modules` into task worktrees.

```powershell
npm run cli -- --data .\.cobble\team-trial.sqlite team run "Build the next plan item" --max-tasks 5 --max-turns 10 --check "npm test"
npm run cli -- --data .\.cobble\team-trial.sqlite team resume
npm run cli -- --data .\.cobble\team-trial.sqlite team stop
npm run cli -- --data .\.cobble\team-trial.sqlite team status
```

`team resume [RUN_ID] [--max-turns N]` resumes the latest or specified run and can raise its turn budget. `team stop [RUN_ID]` stops it, keeping branches. `team status [RUN_ID]` prints the latest or specified run as JSON. `team runs [--json]` lists recent runs (id, state, goal, branch, updated time), newest first. With no runs, `team status`, `team stop`, and `team runs` print `No team runs yet.`

Autopilot works through Markdown checklist items such as `- [ ] Add X` on `cobble/autopilot`, created from the current HEAD if absent. The backlog must be a Git-tracked, regular `.md` file inside that branch's worktree, with no links or junctions anywhere in its path; commit it on that branch before running. Syntax: `team autopilot [--backlog docs/BACKLOG.md] [--max-runs 3] [--check CMD] [--share-deps] [--base BRANCH]`. `--max-runs` accepts whole numbers 1-20 (default 3). Autopilot also accepts `--max-tasks N` and `--max-turns N` per run, with the same ranges as `team run`. Although the CLI accepts `--base`, autopilot always starts each item from `cobble/autopilot`.

```powershell
npm run cli -- --data .\.cobble\team-trial.sqlite team autopilot --backlog docs/BACKLOG.md --max-runs 3 --check "npm test" --share-deps
```

`team decisions [forget]` shows or forgets project decisions saved from intake interviews.

### Work that runs for days

- `team run|resume ... --retry-after MINUTES` (5-720, default 60): when an agent hits its usage limit and no backup is set, the run pauses and resumes on its own, at most 6 times. Pausing or stopping the run cancels a pending retry.
- `team run|resume|autopilot|pilot ... --max-cost USD`: a spending cap for paid API models. The run pauses when it is reached; raise it with `team resume RUN --max-cost 20`. Subscription logins (Claude Code with claude.ai, Codex with ChatGPT) are not billed per token; Cobble labels their figures "API-equivalent value".
- `team run|resume ... --detach` hands the run to the background daemon so it keeps going after the terminal closes. `team daemon [status|stop]` runs or inspects it; `team daemon install` adds an OS watchdog that restarts it after sleep or a reboot.
- `team brief` asks five questions once (time, budget, priorities); `team pilot [--parallel 1-4]` then keeps choosing and running backlog work until the brief ends, with one short phone message per cycle.
- `team roadmap "BIG GOAL" [--items N]` turns one big goal into backlog items. `team digest [--since HOURS] [--phone]` summarises what happened.
- `team say [RUN_ID] "message"` and `team answer [RUN_ID] [TASK_ID] done|skip|deny ["note"]` let a terminal or another agent talk to a run. Production approvals stay with you.
- `team limits AGENT --budget TOKENS --window HOURS` sets a usage budget; Cobble stops giving that agent new work at 95% (`--stop-at 50-100`).
- `team members` lists named members (planner1, coder1, …); `team members add NAME ROLE AGENT [--model NAME]` adds one, with an optional model per member.

### Team Chat

The Agent Team panel opens on **Team Chat**, one conversation per run. Type what to build and press **Start**. The planner answers in the chat, and the agents post as they work: which tasks were handed out, workers' questions and the answers, finished work, Cobble's test results and **plan guard** warnings when a task drifts from your plan. Production approvals and sign-ins show up as cards that only you can answer.

- A plain message goes to the planner. It wakes up for it even while workers are busy.
- `@codex …`, `@coder …` or `@T2 …` addresses one agent's task. If that agent is waiting on a question, your message answers it directly. Otherwise the planner passes it on.
- `team chat [RUN_ID]` prints the chat in the terminal; `cobble chat [--project NAME]` is the same chat as an interactive prompt.
- Plain commands control Cobble itself, with no AI call: `status` (a few plain lines), `status details`, `what needs me`, `logs [run]`, `queue`, `add <idea>`, `retry <run or task>`, `review later <run>`, `start autopilot 2 at a time`, `pilot until YYYY-MM-DD`, `stop`, `continue`, `promote` and `help`. Starting and stopping work asks you to confirm.

### Team room: several people, each with their own agents

When the workspace is hosted or joined (Workspace & Plan → Workspace & Hosting), every member's Cobble shares its agents and runs over the team's existing encrypted connection. Each person brings their own agents: subscriptions, API keys or free local models.

- **Team room** under the Team Chat lists each member's ready agents and roles, plus teammates' runs with their live chat.
- You can write into a teammate's run. Their planner gets it as a teammate's suggestion and decides how to use it.
- Only the run's owner can answer their workers directly, approve deploys or complete sign-ins. The host checks every shared event and records who sent it from the authenticated connection.

**Using a teammate's agent.** In the Team room, each member can **lend** their agents (for example "lend my Codex"). You can then give your **coder**, **generator** or **reviewer** role to a teammate's lent agent. The planner and the deployer always stay on your own PC. The code travels through your shared Git remote named `origin`, for example your GitHub repository:

1. Your Cobble pushes the task's starting point to a `cobble/<run>/<task>` branch and sends the task through the team room.
2. Their Cobble runs it on its own copy of that branch with their agent. It is always sandboxed: no full access and no network.
3. It commits the work without secret files and pushes it back to the same branch.
4. Your Cobble fetches it, accepts only a fast-forward with no secret files, and then runs your usual checks, plan guard and merge.

Each person pays for their own agents, and `main` is never touched. To try it on two computers, follow [the two-PC test](docs/TWO-PC-TEST.md). Both of you need push access to the repository. If Git asks for a sign-in, the task pauses with a "sign in" card.

### Without an AI subscription: API and free models

Two team members need no coding-agent subscription. They work through Cobble's own file tools, which stay inside the task's worktree and never touch `.git` or secret files. Commands run only for roles with full access.

- **`free`**: a free or local model through any OpenAI-compatible server.
  - **Free and on your PC:** Ollama or LM Studio. No key is needed.
  - **Free hosted tiers:** Gemini, OpenRouter or Groq. Set `GEMINI_API_KEY`, `OPENROUTER_API_KEY` or `GROQ_API_KEY` in your own environment.
- **`claude-api`**: Claude through Anthropic's API. Pay per use with your own `ANTHROPIC_API_KEY`. The default model is `claude-opus-5-5`.

Cobble reads these keys from the environment when it calls the provider. It never stores, prints or commits them.

```powershell
npm run cli -- --data .\.cobble\team-trial.sqlite team model
npm run cli -- --data .\.cobble\team-trial.sqlite team model free ollama qwen3-coder
npm run cli -- --data .\.cobble\team-trial.sqlite team role coder free
npm run cli -- --data .\.cobble\team-trial.sqlite team model claude claude-opus-5-5 high
npm run cli -- --data .\.cobble\team-trial.sqlite team role planner claude-api
```

`team detect` checks that the server is reachable and the model exists. `team status` shows each run's tokens and estimated cost (`usage`).

### Drive Cobble from another agent (MCP)

`cobble mcp [--data PATH]` runs Cobble as an MCP server over stdio. Another agent can then start runs, read status, answer the planner's questions, and pause, resume or stop runs. It cannot approve production deploys, complete sign-ins or change the team's configuration. Those stay with a human in the desktop app, the terminal or the phone.

## Daemon watchdog and recovery

Run `cobble team daemon install --data PATH` to opt in to automatic daemon startup after a restart or sleep. Windows installs a per-user Scheduled Task for logon, wake events, and every ten minutes. macOS installs a launchd agent that runs at login and every ten minutes. Linux uses a systemd user timer when available, otherwise a marked crontab block for reboot and every ten minutes. These invoke `team daemon ensure`, which starts the daemon only when its heartbeat is stale or its process is gone. No other command installs the watchdog.

Preview changes with `cobble team daemon install --dry-run --data PATH`. Remove them with `cobble team daemon uninstall --data PATH` (also supports `--dry-run`). Use the same data path for installation, status, and removal.

While runs are active, the daemon holds a temporary keep-awake request using Windows SetThreadExecutionState, macOS `caffeinate`, or Linux `systemd-inhibit` when available. It releases the request when idle or stopped; power settings are unchanged. The daemon restores interrupted automation with its saved options. A user stop, including Ctrl+C in CLI pilot/autopilot, clears the saved automation and is never undone by recovery. `team daemon status` includes the latest recovery from the last seven days.

The daemon watchdog `ensure` respects a user daemon stop until an explicit start (including a desktop background toggle or `--detach`). The watchdog command uses the Node CLI, so install it from the CLI; packaged-app installation is a known limitation.

## Develop and test

```powershell
npm install
npm run dev          # app with live reload
npm run typecheck
npm test
npm run build
npm run test:desktop # opens the built app with a throwaway profile and checks the main screens
```

`npm run dist:win` builds a Windows installer locally (it publishes nothing). More detail: [architecture](docs/ARCHITECTURE.md), [3-minute demo walkthrough](docs/DEMO.md), [backlog](docs/BACKLOG.md).

## Known limits

- Windows is the main platform; macOS and Linux are untested for the desktop app.
- The installer is unsigned and not published; run from source for now.
- Real multi-device hosting, real microphone capture and every editor or agent version have not all been tested on clean machines.
- A few tests depend on timing and can fail on a busy PC; running them again passes.

## License

MIT. See [LICENSE](LICENSE).
