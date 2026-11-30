/**
 * runs-runtime.ts — lazy singleton shim for engine runs infrastructure.
 *
 * Dashboard API handlers are thin wrappers. They delegate to engine modules
 * imported from @arth/engine (the workspace package). The RunRunner, RunsRepo,
 * and RunControlQueue are process-level singletons so all Next.js route handlers
 * in the same process share one instance.
 *
 * Boundary rule (AD-7 / M10): dashboard NEVER imports from engine dist paths
 * (blocked by eslint no-restricted-imports). We import ONLY from @arth/engine.
 */

import {
  createDb,
  createRunsRepo,
  RunRunner,
  Narrator,
  FlagRegistry,
  RunControlQueue,
  getRunControlQueue as _engineGetRunControlQueue,
  getRunEventBus,
  createFindingsRepo,
} from "@arth/engine";
import type { EngineDb, FindingsRepo } from "@arth/engine";

// Re-export for route handler convenience
export type { RunsRepo } from "@arth/engine";
export {
  ConcurrentRunError,
  RunControlQueue,
  InjectTooLongError,
  InjectRateLimitError,
  RunRunner,
  MissingApiKeyError,
  ClaudeAgentSdkMissingError,
  localRunSdkReady,
  CLAUDE_AGENT_SDK_INSTALL_COMMAND,
  SkipDependencyError,
  ShipGateNotConfirmed,
  getRunEventBus,
} from "@arth/engine";

// ─── Process-level singleton ──────────────────────────────────────────────────

const g = globalThis as unknown as {
  __arth_runs_runtime?: {
    db: EngineDb;
    repo: ReturnType<typeof createRunsRepo>;
    runner: RunRunner;
  };
  // Pinned to globalThis so that ALL Next.js webpack chunks (each route handler
  // gets its own bundle of @arth/engine with a separate module-level _controlQueue)
  // share the SAME RunControlQueue instance.  Without this, the inject route's
  // control.inject() queues to a different object than the RunRunner's popInjections().
  __arth_control_queue?: RunControlQueue;
};

function getConnectionString(): string {
  return process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";
}

/**
 * Get the singleton RunControlQueue for this process.
 *
 * Pinned to globalThis so that ALL Next.js route-handler webpack chunks — each
 * of which gets its own copy of @arth/engine and its own module-level
 * _controlQueue variable — share ONE instance.  This prevents the inject route
 * from writing to a different queue than the one the RunRunner drains.
 */
export function getRunControlQueue(): RunControlQueue {
  if (!g.__arth_control_queue) {
    g.__arth_control_queue = _engineGetRunControlQueue();
  }
  return g.__arth_control_queue;
}

function _bootstrap(): NonNullable<typeof g.__arth_runs_runtime> {
  if (g.__arth_runs_runtime) return g.__arth_runs_runtime;

  const { db } = createDb(getConnectionString());
  const repo = createRunsRepo(db);
  const bus = getRunEventBus();
  const control = getRunControlQueue();

  // Narrator: instantiate with empty bundles list — bundles are discovered at run
  // start via bundle-discovery. API key is read from env at call time (FIX-A18).
  const narrator = new Narrator({ repo, bus });

  // FlagRegistry: empty bundles list — populated at run start from options.
  const flagRegistry = new FlagRegistry([]);

  // E2E: when ARTH_E2E_MOCK_SDK=1, use a mocked SDK factory instead of the real one.
  // This allows Playwright E2E tests to run without a real Claude Code process.
  // We hide the require from webpack's static analysis using eval('require') so the
  // E2E fixture is not bundled into the production Next.js build.
  if (process.env.ARTH_E2E_MOCK_SDK === "1") {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-eval
    const dynRequire = eval("require") as NodeRequire;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = dynRequire("path") as typeof import("path");
    // Use process.cwd() (always the dashboard package root when pnpm dev runs)
    // rather than __dirname, which inside the Next.js webpack bundle resolves to
    // the compiled page output dir (.next/server/app/<route>/) — not the source tree.
    // Load the .cjs file (plain CommonJS) so Node can require it without tsx.
    const fixturesPath = path.resolve(process.cwd(), "e2e/fixtures/mocked-runner.cjs");
    const { installMockedSdkAdapter } = dynRequire(fixturesPath) as {
      installMockedSdkAdapter: (opts: { runner: unknown }) => void;
    };
    const runner = new RunRunner({ repo, bus, control, narrator, flagRegistry, db });
    installMockedSdkAdapter({ runner });
    g.__arth_runs_runtime = { db, repo, runner };
    return g.__arth_runs_runtime;
  }

  // #97: pass db so RunRunner can write synthesized spans/traces via the
  // orchestrate→OTel bridge (gated on ARTH_ORCHESTRATE_OTEL_BRIDGE=1).
  const runner = new RunRunner({ repo, bus, control, narrator, flagRegistry, db });

  g.__arth_runs_runtime = { db, repo, runner };
  return g.__arth_runs_runtime;
}

/**
 * Get the singleton RunsRepo instance for this process.
 */
export function getRunsRepo(): ReturnType<typeof createRunsRepo> {
  return _bootstrap().repo;
}

/**
 * Get the singleton RunRunner instance for this process.
 */
export function getRunRunner(): RunRunner {
  return _bootstrap().runner;
}

/**
 * Get the singleton EngineDb for this process (cloud-OTLP route persists with it).
 */
export function getEngineDb(): EngineDb {
  return _bootstrap().db;
}

const gf = globalThis as unknown as { __arth_findings_repo?: FindingsRepo };

/** Get the singleton FindingsRepo (cloud_findings) for this process. */
export function getFindingsRepo(): FindingsRepo {
  if (gf.__arth_findings_repo) return gf.__arth_findings_repo;
  gf.__arth_findings_repo = createFindingsRepo(_bootstrap().db);
  return gf.__arth_findings_repo;
}
