import { Command } from "commander";
import chalk from "chalk";
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { configureExplainProvider } from "./explain-setup.js";
import {
  composeUp,
  printSecureResult,
  secureComposeFiles,
  warnIfComposeExposed,
} from "./compose-loopback.js";

const ARTHAI_DIR = path.join(os.homedir(), ".arthai");
const COMPOSE = path.join(ARTHAI_DIR, "docker-compose.yml");
const OVERRIDE = path.join(ARTHAI_DIR, "docker-compose.override.yml");
const SOURCE_MARKER = path.join(ARTHAI_DIR, ".otel-source");
const SETTINGS = path.join(os.homedir(), ".claude", "settings.json");
const ENGINE_ENDPOINT = "http://localhost:4319";

// The local Arth Intelligence stack — db + dashboard/engine + watchtower auto-updater.
// This is the SAME template the toolkit's /otel-setup skill writes, so the no-toolkit
// CLI path and the toolkit path stand up an identical stack. Multi-arch image (amd64 +
// arm64): NO platform pin, so Docker pulls the host's native arch (pinning amd64 would
// force Rosetta on Apple Silicon — ~2x slower SSR). Dashboard on :3100, engine on :4319.
// Both host ports bind to 127.0.0.1 ONLY: auth is off by default, so a 0.0.0.0
// publish would hand the LAN the dashboard, ingested prompts and the admin export.
export const COMPOSE_YAML = `services:
  db:
    image: postgres:15-alpine
    container_name: arthai-db
    restart: unless-stopped
    volumes: [arthai_data:/var/lib/postgresql/data]
    environment:
      POSTGRES_USER: arth
      POSTGRES_PASSWORD: arth
      POSTGRES_DB: arth_engine
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U arth"]
      interval: 5s
      timeout: 3s
      retries: 5
  app:
    image: arthai/intelligence:latest
    container_name: arthai-intelligence
    restart: unless-stopped
    ports: ["127.0.0.1:4319:4319", "127.0.0.1:3100:3000"]
    depends_on:
      db:
        condition: service_healthy
    # Optional Claude Agent SDK (not in the image): docker exec arthai-intelligence arth-install-agent-sdk
    volumes: [arthai_agent_sdk:/opt/arth/agent-sdk]
    environment:
      DATABASE_URL: postgres://arth:arth@db:5432/arth_engine
      ENGINE_PORT: "4319"
      # Optional "Explain this session" LLM key — written by the Explain step of \`arth otel-setup\` to
      # ~/.arthai/.env. Absent = the explain feature hides gracefully.
      ANTHROPIC_API_KEY: \${ANTHROPIC_API_KEY:-}
      OPENAI_API_KEY: \${OPENAI_API_KEY:-}
      OPENAI_BASE_URL: \${OPENAI_BASE_URL:-}
      OLLAMA_HOST: \${OLLAMA_HOST:-}
      LMSTUDIO_HOST: \${LMSTUDIO_HOST:-}
      GEMINI_API_KEY: \${GEMINI_API_KEY:-}
      AWS_BEARER_TOKEN_BEDROCK: \${AWS_BEARER_TOKEN_BEDROCK:-}
      AWS_REGION: \${AWS_REGION:-}
      ARTH_EXPLAIN_PROVIDER: \${ARTH_EXPLAIN_PROVIDER:-}
      ARTH_EXPLAIN_MODEL: \${ARTH_EXPLAIN_MODEL:-}
      # DNS-rebinding guard: extra exact Host names (comma-separated) from ~/.arthai/.env.
      ARTH_ALLOWED_HOSTS: \${ARTH_ALLOWED_HOSTS:-}
  watchtower:
    image: containrrr/watchtower
    container_name: arthai-watchtower
    restart: unless-stopped
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    environment:
      # Watchtower pins Docker API 1.25 by default instead of negotiating;
      # modern daemons require >= 1.40, so without this it crash-loops on
      # every fresh install and auto-update silently never runs (#235).
      DOCKER_API_VERSION: "1.40"
    command: --interval 86400 --cleanup arthai-intelligence
volumes:
  arthai_data:
  arthai_agent_sdk:
`;

// The 6 canonical native-OTEL keys. Native cost/token data only flows when ALL 6 are
// set — particularly OTEL_EXPORTER_OTLP_PROTOCOL=http/json (without it Claude Code's
// emitter defaults to gRPC, which the engine silently drops). Written to GLOBAL
// ~/.claude/settings.json so every folder on the machine emits — including non-toolkit
// repos and desktop-/IDE-launched sessions that don't inherit the shell.
const OTEL_KEYS: Record<string, string> = {
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  OTEL_EXPORTER_OTLP_ENDPOINT: ENGINE_ENDPOINT,
  OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
  OTEL_METRICS_EXPORTER: "otlp",
  OTEL_LOGS_EXPORTER: "otlp",
  OTEL_TRACES_EXPORTER: "otlp",
};

/**
 * The 6 native-OTEL keys, plus OTEL_EXPORTER_OTLP_HEADERS when a service token is
 * given (issue #233 Phase 2 — producers send credentials; the engine ignores them
 * until AUTH_ENABLED=true in Phase 3). W3C env-var form requires baggage-octet
 * values, so the space and any reserved chars in the token are percent-encoded —
 * Claude Code's exporter decodeURIComponent()s them back to `Bearer <token>`.
 */
export function buildOtelKeys(token?: string): Record<string, string> {
  if (!token) return { ...OTEL_KEYS };
  return {
    ...OTEL_KEYS,
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer%20${encodeURIComponent(token)}`,
  };
}

function dockerOk(): boolean {
  try {
    execSync("docker info", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function engineHealthy(): boolean {
  try {
    const out = execSync(`curl -fsS ${ENGINE_ENDPOINT}/api/health`, {
      stdio: ["ignore", "pipe", "ignore"],
    }).toString();
    return out.includes('"ok":true');
  } catch {
    return false;
  }
}

/** Merge the native-OTEL keys into ~/.claude/settings.json's `env` — never clobber the file. */
function writeGlobalOtelEnv(keys: Record<string, string>): boolean {
  fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
  let json: { env?: Record<string, string> } = {};
  if (fs.existsSync(SETTINGS)) {
    try {
      json = JSON.parse(fs.readFileSync(SETTINGS, "utf-8")) as typeof json;
    } catch {
      console.log(chalk.red(`${SETTINGS} is not valid JSON — fix it manually, then re-run.`));
      return false;
    }
  }
  json.env = { ...(json.env ?? {}), ...keys };
  fs.writeFileSync(SETTINGS, JSON.stringify(json, null, 2) + "\n");
  return true;
}

export async function runOtelSetup(opts: { token?: string; migrate?: boolean } = {}): Promise<void> {
  console.log(chalk.bold("\n📡 Arth OTEL setup — local Arth Intelligence (no toolkit required)\n"));

  // ── Step 1: Docker ──────────────────────────────────────────────────────
  if (!dockerOk()) {
    console.log(chalk.red("Docker is not running. Start Docker Desktop and re-run `arth otel-setup`."));
    return;
  }

  // ── Step 2: Write the compose file (idempotent — don't clobber an existing one) ──
  fs.mkdirSync(ARTHAI_DIR, { recursive: true });
  if (fs.existsSync(COMPOSE)) {
    console.log(chalk.gray(`✓ Arth Intelligence already installed at ${COMPOSE} — starting it.`));
    // Installs written before the local-only change publish on every interface,
    // and Watchtower keeps pulling new images under that old mapping. Migrate
    // the port entries (only those) to 127.0.0.1; `up -d` below recreates the stack.
    const existing = [COMPOSE, OVERRIDE].filter((f) => fs.existsSync(f));
    if (opts.migrate === false) {
      // Owner decision 2026-11-29: --no-migrate means "don't rewrite my file",
      // not "start it exposed": composeUp below refuses any disallowed exposure.
      warnIfComposeExposed(existing);
    } else {
      // Fail closed: a rewrite Docker cannot load, a publication beyond
      // loopback (no LAN opt-in at launch), LAN-attached networking, or
      // reachable host control (docker.sock, …) stops here
      // before `up -d` recreates the stack.
      const r = secureComposeFiles(existing);
      if (!printSecureResult(r)) return;
      if (r.migrations.some((m) => m.changes.length > 0)) console.log(chalk.yellow("  Restarting the stack on 127.0.0.1…"));
    }
  } else {
    fs.writeFileSync(COMPOSE, COMPOSE_YAML);
    console.log(chalk.green(`✓ Wrote ${COMPOSE}`));
  }

  // ── Step 3: Pull + start ────────────────────────────────────────────────
  // Merge the cloud override if it exists (written by the team CLI's cloud setup), so
  // re-running otel-setup never strips an already-enabled orchestrator.
  // composeUp checks exactly this file list before `up -d` (fail closed).
  const files = [COMPOSE, OVERRIDE].filter((f) => fs.existsSync(f));
  const refuseHint =
    opts.migrate === false
      ? "--no-migrate keeps your file as written but never starts it exposed: bind the ports to 127.0.0.1, or re-run without --no-migrate."
      : undefined;
  console.log("Pulling images and starting the stack…");
  if (!composeUp(files, { refuseHint })) return;

  // ── Step 4: Wait for health (up to 30s) ─────────────────────────────────
  process.stdout.write("Waiting for the engine on :4319");
  let healthy = false;
  for (let i = 0; i < 30; i++) {
    if (engineHealthy()) {
      healthy = true;
      break;
    }
    process.stdout.write(".");
    execSync("sleep 1");
  }
  console.log("");
  if (!healthy) {
    console.log(chalk.red("Engine did not become healthy on :4319 within 30s."));
    console.log("Check logs: " + chalk.cyan(`docker compose -f ${COMPOSE} logs`));
    return;
  }
  console.log(chalk.green("✓ Arth Intelligence is healthy on :4319 (dashboard at http://localhost:3100)"));

  // ── Step 5: Write the native-OTEL env to GLOBAL ~/.claude/settings.json ──
  const token = opts.token ?? process.env.ARTH_OTEL_TOKEN;
  const otelKeys = buildOtelKeys(token);
  if (!writeGlobalOtelEnv(otelKeys)) return;
  const keyCount = Object.keys(otelKeys).length;
  console.log(chalk.green(`✓ Wrote the ${keyCount} native-OTEL keys to ${SETTINGS} (every folder now emits telemetry)`));
  if (token) {
    console.log(chalk.gray("  Including OTEL_EXPORTER_OTLP_HEADERS — telemetry carries your service token."));
  }

  // ── Step 6: Marker so the toolkit's /otel-setup can detect this install ──
  fs.writeFileSync(SOURCE_MARKER, "arth-cli\n");

  console.log(chalk.bold("\n✓ Telemetry is on."));
  console.log("  Open a NEW Claude Code session (any folder) — Sessions / DAG / Story / Cost flow to");
  console.log("  " + chalk.cyan("http://localhost:3100") + ".");

  // ── Step 7: Optional "Explain this session" provider (no experimental cloud needed) ──
  // Telemetry above stands alone; this is purely additive and hides cleanly with no key.
  // Offered here so Explain (incl. local Ollama / LM Studio) works on the open edition,
  // which has no cloud setup command.
  console.log(chalk.bold("\n— Optional: Explain this session —"));
  const explainWritten = await configureExplainProvider();
  if (explainWritten) {
    console.log("Recreating the dashboard to pick up the provider…");
    if (!composeUp(files)) return;
    console.log(chalk.green("✓ Explain is on — open a session at http://localhost:3100."));
  }

  // ── Done ────────────────────────────────────────────────────────────────
  console.log(chalk.gray("\n  If you install the Arth toolkit later, /otel-setup detects this stack"));
  console.log(chalk.gray("    and only adds toolkit attribution — it won't redo the stack or env.\n"));
}

export function registerOtelSetupCommand(program: Command): void {
  program
    .command("otel-setup")
    .description("Stand up the local Arth Intelligence stack + write native-OTEL env — the no-toolkit telemetry path (CLI parity with /otel-setup → Local)")
    .option(
      "--token <token>",
      "service token sent as Authorization: Bearer on OTLP exports (issue #233 Phase 2; falls back to ARTH_OTEL_TOKEN env)",
    )
    .option(
      "--no-migrate",
      "do NOT rewrite an existing ~/.arthai compose that publishes ports on every interface (prints a warning instead)",
    )
    .action(async (opts: { token?: string; migrate?: boolean }) => {
      try {
        await runOtelSetup(opts);
      } catch (err) {
        if (err instanceof Error && /User force closed|cancel/i.test(err.message)) {
          console.log("\nCancelled.");
          return;
        }
        throw err;
      }
    });
}
