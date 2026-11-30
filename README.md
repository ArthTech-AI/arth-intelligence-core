# Arth Intelligence

Arth Intelligence is a local dashboard on 127.0.0.1 that shows what your Claude Code sessions did and what each one cost.

<!-- version-stamp:start -->
Tested on Arth Sarathi 1.0.1 (commit 320e9cef) with Claude Code 2.1.154 or later, on 2026-11-29.
<!-- version-stamp:end -->

It lists each session with its cost, tokens, the tools it used and how long it took. It gets this from Claude Code's own OTEL export, sent to a port on your machine, and from your Claude Code session files, which it reads without changing them.

## What it does on your machine

- It runs as three Docker containers: the engine and dashboard, a PostgreSQL database, and an updater. See [run the dashboard](docs/run-the-dashboard.md#what-it-starts).
- Both ports are published on 127.0.0.1 only: 3100 for the dashboard, 4319 for the engine. There is no login, which is why they stay on 127.0.0.1.
- Your session data stays in a Docker volume on your machine.
- The updater checks Docker Hub once a day and replaces the dashboard image when there is a new one. It mounts the Docker socket. See [what it contacts](docs/run-the-dashboard.md#what-it-contacts) for what that means and how to turn it off.
- One optional feature, "Explain this session", sends session facts to an LLM provider, and only if you set a key for one.

## Quickstart

You need Docker running, and [Arth Sarathi](https://github.com/ArthTech-AI/arth-sarathi) installed in Claude Code.

1. In Claude Code, run `/otel-setup` and choose **Local**.
2. Quit Claude Code and start it again, so that it reads its new OTEL settings.
3. Run any prompt, then open `http://127.0.0.1:3100`.

The full steps, with checks: [run the dashboard](docs/run-the-dashboard.md).

## What needs Docker

| Part | Needs Docker | Notes |
|---|---|---|
| Arth Sarathi skills and hooks | No | Work without the dashboard |
| Arth Intelligence dashboard | Yes | Runs as containers on your machine |
| Arth Decisions | No | Local uses LM Studio or Ollama on your machine |

## Docs

- [Run the dashboard](docs/run-the-dashboard.md): start it, ports, where data lives, what it contacts, updates, the empty state, stopping and removing it.

Using Arth with a team? See what Pro / Team adds and join the waitlist: https://getarth.ai/pro
