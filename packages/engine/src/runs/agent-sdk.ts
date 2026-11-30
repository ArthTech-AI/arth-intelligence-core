/**
 * Claude Agent SDK loader (owner decision 2026-11-30): the SDK is OPTIONAL.
 *
 * The public core image does not ship @anthropic-ai/claude-agent-sdk (we never
 * redistribute it). Local runs need it, so the user installs it once, from
 * Anthropic's npm registry, into the agent-SDK volume:
 *
 *     docker exec arthai-intelligence arth-install-agent-sdk
 *
 * Resolution order: (1) normal module resolution (dev checkouts, the team
 * image, which keeps the SDK); (2) the agent-SDK directory (ARTH_AGENT_SDK_DIR,
 * the image sets /opt/arth/agent-sdk, a volume). The specifier is a variable so
 * no bundler (tsup for the engine, esbuild for the CLI bundle) inlines the SDK.
 * Only a successful load is cached, so a fresh install is picked up by the next
 * run with no restart.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { query as QueryFn } from "@anthropic-ai/claude-agent-sdk";

export const CLAUDE_AGENT_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
/** The SDK version: engine lockfile = scripts/agent-sdk/package-lock.json (what the install pins); agent-sdk.test.ts. */
export const CLAUDE_AGENT_SDK_VERSION = "0.2.138";
/** The ONE command a core-image user runs. The container name is the shipped compose one. */
export const CLAUDE_AGENT_SDK_INSTALL_COMMAND = "docker exec arthai-intelligence arth-install-agent-sdk";

export interface ClaudeAgentSdk {
  query: typeof QueryFn;
}

/** Thrown at run start when the SDK is neither installed nor in the agent-SDK directory. */
export class ClaudeAgentSdkMissingError extends Error {
  readonly code = "claude_agent_sdk_missing";
  readonly install = CLAUDE_AGENT_SDK_INSTALL_COMMAND;
  constructor() {
    super(
      "This local run needs the Claude Agent SDK, which this image does not include. " +
        `Install it once (from Anthropic's npm registry, into the agent-SDK volume): ${CLAUDE_AGENT_SDK_INSTALL_COMMAND}`,
    );
    this.name = "ClaudeAgentSdkMissingError";
  }
}

export function agentSdkDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = env.ARTH_AGENT_SDK_DIR?.trim();
  return dir ? dir : null;
}

type Importer = (specifier: string) => Promise<unknown>;
const nativeImport: Importer = (specifier) => import(/* webpackIgnore: true */ specifier);

function isSdk(mod: unknown): mod is ClaudeAgentSdk {
  return !!mod && typeof (mod as { query?: unknown }).query === "function";
}

/**
 * The package entry inside `<dir>/node_modules` ONLY. Read from its package.json
 * instead of require.resolve, which would also search NODE_PATH and global
 * folders and could pick up a copy from outside the agent-SDK directory.
 */
function entryIn(dir: string, pkg: string): string {
  const root = join(dir, "node_modules", ...pkg.split("/"));
  const meta = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    main?: string;
    exports?: Record<string, unknown> | string;
  };
  const dot = typeof meta.exports === "object" && meta.exports !== null ? meta.exports["."] : meta.exports;
  const rel =
    typeof dot === "string"
      ? dot
      : dot && typeof dot === "object"
        ? ((dot as Record<string, unknown>)["import"] ?? (dot as Record<string, unknown>)["default"])
        : meta.main;
  if (typeof rel !== "string" || rel.includes("..")) throw new Error("no usable entry");
  return join(root, rel);
}

let cached: ClaudeAgentSdk | null = null;
let attempt = 0;

/**
 * Load the SDK, or throw ClaudeAgentSdkMissingError. `importer` and `env` are
 * injectable for tests.
 */
export async function loadClaudeAgentSdk(
  importer: Importer = nativeImport,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ClaudeAgentSdk> {
  if (cached) return cached;
  const pkg: string = CLAUDE_AGENT_SDK_PACKAGE;
  try {
    const mod = await importer(pkg);
    if (isSdk(mod)) return (cached = mod);
  } catch {
    // not resolvable normally: try the agent-SDK directory
  }
  const dir = agentSdkDir(env);
  if (dir) {
    try {
      // A fresh URL per attempt: Node caches a FAILED import of a URL for the life of
      // the process, so after a partial install (a dependency still missing) a retry
      // of the same URL would fail forever. Only a success is kept (below).
      const url = `${pathToFileURL(entryIn(dir, pkg)).href}?attempt=${++attempt}`;
      const mod = await importer(url);
      if (isSdk(mod)) return (cached = mod);
    } catch {
      // not installed there either
    }
  }
  throw new ClaudeAgentSdkMissingError();
}

/** True when a local run can start (the SDK loads). Never throws. */
export async function claudeAgentSdkAvailable(
  importer: Importer = nativeImport,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  try {
    await loadClaudeAgentSdk(importer, env);
    return true;
  } catch {
    return false;
  }
}

/**
 * Can a LOCAL run start? True when the SDK loads, or when the E2E mock SDK
 * factory is installed (Playwright drives scripted phases without the SDK).
 * Used by the runner and, BEFORE any run row is created, by the run APIs.
 */
export async function localRunSdkReady(): Promise<boolean> {
  if ((globalThis as Record<string, unknown>)["__arth_e2e_sdk_factory"]) return true;
  return claudeAgentSdkAvailable();
}

/** @internal Tests only. */
export function __resetClaudeAgentSdkForTests(): void {
  cached = null;
}
