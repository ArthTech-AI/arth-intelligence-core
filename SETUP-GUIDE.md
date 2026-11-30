# Setup Guide

Six scenarios. Pick the one that matches where you are.

| Scenario | You Have | You Want |
|----------|----------|----------|
| [1. Full Setup](#1-full-setup-from-scratch) | Nothing | Everything |
| [2. Full Upgrade](#2-full-upgrade) | Everything (old version) | Latest everything |
| [3. Add Toolkit to a Project](#3-add-toolkit-to-a-project) | arth running | Toolkit in a new project |
| [4. Add a Specific Tool](#4-add-a-specific-tool-codex-cursor-kiro-gemini) | Project with toolkit | Codex, Cursor, Kiro, or Gemini |
| [5. Add Specific Skills or Agents](#5-add-specific-skills-or-agents) | Toolkit installed | Cherry-pick what's active |
| [6. Piece by Piece](#6-piece-by-piece-setup) | Partial setup | Fill the gaps |

> **Native OTEL is required for cost / token data.** Whichever scenario you pick, your Claude Code project needs `CLAUDE_CODE_ENABLE_TELEMETRY=1` set (along with `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` — `http/protobuf` also works — and the OTLP endpoint). The `/otel-setup` skill writes all of this into `.claude/settings.local.json` for you. Without it, sessions and traces still flow but the dashboard's cost columns stay empty. See [Path A in the README](./README.md#path-a--docker-container-recommended-for-users) for the env block.

---

## What Gets Installed

```
┌─────────────────────────────────────────────────────────────┐
│                    Your Project (~/my-project)               │
│                                                              │
│  .claude/agents/  ──symlinks──►  ~/.claude-agents/agents/   │
│  .claude/skills/  ──symlinks──►  ~/.claude-agents/skills/   │
│  .claude/hooks/   ──symlinks──►  ~/.claude-agents/hooks/    │
│  .claude/settings.json  (hook wiring for Claude Code)       │
│  CLAUDE.md              (project instructions)              │
│                                                              │
│  .cursor/rules/*.mdc    (if Cursor added via clade)         │
│  AGENTS.md              (if Codex added via clade)          │
│  .kiro/specs/*.md       (if Kiro added via clade)           │
│  GEMINI.md              (if Gemini added via clade)         │
│                                                              │
│  .arth.json             (arth project config)               │
│  .clade.json            (clade translation config)          │
└─────────────────────────────────────────────────────────────┘
```

| Layer | Repo | Where | What It Does |
|-------|------|-------|--------------|
| **claude-agents** | `ArthTech-AI/arth-sarathi` | `~/.claude-agents/` | 18 agents, 15 skills, 13 hooks — the reusable AI toolkit |
| **arth** | `ArthTech-AI/arth-intelligence-core` | `~/arth/` | CLI + engine + dashboard — scoring, comparison, recommendations |
| **clade** | (inside arth) | `~/arth/packages/clade/` | Translates toolkit to Cursor, Codex, Kiro, Gemini formats |

---

## Setup Options Reference

Before diving into scenarios, here's what you can configure at each layer.

### Layer 1: claude-agents (the toolkit)

Installs agents, skills, and hooks as symlinks into your project's `.claude/` directory.

**Install commands:**

| Command | When to Use |
|---------|------------|
| `install.sh --init .` | **Greenfield** — empty folder, creates CLAUDE.md template + full toolkit |
| `install.sh .` | **Existing project** — adds toolkit alongside your existing code |
| `install.sh --setup .` | **Interactive** — checkbox UI to pick which categories to install |

**Categories** (what `--setup` lets you pick):

| Category | What's In It | Default |
|----------|-------------|---------|
| Core | Sync, scanner, exploration, auto-update hook | Always on |
| Strategy & Design | Architect, code-review, design-studio, PM, GTM agents | On |
| Development | Frontend, backend, ops agents + /planning, /implement, /pr, /issue skills | On |
| Quality Assurance | QA orchestrator, E2E, challenger, promoter + /qa skills | On |
| Operations | SRE agent + /sre, /restart, /discord-ops skills | On |
| Hooks | Triage router (cost delegation), git worktree sync | On |
| Guardrails | Safety guards, auto-lint, test summaries, deploy checks | On |
| Superpowers | Advanced ops, deep explore | **Off** |
| Railway | Railway deployment skills | **Off** |

**Cherry-picking after install:** Remove individual symlinks to disable specific items.

```bash
rm .claude/agents/design-studio.md     # disable one agent
rm -rf .claude/skills/planning         # disable one skill
rm .claude/hooks/post-deploy-health.sh # disable one hook
```

Re-run `install.sh .` to restore anything you removed.

### Layer 2: clade (the translator)

Takes your toolkit and generates native config files for other AI tools. Part of the arth monorepo.

**What each tool gets:**

| Tool | Generated Files | How the Tool Reads Them |
|------|----------------|------------------------|
| **Codex** | `AGENTS.md` (single file) | Codex reads this automatically |
| **Cursor** | `.cursor/rules/*.mdc` (one per agent/skill) | Cursor loads as custom rules |
| **Kiro** | `.kiro/specs/*.md` + `.kiro/steering/*.md` | Kiro reads native spec format |
| **Gemini** | `GEMINI.md` (single file) | Gemini reads this automatically |

**How to add tools:**

| Method | Command |
|--------|---------|
| Via arth setup | `arth setup ~/project --tools codex,cursor` |
| Via clade directly | `clade init` (interactive) or `clade sync` (reads .clade.json) |
| Edit config manually | Add tool names to `.clade.json` then run `clade sync` |

**Filtering what gets translated** — edit `.clade.json` in your project:

```json
{
  "tools": ["codex", "cursor"],
  "agents": ["architect", "frontend", "qa"],   // empty array = translate all
  "skills": ["planning", "implement"],          // empty array = translate all
  "hooks": ["triage-router.sh"]                 // empty array = translate all
}
```

**Undo:** `clade unsync` removes only files with the `GENERATED BY CLADE` marker. Your files are never touched.

### Layer 3: arth (the intelligence layer)

Registers projects, ingests session logs, scores tool performance, shows dashboard with comparison and recommendations.

**The main command:**

```bash
arth setup ~/project --tools codex,cursor
```

This single command does 5 things:
1. Runs `install.sh` (installs toolkit if not already there)
2. Runs `clade sync` (translates to selected tools)
3. Creates `.arth.json` in project root (arth config)
4. Creates `.clade.json` in project root (clade config)
5. Registers project in PostgreSQL database

**Flags:**

| Flag | What It Does | Example |
|------|-------------|---------|
| `--tools` | Which AI tools to translate to | `--tools codex,cursor,kiro,gemini` |
| `--categories` | Which toolkit categories to install | `--categories "core,development,quality"` |
| `--quick` | All defaults, no prompts | `arth setup --quick .` |
| (no flags) | Interactive — prompts for categories + tools | `arth setup .` |

**Other arth commands:**

| Command | Purpose |
|---------|---------|
| `arth start` | Start engine + dashboard on :3000 |
| `arth stop` | Shut down engine + dashboard |
| `arth record all` | Ingest session logs from all tools into DB |
| `arth status` | Show all registered projects |
| `arth cleanup` | Wipe all data from DB (careful!) |

### How They Connect

```
arth setup ~/project --tools codex,cursor
       │
       ├──► runs install.sh        → .claude/agents/, skills/, hooks/
       ├──► runs clade sync        → AGENTS.md, .cursor/rules/
       ├──► registers in postgres  → dashboard sees the project
       └──► creates config files   → .arth.json, .clade.json
```

After setup, run sessions in any tool. The dashboard auto-ingests every 30 seconds and starts building comparison data.

---

## 1. Full Setup from Scratch

You have nothing. You want everything working.

### Prerequisites

- Node.js 22+ (`node --version`)
- pnpm 10+ (`pnpm --version` — install: `npm install -g pnpm`)
- Docker running (`docker --version`)
- Git (`git --version`)

### Steps

```bash
# ── 1. Clone repos ──────────────────────────────────────────
git clone https://github.com/ArthTech-AI/arth-sarathi.git ~/.claude-agents
git clone git@github.com:ArthTech-AI/arth-intelligence-core.git ~/arth

# ── 2. Build arth ───────────────────────────────────────────
cd ~/arth && pnpm install && pnpm build

# ── 3. Start database ───────────────────────────────────────
cd ~/arth && docker compose up -d && pnpm db:push

# ── 4. Install toolkit into your project ────────────────────
# Greenfield (new project):
mkdir ~/my-project && cd ~/my-project && git init
~/.claude-agents/install.sh --init .
# Then edit CLAUDE.md — replace placeholder with your project description

# Existing project:
# cd ~/my-project && ~/.claude-agents/install.sh .

# ── 5. Register with arth + add tools ───────────────────────
cd ~/arth && node packages/cli/dist/index.js setup ~/my-project --tools codex,cursor

# ── 6. Start dashboard ──────────────────────────────────────
cd ~/arth && node packages/cli/dist/index.js start

# ── 7. Open browser ─────────────────────────────────────────
open http://localhost:3000
```

Your project now has the full toolkit + Codex + Cursor configs + dashboard tracking.

---

## 2. Full Upgrade

You already have everything. You want the latest version of all 3 layers.

```bash
# ── 1. Update toolkit ───────────────────────────────────────
cd ~/.claude-agents && git pull

# ── 2. Update arth ──────────────────────────────────────────
cd ~/arth && git pull origin main && pnpm install && pnpm build

# ── 3. Re-install toolkit into each project ─────────────────
cd ~/my-project && ~/.claude-agents/install.sh .

# ── 4. Re-translate to other tools ──────────────────────────
cd ~/my-project && cd ~/arth && node packages/clade/dist/index.js sync

# ── 5. Push DB schema changes (if any) ──────────────────────
cd ~/arth && pnpm db:push

# ── 6. Restart dashboard ────────────────────────────────────
cd ~/arth && node packages/cli/dist/index.js stop
cd ~/arth && node packages/cli/dist/index.js start
```

Repeat steps 3-4 for each registered project.

---

## 3. Add Toolkit to a Project

arth is running. You want to add the claude-agents toolkit to a new or existing project.

### New project (greenfield)

```bash
mkdir ~/new-project && cd ~/new-project && git init

# Install toolkit with CLAUDE.md template
~/.claude-agents/install.sh --init .

# Edit CLAUDE.md with your project description
# Then register with arth
cd ~/arth && node packages/cli/dist/index.js setup ~/new-project --tools codex
```

### Existing project

```bash
# Install toolkit (preserves existing files)
cd ~/existing-project && ~/.claude-agents/install.sh .

# Register with arth
cd ~/arth && node packages/cli/dist/index.js setup ~/existing-project --tools codex
```

After this, your project has `.claude/agents/`, `.claude/skills/`, `.claude/hooks/`, and is tracked on the dashboard.

---

## 4. Add a Specific Tool (Codex, Cursor, Kiro, Gemini)

Toolkit is installed. You want to add support for another AI tool.

### Add Codex

```bash
cd ~/arth && node packages/cli/dist/index.js setup ~/my-project --tools codex
```

Creates `AGENTS.md` in your project root. Codex reads this file automatically.

### Add Cursor

```bash
cd ~/arth && node packages/cli/dist/index.js setup ~/my-project --tools cursor
```

Creates `.cursor/rules/*.mdc` files. Cursor reads these as custom rules.

### Add Kiro

```bash
cd ~/arth && node packages/cli/dist/index.js setup ~/my-project --tools kiro
```

Creates `.kiro/specs/*.md` and `.kiro/steering/*.md` files.

### Add Gemini

```bash
cd ~/arth && node packages/cli/dist/index.js setup ~/my-project --tools gemini
```

Creates `GEMINI.md` in your project root.

### Add multiple tools at once

```bash
cd ~/arth && node packages/cli/dist/index.js setup ~/my-project --tools codex,cursor,kiro,gemini
```

### Remove a tool's generated files

```bash
cd ~/my-project && cd ~/arth && node packages/clade/dist/index.js unsync
```

This only removes files with clade's `GENERATED BY CLADE` marker. Your files are never touched.

---

## 5. Add Specific Skills or Agents

Toolkit is installed but you want to control exactly which agents, skills, or hooks are active.

### How it works

The toolkit installs everything as symlinks. To disable specific items, remove the symlink. To re-enable, re-run install.

### Disable a specific agent

```bash
# Remove the symlink (doesn't delete the source file)
rm ~/my-project/.claude/agents/design-studio.md
```

### Disable a specific skill

```bash
rm -rf ~/my-project/.claude/skills/planning
```

### Disable a specific hook

```bash
rm ~/my-project/.claude/hooks/post-deploy-health.sh
```

Then update settings.json to remove the hook wiring:

```bash
# Re-run install to regenerate settings.json without the removed hook
~/.claude-agents/install.sh .
```

### Install only specific categories

The toolkit organizes items into categories. Use `--setup` for interactive selection:

```bash
cd ~/my-project && ~/.claude-agents/install.sh --setup .
```

This presents checkboxes:

| Category | Includes | Default |
|----------|----------|---------|
| Core (required) | Sync, scanner, exploration, auto-update | On |
| Strategy & Design | Architect, code-review, design-studio, PM, GTM | On |
| Development | Frontend, backend, ops + planning, implement, PR, issue skills | On |
| Quality Assurance | QA orchestrator, E2E, challenger, promoter | On |
| Operations | SRE agent + SRE, restart, discord-ops skills | On |
| Hooks | Triage router, git worktree sync | On |
| Guardrails | Safety guards, auto-lint, test summaries, deploy checks | On |
| Superpowers | Advanced operations, deep explore | Off |

### Using arth setup with categories

```bash
cd ~/arth && node packages/cli/dist/index.js setup ~/my-project \
  --categories "core,development,quality" \
  --tools codex
```

This installs only the selected categories + translates to Codex.

### Control what clade translates

Edit `.clade.json` in your project root to limit which items get translated:

```json
{
  "version": 1,
  "tools": ["codex", "cursor"],
  "agents": ["architect", "frontend", "python-backend", "qa"],
  "skills": ["planning", "implement", "qa", "pr"],
  "hooks": ["triage-router.sh", "pre-bash-guard.sh"]
}
```

Empty arrays = translate everything. Populated arrays = only translate those items.

Then re-sync:

```bash
cd ~/my-project && cd ~/arth && node packages/clade/dist/index.js sync
```

---

## 6. Piece by Piece Setup

You have some parts installed and need to fill the gaps.

### I have claude-agents but not arth

```bash
# Clone and build arth
git clone git@github.com:ArthTech-AI/arth-intelligence-core.git ~/arth
cd ~/arth && pnpm install && pnpm build

# Start DB
cd ~/arth && docker compose up -d && pnpm db:push

# Register existing project
cd ~/arth && node packages/cli/dist/index.js setup ~/my-project --tools codex

# Start dashboard
cd ~/arth && node packages/cli/dist/index.js start
```

### I have arth but not claude-agents

```bash
# Clone the toolkit
git clone https://github.com/ArthTech-AI/arth-sarathi.git ~/.claude-agents

# Install into your project
cd ~/my-project && ~/.claude-agents/install.sh .

# Re-register (arth will detect the toolkit now)
cd ~/arth && node packages/cli/dist/index.js setup ~/my-project --tools codex
```

### I have both but haven't registered the project

```bash
cd ~/arth && node packages/cli/dist/index.js setup ~/my-project --tools codex
cd ~/arth && node packages/cli/dist/index.js start
```

### I have everything but the database is empty

```bash
cd ~/arth && docker compose up -d && pnpm db:push
cd ~/arth && node packages/cli/dist/index.js setup ~/my-project --tools codex
cd ~/arth && node packages/cli/dist/index.js record all   # ingest past sessions
```

### I have everything but the dashboard won't start

```bash
# Rebuild and clear cache
cd ~/arth && pnpm build
rm -rf ~/arth/packages/dashboard/.next
cd ~/arth/packages/dashboard && npx next build

# Restart
cd ~/arth && node packages/cli/dist/index.js stop
cd ~/arth && node packages/cli/dist/index.js start
```

---

## Quick Reference

### Ports

| Service | Port | URL |
|---------|------|-----|
| Dashboard | 3000 | http://localhost:3000 |
| Engine API | 3100 | http://localhost:3100 |
| PostgreSQL | 5433 | postgres://arth:arth@localhost:5433/arth_engine |

### Common commands

```bash
# ── Toolkit ──────────────────────────────────────────────────
~/.claude-agents/install.sh --init .      # Greenfield install
~/.claude-agents/install.sh .             # Existing project install
~/.claude-agents/install.sh --setup .     # Interactive category selection

# ── Arth ─────────────────────────────────────────────────────
cd ~/arth && node packages/cli/dist/index.js setup ~/project --tools codex,cursor
cd ~/arth && node packages/cli/dist/index.js start
cd ~/arth && node packages/cli/dist/index.js stop
cd ~/arth && node packages/cli/dist/index.js record all
cd ~/arth && node packages/cli/dist/index.js status
cd ~/arth && node packages/cli/dist/index.js cleanup    # wipe DB (careful!)

# ── Clade ────────────────────────────────────────────────────
cd ~/arth && node packages/clade/dist/index.js sync     # translate to all tools
cd ~/arth && node packages/clade/dist/index.js unsync   # remove generated files
cd ~/arth && node packages/clade/dist/index.js init     # interactive setup

# ── Database ─────────────────────────────────────────────────
cd ~/arth && docker compose up -d         # start postgres
cd ~/arth && docker compose down          # stop postgres
cd ~/arth && pnpm db:push                 # apply schema
cd ~/arth && pnpm db:studio               # open Drizzle Studio
```

### Shutdown everything

```bash
cd ~/arth && node packages/cli/dist/index.js stop   # dashboard + engine
cd ~/arth && docker compose down                      # database
```

---

## Troubleshooting

| Problem | Fix |
|---------|-----|
| `pnpm: command not found` | `npm install -g pnpm` |
| `docker compose up` fails | Make sure Docker Desktop is running |
| Port 3000 in use | `lsof -i :3000` — kill the process |
| Port 5433 in use | `lsof -i :5433` — stop existing Postgres |
| "Toolkit not found" | `ls ~/.claude-agents/install.sh` — clone if missing |
| Dashboard shows 0 projects | `cd ~/arth && node packages/cli/dist/index.js setup ~/project` |
| Tool comparison empty | Run 2+ sessions per tool per task type |
| No recommendations | Need 2+ tools with 3+ runs for the same task type |
| Build fails after pull | `cd ~/arth && pnpm clean && pnpm install && pnpm build` |
| `.next` cache error | `rm -rf ~/arth/packages/dashboard/.next && pnpm build` |
| Codex not showing in arth | Register with `--tools codex`, then `record all` |
| Cursor files missing | `cd ~/arth && node packages/clade/dist/index.js sync` |
| Symlinks broken after toolkit update | `cd ~/project && ~/.claude-agents/install.sh .` |
