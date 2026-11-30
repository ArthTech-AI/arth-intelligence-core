/**
 * SDK adapter — wraps @anthropic-ai/claude-agent-sdk query() with orchestration concerns.
 *
 * Responsibilities:
 *   - Map installed bundles → SDK plugins option
 *   - Inject ARTH_RUN_ID + CLAUDE_AUTOPILOT env vars
 *   - Wire onElicitation + hooks callbacks (from hook-bridge.ts)
 *   - Enforce 50MB output cap per phase (EC-B)
 *   - Abort: K6 error (per Phase 0 finding) → typed RunAborted
 *   - Cleanup on abandoned iterator via try/finally
 *
 * Phase 0 finding: AbortController throws K6 error, NOT AbortError.
 * Check by message ("aborted") or constructor name ("K6" | "AbortError").
 */

import type { SDKMessage, Options } from "@anthropic-ai/claude-agent-sdk";
import { loadClaudeAgentSdk } from "./agent-sdk.js";
import type { InstalledBundle } from "./bundle-discovery.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export type SdkHooks = Options["hooks"];
export type ElicitationCallback = NonNullable<Options["onElicitation"]>;

export interface SdkSessionOptions {
  /** Prompt/command, e.g. "/planning my-feature --lite" */
  prompt: string;
  /** Project repo path — sets cwd for the SDK session */
  cwd: string;
  permissionMode: "plan" | "acceptEdits" | "bypassPermissions";
  /** Run ID stamped into env for subprocess access */
  runId: string;
  /** Installed bundles; each resolved to a {type:'local', path} plugin entry */
  bundles: InstalledBundle[];
  /** Slash commands to preload (e.g. ['planning', 'implement', 'qa']) */
  requiredSkills: string[];
  /** Hook callbacks built by hook-bridge.ts */
  hooks: SdkHooks;
  /** Elicitation callback built by hook-bridge.ts */
  onElicitation: ElicitationCallback;
  /** Abort signal; when fired → RunAborted */
  abortSignal: AbortSignal;
}

/** Typed error for intentional SDK session aborts. */
export class RunAborted extends Error {
  constructor(
    public readonly runId: string,
    public readonly messageIndex: number,
    cause?: unknown
  ) {
    super(`Run ${runId} aborted at message ${messageIndex}`);
    this.name = "RunAborted";
    this.cause = cause;
  }
}

/** Typed error wrapping unexpected SDK/iterator failures. */
export class SdkSessionError extends Error {
  constructor(
    public readonly runId: string,
    public readonly messageIndex: number,
    cause: unknown
  ) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    super(`SDK session error at message ${messageIndex} in run ${runId}: ${msg}`);
    this.name = "SdkSessionError";
    this.cause = cause;
  }
}

/** Thrown when the SDK process did not stop after abort and had to be SIGKILL'd. */
export class SdkProcessKillForced extends Error {
  constructor(public readonly runId: string) {
    super(`SDK process for run ${runId} did not terminate after abort — forced SIGKILL`);
    this.name = "SdkProcessKillForced";
  }
}

// ─── Output cap constants ─────────────────────────────────────────────────────

/** 50MB hard cap per phase — EC-B. */
export const OUTPUT_CAP_BYTES = 50 * 1024 * 1024;

// ─── Abort detection ──────────────────────────────────────────────────────────

/**
 * Determine if a thrown error is an SDK abort.
 * Phase 0 finding: AbortController throws K6 (not AbortError).
 * FIX-A2: strict name-only check — message substring path removed.
 * Real subprocess errors with "aborted" in their message must propagate as SdkSessionError.
 */
function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const name = err.constructor?.name ?? err.name;
  return name === "K6" || name === "AbortError";
}

// ─── Core iterator ────────────────────────────────────────────────────────────

/**
 * Wrap SDK query() for a single SDK session.
 *
 * Yields SDKMessages from the SDK iterator.
 * On abort: catches K6/AbortError, re-throws as RunAborted.
 * On other error: re-throws as SdkSessionError with run context.
 * On abandoned caller (break): cleans up via try/finally.
 * Tracks output bytes; emits truncation marker at OUTPUT_CAP_BYTES.
 */
export async function* runSdkSession(
  opts: SdkSessionOptions
): AsyncGenerator<SDKMessage & { _outputBytes?: number }> {
  const {
    prompt,
    cwd,
    permissionMode,
    runId,
    bundles,
    requiredSkills,
    hooks,
    onElicitation,
    abortSignal,
  } = opts;

  // Map bundles → SDK plugin config
  const plugins: Array<{ type: "local"; path: string }> = bundles.map((b) => ({
    type: "local" as const,
    path: b.localPath,
  }));

  // Build AbortController wired to caller's signal.
  // MEDIUM: when abort fires, schedule a 5s SIGKILL-equivalent fallback.
  // If the SDK iterator does not yield/throw within 5s of the abort signal,
  // we throw SdkProcessKillForced so the caller treats it as a hard kill.
  const controller = new AbortController();
  const onAbort = () => {
    controller.abort();
    // 5s guard: if the iterator hasn't terminated, throw SdkProcessKillForced.
    killTimer = setTimeout(() => {
      if (!iteratorTerminated) {
        throw new SdkProcessKillForced(runId);
      }
    }, 5000);
  };
  abortSignal.addEventListener("abort", onAbort, { once: true });

  // Env: inherit process env + inject arth-specific vars
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env["ARTH_RUN_ID"] = runId;
  env["CLAUDE_AUTOPILOT"] = "1";
  // ANTHROPIC_API_KEY is already in process.env — included via spread above

  const options: Options = {
    abortController: controller,
    cwd,
    permissionMode,
    allowDangerouslySkipPermissions: permissionMode === "bypassPermissions",
    plugins,
    skills: requiredSkills.length > 0 ? requiredSkills : undefined,
    env,
    hooks,
    onElicitation,
  };

  let msgIndex = 0;
  let outputBytes = 0;
  let truncationEmitted = false;

  // #80 fix: prepend ARTH_RUN_ID marker to prompt so the JSONL parser can extract run_id.
  // Options.env propagates to child processes (confirmed Phase 0) but is NOT serialized
  // into the JSONL message stream — so msg.env is always undefined in the parser.
  // The marker in the prompt text IS written to JSONL (first user message) and is the
  // robust path. The parser extracts it from type=user messages.
  const markedPrompt = `<arth_run_id>${runId}</arth_run_id>\n${prompt}`;

  // E2E: if a mocked SDK factory is installed on globalThis (ARTH_E2E_MOCK_SDK=1
  // triggers runs-runtime.ts to call installMockedSdkAdapter which sets this),
  // use it instead of the real @anthropic-ai/claude-agent-sdk query.
  // This lets Playwright tests drive scripted phase lifecycles without spawning Claude Code.
  const mockFactory = (globalThis as Record<string, unknown>)["__arth_e2e_sdk_factory"] as
    | ((input: { prompt: string; options: Options }) => AsyncGenerator<Record<string, unknown>>)
    | undefined;
  // The SDK is optional (not in the core image): loaded on first use, see agent-sdk.ts.
  const iter = mockFactory
    ? mockFactory({ prompt: markedPrompt, options })
    : (await loadClaudeAgentSdk()).query({ prompt: markedPrompt, options });

  // SIGKILL fallback: if abort() is called but the iterator doesn't stop within 5s,
  // we throw SdkProcessKillForced to signal the caller to treat it as a hard kill.
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let iteratorTerminated = false;

  try {
    for await (const msg of iter) {
      // Track output bytes for EC-B cap
      const msgStr = JSON.stringify(msg);
      const msgBytes = Buffer.byteLength(msgStr, "utf8");
      outputBytes += msgBytes;

      if (outputBytes >= OUTPUT_CAP_BYTES && !truncationEmitted) {
        truncationEmitted = true;
        const droppedBytes = outputBytes - OUTPUT_CAP_BYTES;
        // EC-B Phase 5: emit a human-readable system narration marker BEFORE the hard-stop
        // so the user sees why output stopped. The runner renders this as kind='system'.
        yield {
          type: "system",
          subtype: "output_truncation_notice",
          _truncationNotice: true,
          _outputBytes: outputBytes,
          _text: "Output truncated at 50MB cap",
        } as unknown as SDKMessage & { _outputBytes?: number };
        // Then emit the hard-stop marker (runner handles this to mark phase failed)
        yield {
          type: "system",
          subtype: "output_truncated",
          _truncationMarker: true,
          _droppedBytes: droppedBytes,
          _outputBytes: outputBytes,
        } as unknown as SDKMessage & { _outputBytes?: number };
        // FIX-A3: hard-stop after cap — don't continue consuming output
        controller.abort();
        break;
      }

      yield { ...msg, _outputBytes: outputBytes } as SDKMessage & { _outputBytes?: number };
      msgIndex++;
    }
    iteratorTerminated = true;
  } catch (err) {
    iteratorTerminated = true;
    if (isAbortError(err)) {
      throw new RunAborted(runId, msgIndex, err);
    }
    throw new SdkSessionError(runId, msgIndex, err);
  } finally {
    // Always clean up the abort listener to avoid leaks
    abortSignal.removeEventListener("abort", onAbort);
    if (killTimer) clearTimeout(killTimer);
  }

  // T-U-SDK-3: If the controller was aborted (e.g. by truncation cap or caller)
  // but the iterator exited cleanly (no throw), that's fine — just return.
  // The killTimer (scheduled in onAbort) guards against a stuck iterator.
  void iteratorTerminated; // suppress unused warning
}
