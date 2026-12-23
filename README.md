# AgentX

[![Release](https://img.shields.io/github/v/release/MeteorSkyOne/AgentX?display_name=tag)](https://github.com/MeteorSkyOne/AgentX/releases/latest)
[![Build](https://github.com/MeteorSkyOne/AgentX/actions/workflows/release.yml/badge.svg)](https://github.com/MeteorSkyOne/AgentX/actions/workflows/release.yml)
[![CI](https://github.com/MeteorSkyOne/AgentX/actions/workflows/ci.yml/badge.svg)](https://github.com/MeteorSkyOne/AgentX/actions/workflows/ci.yml)

**AgentX** is a self-hosted control plane for AI coding agents. It runs Claude Code and Codex CLI agents on your own machine, organizes their work into projects and channels, and streams everything to a single web UI in real time.

Think of it as a chat workspace where every teammate is an agent: give each one a working directory, talk to them in channels, `@mention` them in forum posts, let them ask you questions, and watch their tool calls, subagents, and diffs as they happen.

- **Single binary.** The standalone v2 server embeds the React frontend and Bun runtime. Download, run, open a browser.
- **Bring your own CLI.** AgentX drives the official `claude` and `codex` command-line tools, so it uses the subscriptions and credentials you already have.
- **Local first.** SQLite storage under `~/.agentx-v2`, no external services required.

## Contents

- [Features](#features)
- [Agent runtimes](#agent-runtimes)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Keeping AgentX up to date](#keeping-agentx-up-to-date)
- [CLI reference](#cli-reference)
- [Development](#development)
- [Architecture](#architecture)
- [Contributing](#contributing)

## Features

### Agents and conversations

- **Multiple agents side by side.** Bind any number of Claude Code, Codex, or test agents to a channel. Each agent has its own kind, model, effort, fast mode, YOLO mode, environment variables, and description.
- **Text and forum channels.** Text channels are one running conversation. Forum channels hold posts, each with its own thread; mentioning `@agent` in a post scopes it to those agents only.
- **Persistent sessions.** Persistent runtimes keep the agent process alive between turns, so context survives and every turn starts instantly.
- **Interactive questions.** When an agent calls `AskUserQuestion` (Claude) or `requestUserInput` (Codex), the question appears in the chat with clickable options and a free-text field. The answer is routed straight back to the process.
- **Live streaming.** Assistant text, thinking, tool calls, and subagent lifecycles stream over WebSocket. Subagent work is grouped under the call that spawned it and can be stopped from the UI.
- **Message queue and steering.** Queue messages while an agent is busy, then steer or cancel them before they are sent.
- **Failure diagnostics and retry.** Failed runs show the underlying reason and can be retried in place.
- **Slash commands.** `/new`, `/stop`, `/compact`, `/plan`, `/init`, `/model`, `/effort`, `/commit`, `/push`, `/review`, and more, with `@handle` targeting and composer autocomplete.
- **Team runs.** Multi-agent collaboration with leader/worker phases and per-channel batch and run budgets.
- **Skills.** Agent skills discovered from `SKILL.md` files in the workspace and agent home are listed per conversation.
- **Provider usage.** Per-model usage windows for Claude, Codex, and Antigravity are shown in the UI so you can see how much of a plan is left.

### Workspaces

- **File browser and editor.** Browse, search, create, rename, delete, and edit files in each agent's working directory with a Monaco editor. Hidden files can be toggled. Images are previewed inline.
- **Git view.** Status, diff, and history for the workspace repository.
- **Integrated terminals.** PTY-backed shells inside each workspace, with reconnect replay and per-workspace session limits.
- **Attachments.** Attach files and images to messages and posts with upload progress and no fixed size limit.
- **Diagrams and math.** Markdown rendering with KaTeX, Mermaid diagrams in the browser, and D2 diagrams rendered through the D2 CLI with a server-side SVG cache.

### Projects and automation

- **Roadmap.** Per-project stages and tasks with ordering and completion tracking.
- **Scheduled tasks.** Cron-driven tasks per project: post a prompt into an existing conversation, open a new forum post on every run, or run a shell command in a workspace. Each task can reset agent context before running and mute notifications. Every run is recorded with status, timing, output, and a link to the resulting post.
- **Notifications.** Organization-level webhooks with HMAC-SHA256 signing and URL templating, plus browser native notifications when an agent replies while the tab is inactive.
- **Metrics.** Token and run metrics at the conversation, channel, and project level.

### Operations

- **Self-update.** Check for and install new AgentX releases from Settings, on demand or on a daily schedule. Choose the `release` or `dev` channel.
- **Runtime updates.** Check for and install Claude Code, Codex, Pi, and Antigravity CLI updates from Settings, optionally on a daily schedule.
- **TLS.** Optional HTTPS with certificate and key paths managed from the UI or `config.toml`. A restart button reloads certificates without touching the shell.
- **Auth.** Username and password login with 30-day hashed API sessions. First-run setup is protected by a one-time setup token.

## Agent runtimes

| Kind | Mode | Backed by |
|------|------|-----------|
| `fake` | Ephemeral | Built-in echo agent for testing the UI without any CLI |
| `claude` | Ephemeral | `claude --print --output-format stream-json`, one process per turn |
| `codex` | Ephemeral | `codex exec --json`, one process per turn |
| `claude-persistent` | Persistent | Long-lived Claude Code process speaking stream-json over stdin/stdout, with a permission-prompt tool for interactive questions |
| `codex-persistent` | Persistent | Long-lived `codex app-server` process speaking JSON-RPC 2.0 over stdio |
| `pi` | Persistent | Long-lived [`pi --mode rpc`](https://pi.dev) process speaking JSONL over stdio; sessions are stored under `$AGENTX_DATA_DIR/pi-sessions`. A bundled extension adds user questions, step progress, plan mode and YOLO-off command confirmation |
| `agy` | Persistent | Long-lived Antigravity `agy acp` process speaking Agent Client Protocol (JSON-RPC 2.0 over stdio), with native session resume, thinking/effort levels, permission prompts, plan updates, subagent and background task/wakeup tracking, and usage limits |

Persistent processes are managed by a process pool with turn-based coordination, idle reaping (30 minutes by default), and graceful shutdown. The persistent kinds are recommended for day-to-day use.

## Getting started

### Prerequisites

- A Linux, macOS, or Windows machine (amd64 or arm64).
- For real agents, the CLI you want to use, installed and authenticated:
  - [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (`claude`)
  - [Codex CLI](https://github.com/openai/codex) (`codex`)
  - [Pi](https://pi.dev) (`pi`); install [pi-subagents](https://pi.dev/packages/pi-subagents) with `pi install npm:pi-subagents` if you want pi agents to delegate to subagents
  - Antigravity CLI (`agy`), authenticated with `agy auth login`
- Optional: the [D2](https://d2lang.com) CLI if you want `d2` code blocks rendered as diagrams.

You can start with the `fake` runtime and add real agents later.

### 1. Install

Download the archive for your platform and `SHA256SUMS` from the same [stable release](https://github.com/MeteorSkyOne/AgentX/releases/latest) or [rolling dev build](https://github.com/MeteorSkyOne/AgentX/releases/tag/dev). The instructions below cover v2. Until the first v2 tag, use the dev build to try v2.

```sh
# Linux amd64, rolling dev. For stable builds use releases/latest/download.
set -e
base=https://github.com/MeteorSkyOne/AgentX/releases/download/dev
curl -fsSLO "$base/agentx-linux-amd64.tar.gz"
curl -fsSLO "$base/SHA256SUMS"
grep '  agentx-linux-amd64[.]tar[.]gz$' SHA256SUMS | sha256sum --check -
tar -xzf agentx-linux-amd64.tar.gz
install -Dm755 agentx "$HOME/.local/bin/agentx"
export PATH="$HOME/.local/bin:$PATH"
agentx --version
```

Available archives: `agentx-linux-amd64.tar.gz`, `agentx-linux-arm64.tar.gz`, `agentx-darwin-amd64.tar.gz`, `agentx-darwin-arm64.tar.gz`, `agentx-windows-amd64.zip`, `agentx-windows-arm64.zip`.

To build from source instead, see [Development](#development).

### 2. Run the server

```sh
agentx start
```

On first start AgentX creates `~/.agentx-v2/`, listens on `http://127.0.0.1:3000`, and prints an initial admin setup token. You can set `AGENTX_ADMIN_TOKEN` before setup. Use `--host` and `--port` to change the bind address.

If you used the older Go build, back up the old database first. Import into a separate database with `agentx migrate-v1 <v1.db> --to <new-v2.db>` before starting v2 with `agentx start --db <new-v2.db>`. See the [migration guide](docs/architecture/RFC-002-v1-migration.md).

### 3. Create the admin account

Open `http://127.0.0.1:3000`, paste the setup token, and choose a username and password. The token is only accepted until the first admin exists.

### 4. Add a project, a channel, and an agent

1. **Create a project** from the sidebar.
2. **Create a channel** inside it. Pick *Text* for a continuous conversation or *Forum* for posts.
3. **Create an agent** under Agents. Choose its kind (`claude-persistent`, `codex-persistent`, ...), a model, and a **workspace directory** that the agent will work in.
4. **Bind the agent** to the channel from the channel's Members panel.
5. Send a message. Use `@handle` to address a specific agent and `/` for slash commands.

### 5. Optional: enable HTTPS

Open **Account & Workspace Settings → System & Updates**, configure the HTTPS port and certificate, save the settings and restart.

## Configuration

In v2, server and update settings are stored in the instance database. Use **System & Updates** to edit them.

### Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `AGENTX_HOST` | `127.0.0.1` | Listen address |
| `AGENTX_PORT` | `3000` | HTTP port |
| `AGENTX_DATA_DIR` | `~/.agentx-v2` | Instance data directory |
| `AGENTX_DB_PATH` | `$AGENTX_DATA_DIR/agentx.db` | SQLite database file |
| `AGENTX_ADMIN_TOKEN` | random | One-time setup token used to create the first admin |
| `AGENTX_DEFAULT_AGENT_KIND` | `fake` | Default runtime for new agents: `fake`, `claude`, `codex`, `claude-persistent`, `codex-persistent`, `pi`, `agy` |
| `AGENTX_DEFAULT_AGENT_MODEL` | | Default model for new agents |
| `AGENTX_CLAUDE_COMMAND` | `claude` | Claude Code CLI binary |
| `AGENTX_CLAUDE_PERMISSION_MODE` | `acceptEdits` | `acceptEdits`, `bypassPermissions`, or `plan` |
| `AGENTX_CLAUDE_ALLOWED_TOOLS` | | Comma-separated allowed tool names |
| `AGENTX_CLAUDE_DISALLOWED_TOOLS` | | Comma-separated disallowed tool names |
| `AGENTX_CLAUDE_APPEND_SYSTEM_PROMPT` | | Text appended to the system prompt of every Claude session |
| `AGENTX_CLAUDE_THINKING_DISPLAY` | summarized | Claude `--thinking-display` mode: `summarized`, `omitted`, or `highlights` |
| `AGENTX_CLAUDE_PERSISTENT_IDLE_MINUTES` | `30` | Idle timeout before a persistent Claude process is stopped |
| `AGENTX_CODEX_COMMAND` | `codex` | Codex CLI binary |
| `AGENTX_CODEX_FULL_AUTO` | `true` | Run Codex in full-auto mode |
| `AGENTX_CODEX_BYPASS_SANDBOX` | `false` | Bypass the Codex sandbox |
| `AGENTX_CODEX_SKIP_GIT_REPO_CHECK` | `true` | Skip the Codex git repository check |
| `AGENTX_CODEX_PERSISTENT_IDLE_MINUTES` | `30` | Idle timeout before a persistent Codex process is stopped |
| `AGENTX_PI_COMMAND` | `pi` | Pi CLI binary |
| `AGENTX_PI_PERSISTENT_IDLE_MINUTES` | `30` | Idle timeout before a pi process is stopped |
| `AGENTX_PI_SESSION_DIR` | `$AGENTX_DATA_DIR/pi-sessions` | Where pi stores its session files (`--session-dir`) |
| `AGENTX_PI_APPEND_SYSTEM_PROMPT` | | Text appended to the system prompt of every pi session |
| `AGENTX_PI_TOOLS` | | Comma-separated pi tool allowlist (`--tools`) |
| `AGENTX_PI_EXCLUDE_TOOLS` | | Comma-separated pi tools to disable (`--exclude-tools`) |
| `AGENTX_PI_PROJECT_TRUST` | `approve` | `approve` trusts project-local pi config and extensions, `no-approve` ignores them, empty leaves it to pi's settings |
| `AGENTX_PI_EXTENSION_DIR` | `$AGENTX_DATA_DIR/pi-extension` | Where AgentX writes its bundled pi extension (`ask_user`, `update_plan`, plan mode and YOLO gating); empty disables it |
| `AGENTX_PI_SUBAGENTS_FOREGROUND` | `true` | Set `asyncByDefault: false` in pi-subagents' `config.json` when unset, so subagent progress streams into the AgentX reply |
| `AGENTX_AGY_COMMAND` | `agy` | Antigravity (`agy`) CLI binary |
| `AGENTX_AGY_PERMISSION_MODE` | `accept-edits` | Antigravity permission mode: `agent`, `accept-edits`, `bypass-permissions`, or `plan` |
| `AGENTX_AGY_APPEND_SYSTEM_PROMPT` | | Text appended to the system prompt of every Antigravity session |
| `AGENTX_AGY_PERSISTENT_IDLE_MINUTES` | `30` | Idle timeout before an `agy acp` process is stopped |
| `AGENTX_TERMINAL_SHELL` | `$SHELL` | Shell used for workspace terminals |
| `AGENTX_TERMINAL_IDLE_MINUTES` | `30` | Idle timeout for workspace terminals |
| `AGENTX_TERMINAL_MAX_SESSIONS_PER_WORKSPACE` | `8` | Maximum concurrent terminals per workspace |
| `AGENTX_TERMINAL_REPLAY_BYTES` | `8388608` | Scrollback replayed when a terminal reconnects |
| `AGENTX_SCHEDULED_SHELL_ENABLED` | `false` | Allow `shell_command` scheduled tasks (owner/admin only) |
| `AGENTX_D2_COMMAND` | `d2` | D2 CLI binary for `d2` diagram blocks |
| `AGENTX_D2_TIMEOUT_SECONDS` | `10` | Per-render D2 timeout |
| `AGENTX_D2_CACHE_TTL_MINUTES` | `1440` | D2 SVG cache TTL |
| `AGENTX_D2_CACHE_MAX_ENTRIES` | `256` | Maximum cached D2 renders |

## Keeping AgentX up to date

Open **Account & Workspace Settings → System & Updates** as the instance admin. Check for an update, then install it. Daily updates are opt-in. Fresh dev builds follow the `dev` tag and stable builds follow `release`. A saved channel takes precedence.

The process needs write access to the installation directory. The updater verifies the archive against `SHA256SUMS`, keeps the previous binary as `agentx.old` or `agentx.exe.old`, then restarts automatically. This works for both manual and scheduled updates. Linux and macOS retain the process ID. Windows starts a background process and prints its new PID before exiting. Redirected logs continue in the same files. The original console no longer controls the server. The new server inherits the arguments, working directory and environment.

If the running build predates automatic restart (including `2.0.1-dev.104`), start AgentX once after the first upgrade unless a supervisor does it for you. For a read-only installation, follow the [manual install steps](#1-install).

## CLI reference

```text
agentx start               Start the server
agentx --version           Print the installed version
agentx auth reset-admin    Reset the admin password
    --username <name>      Admin username
    --password-stdin       Read the new password from stdin
```

Reset a forgotten admin password:

```sh
printf '%s\n' 'new-password' | agentx auth reset-admin --username admin --password-stdin
```

## Development

### Requirements

- Use Bun as pinned in `package.json` and the latest Node.js 26.x via `nvm install`. See the [v2 verification guide](scripts/e2e/README.md) for Playwright setup.

### Build and verify the standalone binary

```sh
bun install --frozen-lockfile
bun run verify         # Typecheck, lint, guardrails, tests, isolated build and browser suites
bun run build:bin      # Embed the frontend and runtime in dist/agentx
./dist/agentx start
```

### Releases

After all [CI jobs](https://github.com/MeteorSkyOne/AgentX/actions/workflows/ci.yml) pass for a push to `master`, the [release workflow](.github/workflows/release.yml) builds that commit and updates the `dev` pre-release if it is still the branch head. A pushed `v*` tag publishes a stable release. Use semantic tags such as `v2.1.0` for ordered update checks.

Dev versions use the next patch above the CLI package version and reachable stable tags, followed by `-dev.<run number>+g<short SHA>`. Tagged binaries use the tag without its leading `v`. Every archive goes through the self-update installer before publication. Linux, Windows and Intel Mac runners update a running server through the HTTP API, then verify automatic restart, the original login session, embedded UI, version and update channel. An Intel Mac cross-compiles the Apple Silicon package and checks its ARM64 architecture, code signature, embedded UI and version. Publication requires all six checks and a complete `SHA256SUMS`.

## Architecture

```text
web/                      React 19 · Vite · TypeScript · TanStack Query · Tailwind 4 · Monaco
   │  REST + WebSocket (/api/ws)
cmd/agentx/               Entrypoint, CLI subcommands, logging, TLS servers
internal/httpapi/         Chi router, REST handlers, WebSocket and terminal endpoints
internal/app/             Business logic: auth, conversations, teams, scheduled tasks,
                          roadmap, notifications, terminals, self-update, tool updates
internal/domain/          Types and events
internal/store/sqlite/    SQLite (modernc.org) with Goose migrations
internal/eventbus/        In-memory pub/sub scoped by organization and conversation
internal/runtime/         Runtime interface
   ├── claude/ codex/ fake/           Ephemeral CLI adapters
   ├── claudepersist/ codexpersist/ pi/ agy/   Persistent process runtimes
   └── procpool/                      Process pool with turn coordination
internal/skills/          SKILL.md discovery
internal/config/          Environment variables and config.toml
internal/webdist/         Embedded frontend assets
```

**Data model.** Organization → Projects → Channels → Threads → Messages. Agents bind to channels and run inside Workspaces.

**Event flow.** Agent process → runtime session → app layer publishes to the event bus → WebSocket handler → frontend reducer. Events include run started, output delta, run completed, run failed, input request, and message created.

**API.** All endpoints live under `/api` and require a bearer token except `/api/healthz`, `/api/auth/setup`, and `/api/auth/login`. The frontend is the reference client; the route list in `internal/httpapi` is the source of truth.

## Contributing

Issues and pull requests are welcome.

- Run `bun run verify` before opening a pull request.
- Use [Conventional Commits](https://www.conventionalcommits.org): `type(scope): summary`, with types `feat`, `fix`, `refactor`, `test`, `docs`, `chore`, `build`, or `ci` and scopes such as `api`, `web`, `runtime`, `store`, `config`, or `scripts`.
- Keep unrelated changes in separate commits.
