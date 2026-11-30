import chalk from "chalk";
import { confirm, input, select } from "@inquirer/prompts";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// Shared "Explain this session" provider configuration, used by both `arth cloud-setup`
// and `arth otel-setup`. Writes the chosen provider's env var(s) to ~/.arthai/.env, which
// docker-compose auto-loads. Telemetry never depends on this — Explain hides cleanly with
// no key, so offering it from otel-setup keeps that command telemetry-only by default.

export const ARTHAI_DIR = path.join(os.homedir(), ".arthai");
export const ENV_FILE = path.join(ARTHAI_DIR, ".env");

/** Append a `KEY=value` line to ~/.arthai/.env, replacing any existing line for KEY. */
export function upsertEnv(key: string, value: string): void {
  fs.mkdirSync(ARTHAI_DIR, { recursive: true });
  let lines: string[] = [];
  if (fs.existsSync(ENV_FILE)) {
    lines = fs.readFileSync(ENV_FILE, "utf-8").split("\n").filter((l) => !l.startsWith(`${key}=`));
  }
  lines = lines.filter((l) => l.trim() !== "");
  lines.push(`${key}=${value}`);
  fs.writeFileSync(ENV_FILE, lines.join("\n") + "\n");
}

/**
 * Add one hostname to ARTH_ALLOWED_HOSTS in ~/.arthai/.env (the DNS-rebinding
 * guard's extra Host names). Appends to the existing comma-separated entries,
 * never clobbers or reorders them, and never duplicates a name (case-insensitive).
 * Returns true when the file changed.
 */
export function appendAllowedHost(hostname: string): boolean {
  const name = hostname.trim().toLowerCase();
  if (!name) return false;
  const current = fs.existsSync(ENV_FILE)
    ? (fs.readFileSync(ENV_FILE, "utf-8").split("\n").find((l) => l.startsWith("ARTH_ALLOWED_HOSTS=")) ?? "")
    : "";
  const entries = current
    .slice("ARTH_ALLOWED_HOSTS=".length)
    .split(",")
    .map((e) => e.trim())
    .filter((e) => e !== "");
  if (entries.some((e) => e.toLowerCase() === name)) return false;
  upsertEnv("ARTH_ALLOWED_HOSTS", [...entries, name].join(","));
  return true;
}

export function envHas(key: string): boolean {
  return fs.existsSync(ENV_FILE) && new RegExp(`^${key}=`, "m").test(fs.readFileSync(ENV_FILE, "utf-8"));
}

const PROVIDER_ENV: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  bedrock: "AWS_BEARER_TOKEN_BEDROCK",
  ollama: "OLLAMA_HOST",
  lmstudio: "LMSTUDIO_HOST",
};

/**
 * Interactively configure the dashboard's "Explain this session" provider and write the
 * matching env var(s) to ~/.arthai/.env. Returns true if a provider key/host was written.
 * Does NOT recreate the stack — the caller decides when to `docker compose up -d`.
 */
export async function configureExplainProvider(): Promise<boolean> {
  const wantExplain = await confirm({
    message: 'Enable the dashboard "Explain this session" AI summary? (needs an LLM API key, or local Ollama / LM Studio — free)',
    default: true,
  });
  if (!wantExplain) return false;

  const provider = await select({
    message: "Which provider?",
    choices: [
      { name: "Anthropic (claude-haiku-4-5)", value: "anthropic" },
      { name: "OpenAI (gpt-4o-mini)", value: "openai" },
      { name: "Gemini (gemini-2.0-flash)", value: "gemini" },
      { name: "Bedrock (claude-3-5-haiku, API-key bearer token)", value: "bedrock" },
      { name: "Ollama (local, free — llama3.1)", value: "ollama" },
      { name: "LM Studio (local, free — any loaded model, e.g. qwen)", value: "lmstudio" },
    ],
  });
  const envKey = PROVIDER_ENV[provider]!;

  // Local OpenAI-compatible servers run inside Docker-reachable hosts; default to
  // host.docker.internal so the in-container dashboard can reach the host's server.
  const isLocal = provider === "ollama" || provider === "lmstudio";
  const defaultHost = provider === "ollama"
    ? "http://host.docker.internal:11434"
    : "http://host.docker.internal:1234";
  const value = await input({
    message: isLocal
      ? `${provider === "ollama" ? "Ollama" : "LM Studio"} host [${defaultHost}]:`
      : `${envKey} value:`,
    default: isLocal ? defaultHost : undefined,
  });
  if (!value.trim()) {
    console.log(chalk.gray("No value entered — skipping Explain (it hides cleanly)."));
    return false;
  }

  upsertEnv(envKey, value.trim());
  console.log(chalk.green(`✓ Wrote ${envKey} to ${ENV_FILE}`));

  if (provider === "bedrock") {
    const region = await input({ message: "AWS_REGION:", default: "us-east-1" });
    if (region.trim()) upsertEnv("AWS_REGION", region.trim());
  }

  // LM Studio has no canonical default model — auto-discovered at call time from
  // /v1/models. Let the user pin one if they prefer (blank = auto).
  if (provider === "lmstudio") {
    const model = await input({
      message: "Model id to use (blank = auto-detect the loaded model, e.g. qwen):",
      default: "",
    });
    if (model.trim()) {
      upsertEnv("ARTH_EXPLAIN_MODEL", model.trim());
      console.log(chalk.green(`✓ Pinned ARTH_EXPLAIN_MODEL=${model.trim()}`));
    } else {
      console.log(chalk.gray("  Model will be auto-detected from LM Studio's loaded model."));
      console.log(chalk.gray("  Tip: start LM Studio's server with 'Serve on Local Network' enabled so the container can reach it."));
    }
  }

  return true;
}
