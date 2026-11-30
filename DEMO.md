# Arth Demo — End to End

Run 12 AI coding sessions (6 Claude Code + 6 Codex) against a test repo, watch them live on the dashboard, then ingest for tool comparison and recommendations.

## Prerequisites

- `~/.claude-agents` cloned with valid license key
- `~/arth` cloned with `node_modules` installed (`pnpm install`)
- `~/PgGenAi` git repo (will be wiped clean)
- Docker running
- `claude` CLI installed
- `codex` CLI installed
- **Claude Code native OTEL enabled** in `~/PgGenAi/.claude/settings.local.json` — without `CLAUDE_CODE_ENABLE_TELEMETRY=1` (plus `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` (`http/protobuf` also works), and the `OTEL_*_EXPORTER=otlp` block), the dashboard's cost / token columns will be empty for every Claude Code session in the demo. The fastest way to set this up: run `/otel-setup` inside `~/PgGenAi` once before starting the demo. See [README.md → Path A](./README.md#path-a--docker-container-recommended-for-users) for the full env block.

## Cleanup (start fresh)

```bash
cd ~/PgGenAi && rm -rf .claude CLAUDE.md .arth.json .clade.json AGENTS.md server client src package.json package-lock.json requirements.txt node_modules dist .env .env.local tsconfig.json vite.config.ts
```

```bash
cd ~/arth && node packages/cli/dist/index.js cleanup
```

## Step 1: Install toolkit into test repo

```bash
~/.claude-agents/install.sh --init ~/PgGenAi
```

## Step 2: Write project description into CLAUDE.md

```bash
sed -i '' 's/{{PROJECT_NAME}} is a {{DESCRIPTION}}/PgGenAi is a full-stack task management app for small teams./' ~/PgGenAi/CLAUDE.md
```

## Step 3: Start DB, build arth, register project (auto-starts engine + dashboard)

```bash
cd ~/arth && docker compose up -d
```

```bash
cd ~/arth && pnpm build
```

```bash
cd ~/arth && node packages/cli/dist/index.js setup ~/PgGenAi --tools codex
```

Setup automatically starts the engine and dashboard at the end.

## Step 4: Open dashboard

Open `http://localhost:3000` (source build) or `http://localhost:3100` (Docker via `/otel-setup`) — keep it open to watch sessions live.

## Step 5: Claude Code sessions (one at a time)

**S1 — Plan the task manager feature:**

```bash
cd ~/PgGenAi && claude -p '/planning task-manager -- PgGenAi is a full-stack task management app for small teams. Users create projects, add tasks with status and priority, assign to team members, and track due dates. Stack: Express + React + SQLite.' --dangerously-skip-permissions 2>&1 | tee s1.log
```

**S2 — Implement the task manager:**

```bash
cd ~/PgGenAi && claude -p '/implement task-manager' --dangerously-skip-permissions 2>&1 | tee s2.log
```

**S3 — QA the implementation:**

```bash
cd ~/PgGenAi && claude -p '/qa full' --dangerously-skip-permissions 2>&1 | tee s3.log
```

**S4 — Plan auth feature:**

```bash
cd ~/PgGenAi && claude -p '/planning auth -- Add user authentication to PgGenAi. Users register with email and password, log in to get a session, and only see their own tasks. Use JWT tokens with bcrypt password hashing.' --dangerously-skip-permissions 2>&1 | tee s4.log
```

**S5 — Implement auth:**

```bash
cd ~/PgGenAi && claude -p '/implement auth' --dangerously-skip-permissions 2>&1 | tee s5.log
```

**S6 — Code review:**

```bash
cd ~/PgGenAi && claude -p 'Code review the entire codebase for security and quality issues.' --dangerously-skip-permissions 2>&1 | tee s6.log
```

## Step 6: Codex sessions (one at a time)

**S7 — Filtering and sorting:**

```bash
cd ~/PgGenAi && codex exec 'Add task filtering and sorting to both backend and frontend.' --dangerously-bypass-approvals-and-sandbox 2>&1 | tee s7.log
```

**S8 — Due dates:**

```bash
cd ~/PgGenAi && codex exec 'Add due date support to tasks with date picker and overdue highlighting.' --dangerously-bypass-approvals-and-sandbox 2>&1 | tee s8.log
```

**S9 — Tests:**

```bash
cd ~/PgGenAi && codex exec 'Write comprehensive backend and frontend tests, 80% coverage.' --dangerously-bypass-approvals-and-sandbox 2>&1 | tee s9.log
```

**S10 — Performance:**

```bash
cd ~/PgGenAi && codex exec 'Add database indexes and pagination for performance.' --dangerously-bypass-approvals-and-sandbox 2>&1 | tee s10.log
```

**S11 — Edge cases:**

```bash
cd ~/PgGenAi && codex exec 'Fix edge cases: input validation, 404 handling, TypeScript strict mode.' --dangerously-bypass-approvals-and-sandbox 2>&1 | tee s11.log
```

**S12 — Codex review:**

```bash
cd ~/PgGenAi && codex exec review 2>&1 | tee s12.log
```

## Step 7: Ingest for tool comparison + recommendations

```bash
cd ~/arth && node packages/cli/dist/index.js record all
```

## Step 8: Check dashboard

Open `http://localhost:3000` — should show session activity, tool comparison bars, and recommendations.

## What to look for on the dashboard

- **During sessions**: Active session rows with pulsing green dot, live timer, shimmer animation
- **After sessions**: Completed rows with elapsed time, ops count, files modified, cost
- **After ingest**: Tool comparison bars (Claude Code vs Codex), recommendation cards
- **Session details**: Click any row to expand — shows workflow timeline (skills/agents invoked), activity bars

## Shutdown

```bash
cd ~/arth && node packages/cli/dist/index.js stop
```

```bash
cd ~/arth && docker compose down
```
