# Getting Started with Arth

Self-hosted AI development intelligence. Know which AI tool works best — Claude Code, Cursor, Codex, Kiro, or Gemini — task by task, at what cost. A monorepo with 7 packages: a shared toolkit of enterprise-grade workflows, a translator that makes them work in every tool, and an intelligence layer that compares tool performance across your projects.

---

## Table of Contents

0. [Why You Need This](#why-you-need-this)
1. [Overview](#1-overview)
2. [Prerequisites](#2-prerequisites)
3. [Installation](#3-installation)
4. [Quick Start](#4-quick-start)
   - [Updating](#updating) — both install paths covered
5. [CLI Reference](#5-cli-reference)
6. [Clade Reference](#6-clade-reference)
7. [Dashboard](#7-dashboard)
8. [Configuration](#8-configuration)
9. [Multi-Engine Workflow](#9-multi-engine-workflow)
10. [Development](#10-development)
11. [Troubleshooting](#11-troubleshooting)

---

## Why You Need This

AI coding tools are siloed. Claude Code, Cursor, Codex, Kiro, and Gemini each use their own configuration format, run their own sessions, and produce their own logs. If your team uses more than one tool -- and most teams do -- you face three problems: no shared workflows (every tool gets configured from scratch), no performance comparison (you cannot objectively tell which tool is best for which task), and no cost visibility (spending is scattered across tools with no aggregation).

Arth solves this with three layers working together:

1. **claude-agents (The Toolkit)** -- 18 specialized agents, 15+ workflow skills, and 13 quality-gate hooks that give any AI coding tool enterprise-grade workflows: planning teams, implementation squads, QA pipelines, code review, and PR automation. Defined once, installed per-project.

2. **clade (The Translator)** -- Reads the toolkit once and writes it into every AI tool's native config format. Cursor gets `.cursor/rules/*.mdc`, Codex gets `AGENTS.md`, Kiro gets `.kiro/specs/`, Gemini gets `GEMINI.md`. One toolkit, every tool.

3. **arth (The Intelligence Layer)** -- Registers projects, ingests session logs from all tools, scores each tool on quality, cost, speed, and gate pass rate, and shows everything on a retro mission-control dashboard. Generates routing recommendations: "Switch implementation tasks to codex-cli -- 32% cheaper with equivalent quality."

**What you get:** Consistent workflows across all AI tools. Data-driven tool selection backed by real session metrics. Cost tracking and budget visibility. A dashboard that tells you exactly which tool to use for which task type, and why.

---

## 1. Overview

Arth sits on top of the claude-agents toolkit and adds three capabilities:

1. **Project orchestration** -- register projects, track sessions, record outcomes, extract learning patterns
2. **Multi-engine translation** -- translate claude-agents toolkit files to Cursor, Codex, Kiro, and Gemini formats via clade
3. **Dashboard** -- Next.js app showing project status, cost tracking, tool comparisons, and clade sync parity

### The 3-Layer Architecture

```
Layer 1: install.sh (claude-agents)
  Installs agents, skills, and hooks as symlinks into your project's .claude/ directory.
  This is the canonical owner of toolkit files. Arth never modifies .claude/ directly.

Layer 2: clade (AI tool translator)
  Reads the toolkit's portable.manifest and translates agents, skills, and hooks
  into formats for other AI tools:
    Cursor  -> .cursor/rules/*.mdc
    Codex   -> AGENTS.md
    Kiro    -> .kiro/specs/*.md + .kiro/steering/*.md
    Gemini  -> GEMINI.md

Layer 3: arth (orchestrator)
  Registers projects in PostgreSQL, ingests session logs from Claude Code and Codex,
  extracts patterns, tracks costs, and provides a dashboard for visibility.
```

### Package Map

| Package | Description |
|---------|-------------|
| `@arth/cli` | The `arth` command -- project setup, registration, recording, status |
| `@arth/engine` | PostgreSQL-backed orchestration engine (Drizzle ORM, session/event/pattern storage) |
| `@arth/dashboard` | Next.js 15 dashboard on port 3000 |
| `@arth/clade` | The `clade` command -- translates claude-agents toolkit to other AI tools |
| `@arth/shared` | Shared types, config schemas, skill bundles |
| `@arth/orchestrator` | Task decomposition and intelligent dispatch across tools |
| `@arth/mcp` | MCP server for Claude Code integration |

---

## 2. Prerequisites

| Requirement | Version | Check |
|-------------|---------|-------|
| Node.js | 22+ | `node --version` |
| pnpm | 10+ | `pnpm --version` |
| Docker | Any | `docker --version` (for PostgreSQL) |
| Git | Any | `git --version` |
| claude-agents toolkit | Latest | `ls ~/.claude-agents/install.sh` |

**Optional:**

| Requirement | Needed for |
|-------------|------------|
| Claude Code CLI | `arth record claude-code` session ingestion |
| Codex CLI | `arth record codex` session ingestion |
| Cursor | `clade sync --tool cursor` |
| Kiro | `clade sync --tool kiro` |
| Gemini CLI | `clade sync --tool gemini` |

The claude-agents toolkit should be installed at `~/.claude-agents/`. If it is elsewhere, set the `CLAUDE_AGENTS_PATH` environment variable or configure `toolkitPath` in `~/.arth/config.json`.

---

## 3. Installation

### Step 1: Clone the repo

```bash
git clone git@github.com:ArthTech-AI/arth-intelligence-core.git ~/arth
cd ~/arth
```

### Step 2: Install dependencies

```bash
pnpm install
```

### Step 3: Build all packages

```bash
pnpm build
```

This uses Turbo to build all 7 packages in dependency order.

### Step 4: Start the database

```bash
pnpm db:up
```

This starts a PostgreSQL 15 container on port **5433** (not the default 5432, to avoid conflicts with local Postgres). Credentials: `arth:arth`, database: `arth_engine`.

### Step 5: Push the schema

```bash
pnpm db:push
```

This runs Drizzle's schema push to create all tables in the database.

### Step 6: Link the CLI globally (optional)

```bash
pnpm --filter @arth/cli link --global
pnpm --filter @arth/clade link --global
```

After linking, `arth` and `clade` are available as global commands. Without linking, use `npx arth` and `npx clade` from within the monorepo.

---

## 4. Quick Start

### One-shot setup for a project

```bash
arth setup .
```

This single command does everything:

1. **Validates** the project directory and checks Node version
2. **Discovers** the claude-agents toolkit at `~/.claude-agents/` (or `CLAUDE_AGENTS_PATH`)
3. **Prompts** for which categories to install (interactive checkbox) and which AI tools to translate to
4. **Runs install.sh** with your selected categories to install toolkit symlinks
5. **Runs clade sync** if you selected any AI tools (writes `.clade.json` and generates translation files)
6. **Creates .arth.json** in the project root (Arth's per-project config)
7. **Registers** the project in both `~/.arth/config.json` and the PostgreSQL database

### Non-interactive setup

```bash
# Quick start with all default categories, no prompts
arth setup --quick .

# Specific categories + tools, non-interactive
arth setup --categories "core,strategy,development,quality" --tools "cursor,codex" .
```

### What happens after setup

```
your-project/
  .arth.json              <- Arth project config (mode, gates, routing)
  .clade.json             <- Clade translation config (if AI tools selected)
  .claude/
    agents/               <- Symlinks to ~/.claude-agents/agents/
    skills/               <- Symlinks to ~/.claude-agents/skills/
    hooks/                <- Symlinks to ~/.claude-agents/hooks/
    settings.json         <- Hook wiring for Claude Code
  .cursor/rules/          <- Cursor rules (if selected)
  AGENTS.md               <- Codex config (if selected)
  .kiro/specs/            <- Kiro specs (if selected)
  GEMINI.md               <- Gemini config (if selected)
```

### Next steps after setup

```bash
claude                              # Start Claude Code -- toolkit is active
arth status                         # Check all registered projects
arth record all                     # Ingest session logs into the database
arth setup --tools cursor,codex .   # Add more AI tools later
```

---

## Updating

There are two ways Arth gets installed, and so two ways to update. Use the path that matches how you installed.

### Where your data lives

Regardless of which path you took, your data lives in **one place**: a Docker named volume.

| Install path | Volume name | What's inside |
|---|---|---|
| `/otel-setup` (Docker image) | `arthai_data` | All sessions, events, scores, patterns |
| Built from source (this repo) | `arth_postgres_data` (or similar — see your `docker-compose.yml`) | Same |

Your config files (`~/.arth/config.json`, `.arth.json`, `.clade.json`) live on the host filesystem and are never touched by container operations.

> **The only command that destroys data:** `docker compose down -v` (or `--volumes`). The `-v` flag drops the named volume and erases everything. Plain `docker compose down` stops the container but keeps the volume — that's safe and reversible. Don't pass `-v`.

### Path A — installed via `/otel-setup` (Docker image, recommended)

This is the default install path for end users. The Claude Code skill `/otel-setup` writes `~/.arthai/docker-compose.yml` and runs the published `arthai/intelligence` image alongside a `watchtower` sidecar.

**Updates are automatic.** Watchtower checks once a day, pulls the latest image, and restarts only the `arthai-intelligence` container. The `arthai_data` volume is left alone. You don't have to do anything.

**To update now (don't wait for the daily check):**

```sh
docker compose -f ~/.arthai/docker-compose.yml pull
docker compose -f ~/.arthai/docker-compose.yml up -d
curl -s http://127.0.0.1:4319/api/health   # {"ok":true} once the engine is ready
```

That pulls the latest image and restarts the stack against `~/.arthai/docker-compose.yml`; the `arthai_data` volume is kept.

**If you installed before the watchtower service existed:** the same two `docker compose` commands upgrade you cleanly. After running it once, re-run `/otel-setup` to regenerate the compose file with the watchtower service so future updates become automatic. Re-running `/otel-setup` is safe — it overwrites the compose file but never touches the volume.

**To opt out of auto-updates:** stop the sidecar with `docker stop arthai-watchtower`, or remove the `watchtower` service block from `~/.arthai/docker-compose.yml` and `docker compose up -d` again.

### Path B — built from source (this repo)

This is what you used if you followed Section 3 above (clone → `pnpm install` → `pnpm build` → `docker compose up -d`). There's no published image involved — you're running your own build.

```bash
git pull
pnpm install
pnpm build
docker compose up -d                            # idempotent — keeps the postgres volume
cd packages/engine && pnpm drizzle-kit push     # apply any new forward migrations
```

Drizzle migrations are forward-only and idempotent (`drizzle-kit push`), so schema changes are safe to re-apply. The `pnpm drizzle-kit push` step is only needed if migrations have changed since your last update — running it on an up-to-date schema is a no-op.

**Optional but recommended — back up before pulling:**

```bash
docker compose exec postgres pg_dump -U arth arth_engine \
  > arth-backup-$(date +%Y-%m-%d).sql
```

If anything goes wrong, restore with:

```bash
cat arth-backup-YYYY-MM-DD.sql | docker compose exec -T postgres \
  psql -U arth -d arth_engine
```

### Verifying the update worked

After updating, check the dashboard loads and your sessions are still visible:

```bash
# Path A
curl -s http://localhost:4319/api/health   # expect {"ok":true}
open http://localhost:3100                 # dashboard

# Path B
curl -s http://localhost:4319/api/health
open http://localhost:3000                 # dashboard
```

If session count drops to zero, stop and restore from your backup before doing anything else.

---

## 5. CLI Reference

### arth commands

| Command | Description | Key Options |
|---------|-------------|-------------|
| `arth setup [path]` | One-shot project setup: toolkit + multi-engine + dashboard | `--categories <list>`, `--tools <list>`, `--quick` |
| `arth add <path>` | Register an existing project with Arth | `-b, --bundle <name>` |
| `arth remove <path>` | Unregister a project | `--keep-config`, `--full` |
| `arth status` | Show status of all registered projects | |
| `arth record claude-code` | Ingest Claude Code session logs | `--since <date>`, `--project <path>`, `--dry-run` |
| `arth record codex` | Ingest Codex CLI session logs | `--since <date>`, `--dry-run` |
| `arth record all` | Ingest all available tool logs | `--since <date>`, `--dry-run` |
| `arth record manual` | Manually record a task outcome | `--tool`, `--task-type`, `--success`, `--cost`, `--duration` |
| `arth run <description>` | Run a task with intelligent tool routing | `--project`, `--tool`, `--dry-run`, `--yes` |
| `arth cleanup` | Remove all projects and data from the database | `--dry-run` |
| `arth config` | View or modify global configuration | |
| `arth start` | Start the Arth orchestration server | |
| `arth stop` | Stop the Arth orchestration server | |

### arth setup in detail

`arth setup` is the recommended entry point. It combines toolkit installation, translation, and registration into one command.

**Interactive mode** (default):

```bash
arth setup .
```

Presents two checkbox prompts:

1. **Category selection** -- choose which toolkit categories to install:

| Category | Contents | Default |
|----------|----------|---------|
| Core (required) | Sync, scanner, exploration, auto-update hook | On |
| Strategy & Design | Architect, code-review, design-studio, PM, GTM agents | On |
| Development | Frontend, backend, ops agents + planning, implement, PR, issue skills | On |
| Quality Assurance | QA orchestrator, E2E, challenger, promoter + QA skills | On |
| Operations | SRE agent + SRE, restart, discord-ops skills | On |
| Hooks | Triage router (cost delegation) + git worktree sync | On |
| Guardrails | Safety guards, auto-lint, test summaries, deploy checks | On |
| Superpowers | Advanced operations + deep explore | Off |
| Railway | Railway deployment skills | Off |

2. **AI tool selection** -- choose which tools to translate to (all optional):
   - Cursor
   - Codex (OpenAI)
   - Kiro (AWS)
   - Gemini

### arth add vs arth setup

- `arth add` registers a project and delegates toolkit installation to `install.sh`. It does not prompt for categories or AI tools. Use it when you have already run `install.sh` manually.
- `arth setup` is the full workflow: category selection, install.sh, clade sync, and registration. Use it for new projects.

### arth record

Ingests session data from AI tool log files and stores it in the database. After ingestion, Arth runs pattern extraction to identify tool preferences, risk patterns, and cost insights.

```bash
# Ingest everything
arth record all

# Only recent sessions
arth record all --since 2025-01-01

# Preview without writing
arth record claude-code --dry-run

# Manual entry for tools without log parsing
arth record manual --tool cursor --task-type implementation --success --cost 0.50
```

Session matching uses three strategies:
1. Exact path match against registered projects
2. Path prefix match (handles subdirectories and worktrees)
3. Git remote match (same repo at a different path)

Sessions from unregistered projects are skipped.

### arth run

Routes a natural-language task description to the best AI tool for each step.

```bash
arth run "fix the authentication bug in the login flow"
arth run "add dark mode support" --project my-app
arth run "refactor the database layer" --dry-run
arth run "write tests for the API" --tool claude-code --yes
```

The orchestrator decomposes the task into steps (plan, implement, test, review) and assigns each step to the most suitable tool based on learned patterns and tool capabilities.

---

## 6. Clade Reference

Clade translates the claude-agents toolkit into formats understood by other AI tools.

### clade commands

| Command | Description | Key Options |
|---------|-------------|-------------|
| `clade init` | Interactive setup: detect tools, select bundles, write `.clade.json`, run sync | |
| `clade sync` | Translate toolkit to all configured AI tools | `--dry-run`, `--tool <name>`, `--mcp` |
| `clade unsync` | Remove all files generated by clade sync | `--dry-run`, `--remove-config` |

### clade init

Interactive wizard that:
1. Detects which AI tools are installed on your system
2. Lets you select a skill bundle (or custom selection of agents/skills/hooks)
3. Discovers the toolkit path
4. Writes `.clade.json`
5. Optionally runs `clade sync`

### clade sync

Reads `.clade.json` (or falls back to `.claude-agents.conf`) and generates translation files.

```bash
# Sync to all configured tools
clade sync

# Preview changes
clade sync --dry-run

# Sync to one tool only
clade sync --tool cursor
```

**How translation works:**

Each tool has a translator that converts agents, skills, and hooks into its native format:

| Tool | Agent Format | Skill Format | Hook Format |
|------|-------------|--------------|-------------|
| Cursor | `.cursor/rules/<name>.mdc` | `.cursor/rules/<name>-workflow.mdc` | `.cursor/rules/<name>.mdc` |
| Codex | `AGENTS.md` (single file) | Merged into `AGENTS.md` | Merged into `AGENTS.md` |
| Kiro | `.kiro/specs/<name>.md` | `.kiro/steering/<name>.md` | `.kiro/steering/<name>.md` |
| Gemini | `GEMINI.md` (single file) | Merged into `GEMINI.md` | Merged into `GEMINI.md` |

For single-file tools (Codex, Gemini), clade uses block markers (`<!-- BEGIN CLADE BLOCK -->`) so generated content coexists with user content.

Clade also updates `.gitignore` with a managed block listing all generated files.

### clade unsync

Removes all clade-generated files. Only deletes files that contain the `GENERATED BY CLADE` marker or clade block markers. User-authored files are never touched.

```bash
# Remove generated files, keep .clade.json
clade unsync

# Also remove .clade.json
clade unsync --remove-config

# Preview
clade unsync --dry-run
```

---

## 7. Dashboard

The dashboard is a Next.js 15 app that shows project status, session data, and clade sync parity.

### Running the dashboard

```bash
cd ~/arth/packages/dashboard
pnpm dev
```

Opens at **http://localhost:3000**.

The dashboard requires the PostgreSQL database to be running (`pnpm db:up` from the monorepo root).

### What it shows

- **Tool Comparison** -- objective, side-by-side comparison of AI tool performance. An "ALL" overview tab shows aggregate scores across task types, with per-task-type tabs (planning, implementation, testing, code-review) for drill-down. Four metrics per tool: Quality, Cost Efficiency, Speed, and Gate Pass Rate. Absolute values (dollar cost, duration, percentage) are displayed below each bar so you see real numbers, not just relative heights. Minimum 2 runs required per tool-task-type pair, with a "LOW" data warning when below threshold.

- **Route Recommendations** -- actionable routing advice generated when 2+ tools have 3+ runs for the same task type. Each recommendation shows confidence tiers (30% to 90% based on observation count), projected savings per-run and per-month, and a clear reason. Coverage gaps identify which tools need more data for which task types. Example: "Switch implementation tasks to codex-cli -- 32% cheaper, equivalent quality (70% confidence, saves ~$12/month)."

- **Session Activity** -- live tracking of AI coding sessions with pulsing indicators for active sessions. Expandable details show skills invoked, agents spawned, files modified, and an events timeline. Auto-refreshes every 2 seconds. Filterable by tool, project, and task type.

- **Toolkit Status** -- shows installed AI tools and their clade sync state (synced, outdated, not configured). Includes agent/skill/hook counts per tool and a hook parity matrix showing which hooks are available in which tool formats.

- **Project list** -- all registered projects with their status, path, and git remote
- **Pattern insights** -- learned patterns from task outcomes (tool preferences, risk patterns)

### Database utilities

From the monorepo root:

```bash
pnpm db:up        # Start PostgreSQL container (port 5433)
pnpm db:down      # Stop PostgreSQL container
pnpm db:push      # Push schema changes to the database
pnpm db:studio    # Open Drizzle Studio (database browser)
pnpm db:seed      # Seed the database with sample data
```

---

## 8. Configuration

Arth uses three configuration files at different scopes.

### .arth.json (per-project)

Lives in the project root. Created by `arth setup` or `arth add`.

```json
{
  "version": 1,
  "tools": ["claude-code"],
  "skills": [],
  "agents": [],
  "hooks": [],
  "mode": "guided",
  "gates": {
    "lint": "enforce",
    "test": "enforce",
    "security": "warn",
    "architecture": "warn",
    "learning-check": "warn"
  },
  "failureHandling": {
    "lowRisk": "auto-retry",
    "highRisk": "pause",
    "maxRetries": 1,
    "riskThreshold": 7
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `version` | `1` | Schema version |
| `tools` | `ToolName[]` | Enabled AI tools: `claude-code`, `codex-cli`, `gemini-cli`, `cursor`, `kiro` |
| `mode` | `"guided" \| "autopilot"` | Operating mode |
| `gates` | `Record<GateName, GateAction>` | Quality gate config. Actions: `enforce`, `warn`, `skip` |
| `routing` | `Record<WorkflowPhase, ToolName>` | Which tool handles which phase (plan, implement, test, review, ship) |
| `budget` | `Budget` | Cost limits: `perWorkflow`, `perDay`, `perMonth` |
| `failureHandling` | `FailureHandlingConfig` | What to do on failure: `auto-retry`, `fallback`, `pause`, `abort` |
| `toolkitPath` | `string` | Override toolkit path (default: auto-detect) |

### ~/.arth/config.json (global)

Created automatically by `arth setup` or `arth add`. Stores the list of all registered projects.

```json
{
  "version": 1,
  "toolkitPath": "/home/you/.claude-agents",
  "projects": [
    {
      "id": "uuid-here",
      "name": "my-project",
      "path": "/home/you/my-project",
      "gitRemote": "git@github.com:you/my-project.git",
      "addedAt": "2025-06-01T12:00:00.000Z"
    }
  ],
  "defaultMode": "guided",
  "apiPort": 3100,
  "dashboardPort": 3000
}
```

| Field | Default | Description |
|-------|---------|-------------|
| `toolkitPath` | `""` | Path to claude-agents (set on first `arth setup`) |
| `projects` | `[]` | Registered projects |
| `defaultMode` | `"guided"` | Default mode for new projects |
| `apiPort` | `3100` | API server port |
| `dashboardPort` | `3000` | Dashboard port |

### .clade.json (per-project, clade config)

Lives in the project root. Created by `arth setup --tools` or `clade init`.

```json
{
  "version": 1,
  "toolkitPath": "/home/you/.claude-agents",
  "tools": ["cursor", "codex"],
  "agents": [],
  "skills": [],
  "hooks": [],
  "targets": {
    "cursor": { "rulesDir": ".cursor/rules" },
    "codex": { "agentsFile": "AGENTS.md" }
  }
}
```

| Field | Description |
|-------|-------------|
| `toolkitPath` | Path to toolkit (falls back to `CLAUDE_AGENTS_PATH` then `~/.claude-agents`) |
| `toolkits` | Multi-toolkit array with `name`, `path`, `precedence` (alternative to `toolkitPath`) |
| `tools` | Which AI tools to sync to |
| `agents` | Filter: only sync these agents (empty = all) |
| `skills` | Filter: only sync these skills (empty = all) |
| `hooks` | Filter: only sync these hooks (empty = all) |
| `targets` | Per-tool config: output directories, file names |
| `exclude` | Patterns to exclude from sync |

**Target defaults:**

| Tool | Config Key | Default |
|------|-----------|---------|
| Cursor | `rulesDir` | `.cursor/rules` |
| Codex | `agentsFile` | `AGENTS.md` |
| Kiro | `specsDir`, `steeringDir` | `.kiro/specs`, `.kiro/steering` |
| Gemini | `configFile` | `GEMINI.md` |

### "Explain this session" — optional LLM provider key

The dashboard's grounded **"Explain this session"** summary calls an LLM directly
(NOT your Claude Code subscription — it's a separate, API-billed call). It is
**optional**: with no key configured, the feature simply hides (no errors).

Configure **any one** provider (host env → passed into the container by
`docker-compose.production.yml`; for source/dev set it in the dashboard's env):

| Provider | Env var(s) | Default model |
|----------|-----------|---------------|
| Anthropic | `ANTHROPIC_API_KEY` | `claude-haiku-4-5` |
| OpenAI | `OPENAI_API_KEY` (+ optional `OPENAI_BASE_URL`) | `gpt-4o-mini` |
| Ollama (local) | `OLLAMA_HOST` (e.g. `http://localhost:11434`) | `llama3.1` |
| OpenAI-compatible (Groq/OpenRouter/gateway) | `OPENAI_API_KEY` + `OPENAI_BASE_URL` | per `ARTH_EXPLAIN_MODEL` |
| Gemini | `GEMINI_API_KEY` | `gemini-2.0-flash` |
| Bedrock | `AWS_BEARER_TOKEN_BEDROCK` (+ `AWS_REGION`) — **API key, not full IAM** | `anthropic.claude-3-5-haiku-...` |

Override detection with `ARTH_EXPLAIN_PROVIDER` (`anthropic|openai|gemini|bedrock`)
and the model with `ARTH_EXPLAIN_MODEL`. Auto-detect order: Anthropic → OpenAI/Ollama → Gemini → Bedrock.

**Cost projections** (grounded summary ≈ ~500 input + ~320 output tokens per
session; result is **cached per completed session**, so each session costs at
most one call):

| Model | ~ per session | 100 sessions/day | 1,000 sessions/day |
|-------|--------------|------------------|--------------------|
| Haiku 4.5 / gpt-4o-mini / Gemini Flash | ~$0.001–0.002 | ~$0.10–0.20/day (~$3–6/mo) | ~$1–2/day (~$30–60/mo) |
| Local Ollama | $0 (self-hosted compute) | $0 | $0 |

So even at heavy usage it's a few dollars a month on a cheap model — or free with
local Ollama. Pick a cheap/flash-tier model; the task is just summarizing facts.

---

## 9. Multi-Engine Workflow

The main value of Arth is managing the same toolkit across multiple AI tools. Here is the typical workflow.

### Initial setup with multiple tools

```bash
# Interactive: pick categories + tools
arth setup .

# Or non-interactive
arth setup --categories "core,strategy,development,quality" --tools "cursor,codex,kiro" .
```

This installs the claude-agents toolkit into `.claude/` (via install.sh) and translates it to Cursor, Codex, and Kiro formats (via clade sync).

### Adding tools later

```bash
# Edit .clade.json to add gemini
# Or re-run setup with the --tools flag
arth setup --tools "cursor,codex,kiro,gemini" .
```

### Re-syncing after toolkit updates

When the claude-agents toolkit is updated (new agents, skills, or hooks), re-sync the translations:

```bash
clade sync
```

This reads the current toolkit manifest and regenerates all translation files. Files that have not changed are skipped.

### Removing translations

```bash
# Remove all clade-generated files
clade unsync

# Remove files for one tool only
clade sync --tool cursor --dry-run   # check what exists
# (manually delete or use clade unsync --remove-config)
```

### Recording sessions from all tools

```bash
# Ingest Claude Code + Codex logs
arth record all

# Manual entry for tools without log parsing
arth record manual --tool cursor --task-type implementation --success
arth record manual --tool kiro --task-type planning --success --cost 0.25
```

### Routing tasks to the best tool

```bash
arth run "implement the notification system"
```

The orchestrator considers learned patterns (from `arth record` data) and tool capabilities to route each step to the most appropriate tool.

---

## 10. Development

### Monorepo structure

```
arth/
  package.json              # Root: turbo scripts, workspace config
  pnpm-workspace.yaml       # packages/*
  docker-compose.yml        # PostgreSQL on port 5433
  packages/
    cli/                    # @arth/cli — arth command
    clade/                  # @arth/clade — clade command
    dashboard/              # @arth/dashboard — Next.js app
    engine/                 # @arth/engine — PostgreSQL + Drizzle ORM
    mcp/                    # @arth/mcp — MCP server
    orchestrator/           # @arth/orchestrator — task decomposition
    shared/                 # @arth/shared — types and config
```

### Common development commands

```bash
# Build all packages (uses Turbo for caching + parallelism)
pnpm build

# Run all tests
pnpm test

# Type-check all packages
pnpm typecheck

# Lint all packages
pnpm lint

# Run dev servers (dashboard + any watchers)
pnpm dev

# Clean all build artifacts
pnpm clean
```

### Working on a specific package

```bash
# Build one package
pnpm --filter @arth/cli build

# Run tests for one package
pnpm --filter @arth/engine test

# Dev mode for the dashboard
pnpm --filter @arth/dashboard dev
```

### Database management

```bash
pnpm db:up        # Start PostgreSQL (docker compose up -d)
pnpm db:down      # Stop PostgreSQL (docker compose down)
pnpm db:push      # Apply schema to database (drizzle-kit push)
pnpm db:studio    # Open Drizzle Studio browser
pnpm db:seed      # Seed with sample data
```

The database runs on port 5433 to avoid conflicting with any local PostgreSQL on the standard port 5432. Connection string: `postgres://arth:arth@localhost:5433/arth_engine`.

### Package dependency graph

```
@arth/shared         (no internal deps)
  |
@arth/engine         depends on @arth/shared
  |
@arth/orchestrator   depends on @arth/engine, @arth/shared
  |
@arth/cli            depends on @arth/engine, @arth/shared
@arth/clade          depends on @arth/shared
@arth/dashboard      depends on @arth/engine, @arth/shared
@arth/mcp            depends on @arth/engine, @arth/shared
```

### Adding a new CLI command

1. Create `packages/cli/src/commands/my-command.ts`
2. Export a `registerMyCommand(program: Command)` function
3. Import and call it in `packages/cli/src/index.ts`
4. Rebuild: `pnpm --filter @arth/cli build`

### Adding a new clade translator

1. Create `packages/clade/src/translators/my-tool.ts`
2. Implement the `agents`, `skills`, and `hooks` translator functions
3. Register in `packages/clade/src/translators/registry.ts`
4. Add target defaults in `packages/clade/src/config.ts`
5. Rebuild: `pnpm --filter @arth/clade build`

---

## 11. Troubleshooting

### Database connection refused

**Symptom:** `Error: connect ECONNREFUSED 127.0.0.1:5433`

**Cause:** PostgreSQL container is not running.

**Fix:**

```bash
pnpm db:up
# Wait a few seconds for the health check to pass
pnpm db:push
```

Verify: `docker ps | grep arth-db` should show the container running.

### Toolkit not found

**Symptom:** `Toolkit not found at /home/you/.claude-agents -- skipping toolkit installation`

**Cause:** The claude-agents toolkit is not installed at the expected path.

**Fix:**

```bash
# Install the toolkit
git clone https://github.com/ArthTech-AI/arth-sarathi.git ~/.claude-agents

# Or set a custom path
export CLAUDE_AGENTS_PATH=/path/to/your/toolkit
arth setup .
```

You can also set `toolkitPath` in `~/.arth/config.json` or in the project's `.clade.json`.

### Build failures

**Symptom:** `pnpm build` fails with type errors or missing modules.

**Fix:**

```bash
# Clean everything and rebuild
pnpm clean
pnpm install
pnpm build
```

If a specific package fails, check that its dependencies built first:

```bash
# Build shared first (everything depends on it)
pnpm --filter @arth/shared build

# Then engine
pnpm --filter @arth/engine build

# Then the failing package
pnpm --filter @arth/cli build
```

### "Project already registered"

**Symptom:** `Project "my-project" is already registered at /path/to/my-project`

**Cause:** The project (matched by path or git remote) is already in `~/.arth/config.json`.

**Fix:**

```bash
# Remove first, then re-register
arth remove /path/to/my-project
arth setup /path/to/my-project
```

### Schema push fails

**Symptom:** `pnpm db:push` fails with connection or migration errors.

**Fix:**

```bash
# Ensure the container is healthy
docker inspect arth-db --format='{{.State.Health.Status}}'

# If unhealthy, restart
pnpm db:down
pnpm db:up
# Wait 5 seconds
pnpm db:push
```

### clade sync: "No toolkit manifests found"

**Symptom:** `No toolkit manifests found. Checked: /home/you/.claude-agents.`

**Cause:** The toolkit at the configured path does not have a `portable.manifest` file.

**Fix:**

Ensure you have the latest version of the claude-agents toolkit:

```bash
cd ~/.claude-agents
git pull
ls portable.manifest   # Should exist
```

If you use a custom toolkit path, verify it in `.clade.json`:

```json
{
  "toolkitPath": "/correct/path/to/toolkit"
}
```

### clade unsync skips files

**Symptom:** `! AGENTS.md (skipped -- user content only)`

**Cause:** The file does not contain clade's `GENERATED BY CLADE` marker or block markers. It was likely created manually, not by clade.

**Action:** This is expected behavior. Clade never deletes user-authored files. If you want to remove the file, delete it manually.

### Session ingestion skips sessions

**Symptom:** `Skipped N sessions from unregistered projects`

**Cause:** The session's project path does not match any registered project (by exact path, prefix, or git remote).

**Fix:**

Register the project first:

```bash
arth add /path/to/the/project
arth record all
```

### Port 5433 already in use

**Symptom:** Docker fails to start with a port binding error.

**Fix:**

```bash
# Check what's using the port
lsof -i :5433

# Stop the conflicting process, then retry
pnpm db:up
```

---

## Quick Reference Card

```
SETUP:
  arth setup .                          One-shot: toolkit + translations + registration
  arth setup --quick .                  All defaults, no prompts
  arth setup --tools cursor,codex .     With AI tool translations
  arth add .                            Register only (toolkit via install.sh)
  arth remove .                         Unregister
  arth remove --full .                  Unregister + remove toolkit symlinks

STATUS:
  arth status                           All registered projects
  arth config                           Global configuration

RECORDING:
  arth record all                       Ingest all tool logs
  arth record claude-code               Ingest Claude Code sessions
  arth record codex                     Ingest Codex sessions
  arth record manual --tool X ...       Manual entry

ORCHESTRATION:
  arth run "task description"           Route task to best tool
  arth run "task" --dry-run             Preview execution plan

TRANSLATION:
  clade init                            Interactive clade setup
  clade sync                            Sync toolkit to configured tools
  clade sync --tool cursor              Sync to one tool
  clade sync --dry-run                  Preview changes
  clade unsync                          Remove generated files
  clade unsync --remove-config          Also remove .clade.json

DATABASE:
  pnpm db:up                            Start PostgreSQL (port 5433)
  pnpm db:down                          Stop PostgreSQL
  pnpm db:push                          Apply schema
  pnpm db:studio                        Open Drizzle Studio
  pnpm db:seed                          Seed sample data
  arth cleanup                          Wipe all data (use --dry-run first)

DEVELOPMENT:
  pnpm build                            Build all packages
  pnpm test                             Run all tests
  pnpm dev                              Dev mode
  pnpm clean                            Clean build artifacts
```
