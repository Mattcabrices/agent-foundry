# Agent Foundry

One task board for coding agents. Foundry hands a task to **Codex**, **Claude Code**, **DeepSeek** (or any
Anthropic-compatible model), runs it in an isolated git worktree, has a *different* agent review it, runs your
tests, and only merges when you approve.

```
foundry auto "Add rate limiting to the /orders endpoint" -a codex -r claude

  ├─ new branch + worktree  foundry/7-add-rate-limiting-to-the-orders
  ├─ codex implements       (headless `codex exec`)
  ├─ npm test               (test gate)
  ├─ claude reviews diff    (read-only, must say VERDICT: APPROVE)
  ├─ codex fixes feedback   (up to N rounds)
  └─ stops ── you run `foundry approve 7` to merge
```

## Install

**Option A: single executable (no Node needed to run it).**

```powershell
cd agent-foundry
npm install
npm run build          # -> dist\foundry.exe  (npm run build:linux / build:mac to cross-compile)
```

Copy `dist\foundry.exe` to a folder on your PATH, e.g. `%USERPROFILE%\bin`.

**Option B: from source.** Requires Node 23.6+, which runs the TypeScript directly with no build step.

```powershell
npm install
npm link               # puts `foundry` on your PATH
```

Either way you also need git and whichever agent CLIs you use.

## Desktop app

Version 0.4.1 (2026-12-09): conversations stay open between turns and after applying changes. Keep replying in the same session; there is no need to merge into main to continue. Applied sessions retain their worktrees and stay in the sidebar until you archive them. Older merged sessions can also resume. Usage-limited helpers are disabled only for that conversation; Session helpers lets you change the choice later. Lead history and helper choices survive app restarts. The desktop build and installer have been rebuilt; see `HANDOFF.md` for validation and remaining integration checks.

A windowed app on the same engine as the CLI (both share `src/`), laid out like Claude Code so moving between them is easy:

| Claude Code | Agent Foundry |
|---|---|
| Session list in the sidebar | **Sessions**: each task is a session, with a status dot and "ready to merge", "changes requested", etc. |
| New session (Ctrl+N), prompt box with model / mode chips | **New session**: chips for *Single agent / Lead (team)*, agent, flow (build → test → review, build only, plan into tasks) and review mode |
| Conversation with collapsible tool use | The task's prompt is your first message. Agent replies render as Markdown, and tool use is summarised ("Read 3 files · Ran npm test") |
| Reply to continue the session | **Reply box**: your message goes back to the agent, which resumes its own session. Tests and review then re-run |
| Diff pane on the right | **± Changes** (Ctrl+Shift+D) and **ⓘ Details** (review, runs, branch) in a right pane |
| Open in editor | **Open in… VS Code / File Explorer / Terminal**, opening the task's worktree |
| PR card when work is ready | **Merge card**: Merge, Re-check, Review, Run tests, Sync, Reject, with the same gates as the CLI |

**Team setup** (the ⚙ Customize chip, or "Custom setup…" in the mode chip on the new-session screen) lets you choose
single agent or a team with a lead (Claude, Codex, Gemini or DeepSeek), the lead's model and effort, which workers to use with their model and effort, specific helper jobs, delegation level and a preference for plan credits,
routing per task kind, and the reviewer, review mode and fix rounds. Use the setup for **this session**, **save it as a
preset** (it then appears in the chip), or **make it the project default**. Every agent shows who pays for it (Claude,
ChatGPT or Google AI plan, or `$` API credits), and a "What this uses" box spells out the runs a task will take.
**Usage** shows today’s and this week’s tokens and runs per agent, including new desktop lead turns, along with configuration availability and on-demand Gemini quota. It shows today’s dollars for API agents. Token trends do not imply remaining plan headroom. It also shows today’s tokens per agent (plan-billed agents report $0, so tokens are the honest measure) and dollars
for API-billed ones. It flags estimates that come from the wrong price list.

Also: **Lead** (a session where the selected agent requests approved delegation to the other agents through Foundry's MCP tools; the
tasks it starts appear in the sidebar), **Plans**, **Settings**, **Agents**, **Spend** and **Memory**. Shortcuts:
Ctrl+N new session, Ctrl+K search, Ctrl+B sidebar, Ctrl+Shift+D changes. While the current session is working, Esc or Ctrl+C (without selected text) stops it; otherwise Esc closes the pane. Enter sends and
Shift+Enter adds a line.

```powershell
npm run gui          # build and open it from source
npm run gui:dist     # build the Windows installer: release\Agent Foundry Setup <version>.exe
```

The installer adds Start-menu and desktop shortcuts. Projects you add are remembered in `~/.foundry/gui.json`.

## Quick start

```powershell
cd C:\path\to\your\repo
foundry init                # creates .foundry/config.json + .foundry/memory.md
git add .foundry; git commit -m "Add Agent Foundry config"
foundry agents --ping       # checks each agent can actually answer
foundry auto "Describe the change you want"
foundry dash                # or drive everything from the dashboard
```

## Dashboard

`foundry dash` opens a full-screen terminal dashboard. It doesn't use a browser and it's built into the same executable.

```
 ◆ Agent Foundry  myrepo · main · 2 open · claude codex deepseek ⠹ working
╭ Tasks ─────────────────────────────╮╭──────────────────────────────────────────────╮
│›⠹ #4  codex   TR write Add rate li…││ #4 running Add rate limiting to /orders      │
│ ● #3  claude  TR Fix login redirect││ foundry/4-add-rate-limiting  ← main@1a2b3c4  │
│                                    ││ codex  tests –  review –  …                  │
│                                    ││ ── live feed ──────────────────────────────  │
│                                    ││ › Implementing with codex…                   │
│                                    ││ codex $ npm test → 0                         │
╰────────────────────────────────────╯╰──────────────────────────────────────────────╯
 n new · a auto · r review · t test · f fix · d diff · ⏎ info · A approve · x reject …
```

* Left: every task, with a live spinner while an agent works, plus gate letters (**T**ests, **R**eview, or **S** for a
  self-check) in green or red.
* Right: the selected task's branch, gate status, recent runs and cost, plus a **live feed** of what the agent is doing.
* Keys: `n` new task, `a` auto task (Tab picks the writer agent, Shift+Tab the reviewer, Ctrl+R the review mode),
  `r` review, `t` test, `f` fix, `u` sync, `d` diff viewer, `Enter` details (prompt, every run summary, full review),
  `A` approve (confirms; offers force when gates fail), `x` reject, `p` plan, `P` plans, `s` **settings**, `m` add to
  memory, `v` show merged/rejected, `?` help, `q` quit.
* Several tasks can run at once. Each one has its own worktree, and the task list is protected by a file lock.
* The feed comes from `.foundry/state/runs/<id>/events.jsonl`, so tasks started from the CLI in other terminals show
  up live as well.
* If you quit while agents are running, it asks first and then stops them. Runs whose process died (for example a
  closed terminal) are marked failed automatically.

### Settings screen (`s`)

Edit the project's team without touching JSON:

* **Team:** lead/planner, default writer, default reviewer, review mode, approval requirements, test command, fix
  rounds, parallel plan steps.
* **Agents:** on/off per agent, plus presets ("all agents", "codex only", "claude only", "deepseek only"). A preset
  sets the roles and routes every kind to that agent. Model (←/→ cycles known models, including the ones your Codex
  account offers; Enter types one) and effort for each agent.
* **Routing:** task kind → agent. **Budgets:** per task, per run, daily per agent.
* Every value is tagged **[repo]** (`.foundry/config.json`), **[user]** (`~/.foundry/config.json`) or **[default]**
  (built in). A change is written back to the layer it came from: team, routing and budgets to the repo, and an
  agent's model/effort to wherever it's set (your user config if it's defined there). Del resets a value to the
  inherited one.
* `p` pings every enabled agent with the settings on screen, saved or not. Save (`S`) validates first: roles must
  point at usable agents, numbers must be valid, and any agent whose model, effort or on/off state changed is pinged,
  so a bad model id is caught before it's written. If something fails, `S` again saves anyway.

## Commands

| Command | What it does |
|---|---|
| `foundry run <prompt> [-a agent]` | New task in its own worktree; the agent implements it and Foundry commits the result |
| `foundry auto <prompt> [-a agent] [-r reviewer] [--rounds n]` | Implement → test → cross-review → fix loop. Never merges on its own |
| `foundry review <id> [-r agent]` | Another agent reviews the diff, read-only |
| `foundry fix <id> [-a agent] [-m "..."]` | Address review notes, failing tests, or extra instructions in the same worktree. Can be a different agent |
| `foundry test <id>` | Run `testCommand` in the worktree |
| `foundry sync <id> [-a agent]` | Merge your current branch into the task. The agent resolves any conflicts, then the task is re-tested and re-reviewed |
| `foundry list` / `show <id>` / `diff <id> [--stat]` | Inspect tasks, run history, summaries, cost/tokens |
| `foundry approve <id> [--force]` | Merge into your current branch if gates pass, then clean up |
| `foundry reject <id>` | Delete the worktree and branch |
| `foundry memory` / `memory add "<fact>"` | Shared memory that is given to every agent |
| `foundry memory sync` | Write the memory into `AGENTS.md` / `CLAUDE.md` so agents see it outside Foundry too |
| `foundry plan <request> [-p planner] [-a agent] [--run]` | Planner splits a big request into routed tasks (see below) |
| `foundry plan list` / `plan show <id>` / `plan run <id> [--only 1,3]` | Inspect and run plans |
| `foundry spend` | Spend today and all-time per agent, against your caps |
| `foundry dash` | Terminal dashboard (see above) |

Prompts can be text, `-` (stdin), or `-f task.md`.

## Agents

Agents are defined in `.foundry/config.json`. There are three drivers (`kind`):

* **`codex`** runs `codex exec --json`. It writes with `--sandbox workspace-write` and reviews with `read-only`.
* **`claude-code`** runs `claude -p --output-format stream-json`. Claude writes with `bypassPermissions` (it can run any
  command, so tests and project scripts work headless); DeepSeek keeps `acceptEdits` plus an allow-list. Reviews use
  `dontAsk` and read-only tools.
* **`antigravity`** (Gemini) writes with `--sandbox --dangerously-skip-permissions`: commands run without asking, inside
  agy's sandbox. Set `permissionMode: "accept-edits"` for edits only. Reviews use `--sandbox`. **Any Anthropic-compatible endpoint uses this driver**
  by overriding env, which is how DeepSeek gets Claude Code's full file and shell tooling.

### Setup per agent

* **Codex:** already works if `codex` is logged in.
* **Claude:** runs in its **own CLI profile** (`profileDir`, at `~/.foundry/profiles/claude`), and Foundry strips any
  `ANTHROPIC_*` variables before starting it. So a shell set up for DeepSeek can't turn "claude" into DeepSeek, and both
  work from the same terminal. The desktop app's sign-in doesn't carry over to the CLI, so sign in once:
  ```powershell
  foundry login claude      # Claude Code opens: type /login, sign in with your Claude account, then /exit
  ```
* **DeepSeek:** uses the `claude` CLI pointed at DeepSeek (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_MODEL`, ...).
  The easiest setup is to keep those lines in a file, the same `$env:NAME="value"` lines you'd paste into PowerShell,
  and point the agent at it in your **user config** `~/.foundry/config.json`:
  ```json
  { "agents": { "deepseek": { "envFile": "~/.config/foundry/deepseek.env" } } }
  ```
  Foundry applies the file to the DeepSeek agent only, so real Claude never sees it, and it works from any shell and
  the dashboard. Without an envFile, Foundry uses the shell's variables. Either way it checks that `ANTHROPIC_BASE_URL`
  points at DeepSeek before using the agent.
  If you'd rather have Foundry set the endpoint itself from a `DEEPSEEK_API_KEY`, use the `DEEPSEEK_API_KEY_AGENT` block
  from `src/config.ts` as the `deepseek` entry.
* `foundry agents --ping` confirms each agent answers, and shows **which model answered**. That's a quick way to catch
  an agent that's pointed at the wrong endpoint.

On Windows, Claude Code runs commands through its `PowerShell` tool, so Foundry automatically adds a `PowerShell(...)`
rule for every `Bash(...)` rule in `allowedTools`. You only need to write the Bash form.

**User config** (`~/.foundry/config.json`) holds machine-specific agent settings (env files, profiles, commands) and is
merged into every repo's `.foundry/config.json`, agent by agent, so paths and keys stay out of committed config.

Any agent can get its own `profileDir` (as `CLAUDE_CONFIG_DIR` for claude-code, `CODEX_HOME` for codex), `envFile`,
`unsetEnv`, `expectEnv`, or `"enabled": false`.

**Reviewer choice:** the configured `defaultReviewer` if it's usable and didn't write the code. Otherwise another usable
agent. If none is available, the writer reviews its own work in a fresh session, and the feed says so.

Adding another model (Kimi, GLM, a local Ollama behind an Anthropic-compatible proxy, ...) means copying the
`deepseek` block and changing the URL, key variable and model name.

## Lead mode: choose the agent that runs the team

```powershell
foundry lead                          # configured planner/lead with Foundry MCP tools
foundry lead -a codex "Add X with tests" # Codex as lead
foundry lead "Add X, with tests and docs"
foundry lead --model fable "..."      # Fable 5.2 as lead for a hard one (about 2x the usage of Opus)
```

`foundry lead` uses the configured planner, or `-a <agent>`, with session-local Foundry MCP wiring. Claude/DeepSeek use Claude Code; Codex uses its MCP configuration; Gemini uses Antigravity session settings. The lead receives the worker list, billing labels, specific helper jobs, delegation level, and plan-credit preference. Gemini MCP settings and all live lead integrations still need validation.

`delegate` creates a proposal, **not a running task**. Review its helper, instructions, review settings and dependencies in the GUI delegation queue, then choose **Approve and start** or **Deny**. An approved task gets its own worktree, tests/review according to the proposal, and a visible session. A request id is distinct from a task id. Merging still requires a separate human decision.

Workers can request further helpers by writing a new JSON proposal in `.foundry/state/delegations/<unique-name>.json` inside their worktree:

```json
{"agent":"codex","title":"Add tests","prompt":"Complete task, required context and acceptance criteria"}
```

The GUI snapshots each proposal and requires approval before launch. Worker-requested children start from project HEAD; include all needed context in the prompt. Parent/child links are visible in Sessions. Stop cascades from a parent to its children. Direct nested CLI launches and invisible native children are excluded from the worker instructions; this is an orchestration policy, not an OS security boundary.

MCP tools: `agents`, `delegate`, `wait`, `status`, `diff`, `fix`, `review`, `sync`, `stop`, `note`, `memory_add`. Merge and reject remain human actions. `foundry mcp` serves these over stdio; delegated launches now require the desktop GUI to approve and run them.

Use **■ Stop** on the working indicator/header or **Stop all** in the sidebar. Partial work is retained. You can keep typing while agents work; notes wait until the current step finishes. A stop holds queued notes until an explicit follow-up resumes the task. CLI equivalents:

```powershell
foundry stop 7
foundry note 7 "Please also cover empty input"
foundry fix 7 -m "Continue with the queued instructions"
```

### Telling Foundry not to use an agent

Writing "keep deepseek off", "don't use gemini", "no codex" or "without claude" in a task prompt, a reply or a lead message turns that agent off for the session (and its helper tasks), exactly like unticking it under Session helpers. The conversation shows a line saying so; tick the agent again to undo.

### Auto-approve helper requests

When an agent asks for a helper (for example Codex asking Claude to review), the request appears under **Helper requests** at the top of the window for you to approve; the bar only shows while something is waiting. Tick **Auto-approve helper requests** in **Settings → Automation** to start them without asking. Auto-approve only starts agents that are enabled for that session, and at most 6 per parent task; anything beyond that waits for you with the reason shown. The setting is saved in `~/.foundry/gui.json` (`autoApproveHelpers`).

### Browser for agents

**Settings → Browser → Browser for agents** gives Claude, DeepSeek and Codex a real browser for their runs (Microsoft's Playwright MCP server, driving the installed Edge with a fresh in-memory profile: none of your cookies or logins). Agents can open pages (for example your dev server), click, type, read and take screenshots; the session's **◫ Browser** pane shows the screenshots, newest first. It runs hidden unless you tick **Show the browser window**. Off by default: web pages can contain text meant to steer an agent. Needs `npm install -g @playwright/mcp` once. For Codex this also opens the web its sandbox normally blocks, since the browser runs outside that sandbox. Not included yet: Gemini (its own browser tools are not available in background runs; Foundry could pass the server through `agy --settings`, as it does for a Gemini lead's Foundry tools, but that is untested) and the lead chat.

### Auto-merge

**Settings → Automation → Auto-merge tasks that pass review** merges a task into the branch it started from as soon as its reviewer approves it (and its tests pass, if the project has a test command) and every approval gate is met. A task started with **Review: none** merges as soon as its gates pass, so with auto-merge on it behaves like Claude Code: the change lands in your folder when the agent finishes. A merge that fails (for example a conflict) leaves the task for you, with the reason in its conversation; **Sync** then brings it up to date and it is merged after the next approval. Saved in `~/.foundry/gui.json` (`autoMergeReady`).

### In the conversation: models, output, /btw and @agent

Like Claude Code, the composer understands a few commands. Type `/` or `@` to see suggestions; Tab completes the first one. The working line shows the agent, model and effort in use (for example "claude (claude-haiku-5-5 · low) is working").

| You type | What happens |
|---|---|
| `/btw why is it touching utils.js?` | A side question. Another agent (or `/btw @gemini …`) answers read-only from the task's prompt, changes and recent activity. The worker is not interrupted and nothing in the task changes. The answer shows as an aside. Also in the lead chat. |
| `@codex add tests for the edge cases` | This message goes to codex. While another agent is working it is queued and delivered after the current step. In the lead chat the lead is told to delegate it to that agent. |
| `/stop` | Stop the current step (same as Esc, Ctrl+C or ■ Stop). |
| `/review [agent]`, `/test`, `/recheck` | Review, run tests, or run the full test/review/fix loop. |
| `/model <name>`, `/effort <level>` | Model and effort for your next reply. The chips next to the agent picker do the same. |
| `/plan <request>` | Plan mode for one message: the agent investigates and replies with a numbered plan without changing anything; your next reply is the go-ahead. `/plan` alone, or Shift+Tab in the box, toggles plan mode. |
| `@path/to/file` | Mention a project file. Typing `@` suggests files (and agents at the start of a message). |
| `/clear` (or `/new`) | Start a new session, like Ctrl+N; this one stays in the sidebar. |
| `/diff`, `/cost` | Open the Changes pane; show what the session has cost per agent. |
| `/undo` | Undo the last change in the session (like Claude Code's rewind): drops the newest commit on the task branch, before it is applied. Recoverable with `git reflog`. |
| `/help` | List the commands. |

More Claude Code habits that work here:

- **Up / Down** in an empty box (or at its start) walks through your earlier prompts.
- **Paste or drop a screenshot** into the box: it is saved under `~/.foundry/attachments/` and referenced as `[image: path]`, which agents open to look at it. Your message shows it as a thumbnail (click for full size).
- The **lead** has plan mode too (Shift+Tab or `/plan`: it proposes a plan without starting tasks), and a notification when its turn finishes in the background.
- A **queued message** can be taken back to **edit** or **removed** before it is delivered; a turn that ended in an error shows **Retry** (sends your last message again); hover a message for its time.
- **Right-click a session** in the sidebar for Rename, Archive, Open folder and Copy branch name. Codex reasoning summaries, when it reports them, show as **✻ Thinking** too.
- **Esc Esc** while the agent is idle offers to undo the last change, like Claude Code's rewind (same as `/undo`).
- **Replies stream in as they are written** for Claude, DeepSeek, Gemini and the lead, like Claude Code. Codex streams too if you turn on **Settings → Agents → codex: streaming (experimental)** (`"streaming": true` on the agent): Foundry then drives Codex through its experimental `codex app-server` protocol, which also reports the real context size and file diffs. Off, the stable `codex exec` driver shows each reply when it is done.
- **Edits show inline** as red/green diffs under the step that made them (Claude, and Codex with streaming on); edits made through a shell command get a **Changed <file>** line with the turn's diff, so every change is visible. And the agent's **to-do list** (Claude's TodoWrite, Codex's plan) is pinned above the box while it works.
- A reply that changes nothing (a question, a plan) does not trigger new tests or a review.
- **Shift+Tab** on the home screen cycles build → build only → plan mode.
- **Copy** buttons appear on code blocks and messages on hover; **double-click a session title** to rename it.
- A system notification appears when work finishes while the window is in the background.
- **Settings → Appearance**: Dark (default), Light, or Match system.
- Agent messages render **tables, quotes, rules, italics and strikethrough**; Claude's reasoning shows as a collapsed **✻ Thinking** line.
- The sidebar groups sessions into **Working, Today, Yesterday, Previous 7 days, Older**.
- **Ctrl+/** lists the keyboard shortcuts. New sessions get **short titles** (no greeting, first sentence, up to 60 characters); double-click to rename.
- **Ctrl+F** finds text in the conversation (Enter / Shift+Enter for next / previous, Esc to close).
- **Drag a file** from Explorer into the box to mention it by path (`@C:/…`); dropped images are referenced as `[image: path]`.
- The session header shows the **context size** of the agent's latest turn (for example `27k ctx · 3%`), like Claude Code's context readout (Claude-driven agents; Codex does not report it).

Click **show output** on the working line to see the step in progress and what it has printed so far. In finished turns, expand a tool summary and click any step marked ▸ to see its output (command output for Codex, tool results for Claude).

CLI: `foundry btw 7 "which file holds the parser?" [-a gemini]`.

## Plans: one request, several agents

```
foundry plan "Add CSV export to reports, with tests, and document it" --run

  planner (claude) reads the repo and returns tasks with a kind and dependencies:
    1. implement  → codex      Add CSV export endpoint
    2. tests      → codex      Tests for CSV export          (after 1, stacked on 1's branch)
    3. docs       → deepseek   Document CSV export           (after 1)
  steps 1 runs; when it passes review + tests, 2 and 3 start in parallel
  every step goes through the full auto loop (implement → test → cross-review → fix)
  then: foundry approve <1> → <2> → <3>   (dependencies must be merged first)
```

* **Routing** comes from `routing` in the config (`implement`, `fix`, `tests`, `refactor`, `docs`, `bulk` → agent).
  If an agent can't be used (not installed, missing key), the step falls back to `defaultAgent`, and the plan shows why.
  `-a agent` sends every step to one agent.
* **Without `--run`** you get a draft. The step prompts are in `.foundry/state/plans/<id>.json`; edit them if you like,
  then `foundry plan run <id>`.
* **Dependent steps are stacked:** a step's worktree starts from its dependency's branch, and any further dependencies
  are merged in. So it builds on code that isn't merged yet, and its diff and review cover only its own changes.
  `approve` refuses a stacked task until its dependencies are merged.
* **Conflicts are resolved by agents, not dropped on you.** If a dependent step's dependencies conflict with each
  other, the step's agent resolves the conflict in a separate `resolve` run first. Foundry commits the merge, and the
  task's diff starts after it. If a sibling merged first and a task no longer merges cleanly, `approve` tells you to
  run `foundry sync <id>` (`u` in the dashboard): the agent merges your branch in, resolves the conflicts, and the
  task is re-tested and re-reviewed before you approve it.
* Up to `maxParallel` steps run at once. Re-running a plan (`plan run <id>`) is safe and picks up where it stopped:
  steps not yet started begin, tasks that stopped short (unreviewed, or changes requested) go through the loop again,
  and steps that failed outright are cleaned up and retried.
* In the dashboard: `p` asks for the request, shows the plan, and `y` runs it. `P` lists plans.

## Sessions

When `fix` goes to the agent that wrote the code, Foundry **resumes that agent's own session** (`claude --resume`,
`codex exec resume`) and sends only the feedback. The agent keeps its context, and the run is faster and cheaper.
If the resume fails straight away, Foundry starts a fresh session with the full prompt instead. Turn this off with
`"resumeSessions": false`.

## Budgets

```json
"budget": { "perTaskUsd": 2, "perRunUsd": 0.75, "dailyUsd": { "claude": 10, "deepseek": 3, "*": 5 } }
```

* Before every run, Foundry checks the task's total spend and the agent's spend today. If a cap is reached, the run is
  refused before anything changes. An `auto` loop or plan step stops cleanly with the reason.
* Claude Code also gets `--max-budget-usd` set to the smallest remaining cap, so it stops mid-run. Codex has no
  mid-run cap, so it's checked between runs.
* Cost comes from the agent: Claude Code reports USD. For agents billed by token (DeepSeek, OpenAI API keys), add
  `"pricing": { "inputPerMTok": …, "cachedInputPerMTok": …, "outputPerMTok": … }` to the agent with your provider's
  current prices, and Foundry estimates cost from token counts. Subscription-billed runs show notional or zero cost.
* `foundry spend` shows the totals, and the dashboard header shows today's spend.

## Review modes

| Mode | What happens | Extra cost per task |
|---|---|---|
| `cross` (default) | A **different** agent reviews the diff in its own read-only run | one review run per round |
| `self` | The writer checks its own diff against the task in the **same turn**, runs the checks, and ends with `VERDICT: APPROVE / CHANGES_REQUESTED`. Foundry reads that verdict from the write run itself | none beyond the agent's own checking |
| `none` | Tests only | none |

* Set it per project (`"reviewMode"`, or the settings screen) and per task: `foundry run --review self`,
  `foundry auto --review self`, Ctrl+R in the dashboard's task input, or `reviewMode` on the lead's `delegate` tool.
* Self-checks are labelled as such everywhere ("self-checked by codex", **S** in the dashboard), never as "reviewed".
  `"requireCrossReview": true` makes approval require an independent review regardless of mode.
* If a self-check says `CHANGES_REQUESTED` (or tests fail), the fix round still runs, in the writer's resumed session,
  and the verdict comes from that run too.

## Gates

`foundry approve` refuses to merge unless:

* the task is `ready` and has changes,
* `testCommand` passed (when `requireTests` is true),
* a reviewer (or, in `self` mode, the writer's self-check) returned `VERDICT: APPROVE` (when `requireReview` is true;
  `requireCrossReview` accepts only an independent review),
* tasks it is stacked on are already merged,
* the merge into your branch is clean. On a conflict nothing changes, and `foundry sync <id>` fixes it.

Any new commit from `fix` clears earlier test and review results. `--force` overrides the gates.

## Where things live

* `.foundry/config.json`: committed. Holds only this project's **overrides** on top of Foundry's defaults (agents
  merge key by key, so you can change one setting of a built-in agent).
* `~/.foundry/config.json`: your machine's agent settings (env files, models, effort), merged into every repo.
* `.foundry/memory.md`: committed, so every worktree and agent sees it. `memory sync` also
  writes a marked block into `AGENTS.md` / `CLAUDE.md`; text outside the block is left alone.
* `.foundry/state/`: gitignored. Holds `tasks.json` (lock-protected) and `runs/<id>/` (each prompt, the agent's raw JSONL log,
  summaries, test logs, and `events.jsonl`, the live feed), plus `plans/<id>.json` and `plans/<id>/` (planner logs).
* Worktrees: `~/.foundry/worktrees/<repo>-<hash>/<id>-<slug>`, outside your repo so test runners don't pick them up.

## Code map

```
src/cli.ts           argument parsing + terminal output
src/foundry.ts       orchestration core (run / review / fix / test / auto / plan / runPlan / gates / approve / reconcile)
src/budget.ts        cost estimation, spend summaries, cap checks
src/dash/            terminal dashboard (Ink): app.ts (UI + keys), settings.ts (settings screen), feed.ts (tails events.jsonl)
src/mcp.ts           MCP server exposing Foundry to a lead agent (foundry mcp / foundry lead)
src/agents/          one adapter per driver: claude.ts, codex.ts
src/prompts.ts       write / review / fix / resume / planner prompts, verdict + plan parsing
src/git.ts           worktrees, commits, merges
src/store.ts         task + plan state (JSON, lock, atomic writes)
src/proc.ts          cross-platform process spawning (Windows .cmd shims, timeouts, kill tree, stop-all)
scripts/build.ts     Bun single-executable build (CLI)
gui/                 desktop app: main.ts (Electron main + IPC API + lead sessions), preload.ts, renderer/ (React UI)
scripts/build-gui.mjs  esbuild bundle for the desktop app; electron-builder config lives in package.json
src/lead.ts          lead-session launch (shared by `foundry lead` and the desktop lead chat)
src/settingsModel.ts settings rules without UI (sources, write-back layers, presets, validation)
```

## Roadmap

**Phase 1: CLI core (done).** Adapters for Claude/Codex/DeepSeek, worktrees, cross-agent review, test gate,
approval gate, shared memory, run logs, cost/token tracking.

**Phase 2: dashboard + single executable (done).** `foundry dash` terminal UI, `foundry.exe` via Bun, safe parallel
tasks (file lock), a live event feed shared across processes, cleanup of dead runs, automatic cross-reviewer selection.

**Phase 3: smarter coordination (done).** `foundry plan` with kind-based routing, parallel and stacked steps; session
resume on `fix`; `memory sync` into AGENTS.md/CLAUDE.md; budgets (per task, per run, daily per agent) with token-based
cost estimates; `foundry spend`; plan support in the dashboard.

**Phase 3.5: lead mode and settings (done).** `foundry lead` (Opus delegates to workers through MCP tools),
`foundry mcp`, per-agent effort, self-check review mode, dashboard settings screen, repo/user config layering.

**Desktop app (done).** Electron GUI over the shared core: projects, tasks, transcript, diffs, actions, lead chat,
plans, settings, agents, spend, memory; Windows installer.

**Phase 4: integrations.** Push tasks/approvals from a Telegram bot; report agent workloads to a
dashboard; open GitHub PRs instead of local merges.

## Known limitations

* On Windows, Codex's sandbox sometimes blocks its PowerShell commands, and it falls back to slower tools. Runs still succeed.
* The exe is about 115 MB because it includes the Bun runtime.
* The dashboard input is a single line. For long prompts use `foundry run -f task.md` or `foundry plan -f request.md`.
* Codex can't be stopped mid-run by a budget; caps apply between its runs.
* A plan's steps are approved one by one. There's no "approve whole plan" yet.
