/**
 * Arth OTLP ingestion server — Hono on @hono/node-server
 *
 * Listens on ENGINE_HOST:ENGINE_PORT (default 127.0.0.1:4319) and provides:
 *   - OTLP HTTP receiver: POST /v1/traces, /v1/metrics, /v1/logs
 *   - REST query API: /api/health, /api/traces, /api/projects, /api/sessions
 *   - Backfill endpoint: POST /api/ingest/jsonl
 *
 * This file is intentionally thin: it wires the focused route modules together
 * and owns the server lifecycle (startServer). All route logic lives in server/.
 */

import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { registerSseRoutes } from "./api/sse-handler.js";
import { registerRunSseRoutes } from "./api/run-sse-handler.js";
import { registerOtlpRoutes } from "./server/otlp-routes.js";
import { registerAdminRoutes } from "./server/admin-routes.js";
import { registerSegmentRoutes } from "./server/segment-routes.js";
import { registerScoresRoutes } from "./server/scores-routes.js";
import { registerEvaluationRoutes } from "./server/evaluation-routes.js";
import { registerGithubEvaluationWebhookRoutes } from "./server/github-evaluation-webhook-routes.js";
import { initMemoryAttachment } from "./memory/config.js";
import { startReconciliationWorker, stopReconciliationWorker } from "./server/reconciler.js";
import { assertSecurePosture, coreAuthWarning, requireRole, sealAuthRegistration } from "./server/auth.js";
import { engineBindRefusal, engineContainerClaimWarning, exposureWarning } from "./server/bind-posture.js";
import { getDb } from "./server/utils.js";
import { allowedHostsWarning, hostGuard } from "./server/host-guard.js";

const PORT = Number(process.env.ENGINE_PORT ?? 4319);
// Loopback only: no LAN access at launch. Outside the Docker image a
// non-loopback ENGINE_HOST refuses to start (startServer, R7). The image sets
// ENGINE_HOST=0.0.0.0 (in-container only) and is only ever published on
// 127.0.0.1. `||`, not `??`:
// ENGINE_HOST="" must stay loopback (@hono/node-server binds `::` for "").
const HOST = process.env.ENGINE_HOST || "127.0.0.1";

// ─── Upsert helpers (all writes in one transaction) ───────────────────────────

import { persistNormalized } from "./ingestion/persist.js";
import { watcherProjectsDir } from "./run-explorer/transcript-files.js";
export { persistNormalized };

// ─── App ──────────────────────────────────────────────────────────────────────

const app = new Hono();

// ─── DNS-rebinding guard — FIRST, before auth and every handler ───────────────
//
// Refuses any Host that is not loopback (or, in the Docker image, a
// container-internal name, or an ARTH_ALLOWED_HOSTS entry) with 421, any Origin
// on the ingest routes with 403, and any non-loopback browser Origin on other
// state-changing requests with 403. See server/host-guard.ts.
app.use("*", hostGuard());

// ─── Shared Arth JWT auth — Phase 1 (DEFAULT-OFF) ─────────────────────────────
//
// These route-prefix guards are registered BEFORE the route groups so they wrap
// the matching handlers. requireRole() is a transparent pass-through while
// AUTH_ENABLED !== "true" (the default), so all of this is a NO-OP today —
// behavior is identical to pre-auth. Enforcement (401/403) engages only when
// AUTH_ENABLED="true" (Phase 3). startServer() runs assertSecurePosture() at
// boot: cloud/production + auth disabled → refuse to boot (fail-closed), so
// the flag cannot silently regress once flipped.
//
// Route → role map:
//   OPEN   (no guard):  /health, /api/health
//   reader:             /api/traces*, /api/sessions*, /api/projects,
//                       /api/sessions-traces-tree, /api/stream/*
//   writer:             segment mutations (merge/split/reset),
//                       ingest (/v1/traces, /v1/metrics, /v1/logs, /api/ingest/jsonl)
//
// Health stays unguarded: no prefix below matches /health or /api/health.

// reads → reader
app.use("/api/traces", requireRole("reader"));
app.use("/api/traces/*", requireRole("reader"));
app.use("/api/sessions", requireRole("reader"));
app.use("/api/sessions/*", requireRole("reader"));
app.use("/api/projects", requireRole("reader"));
app.use("/api/sessions-traces-tree", requireRole("reader"));
app.use("/api/stream/*", requireRole("reader"));
app.use("/api/evaluations", requireRole("reader"));
app.use("/api/evaluations/*", requireRole("reader"));

// segment mutations → writer (override the reader guard on /api/sessions/*; both
// run in order, so a reader token 403s here while a writer/admin token passes)
app.use("/api/sessions/:sessionId/segments/merge", requireRole("writer"));
app.use("/api/sessions/:sessionId/segments/split", requireRole("writer"));
app.use("/api/sessions/:sessionId/segments/reset", requireRole("writer"));

// ingest → writer
app.use("/v1/traces", requireRole("writer"));
app.use("/v1/metrics", requireRole("writer"));
app.use("/v1/logs", requireRole("writer"));
app.use("/api/ingest/jsonl", requireRole("writer"));
app.use("/api/evaluations/attempts", requireRole("writer"));
app.use("/api/evaluations/outcomes", requireRole("writer"));

// M2.1 (#56) — SSE streaming routes (/api/stream/sessions[/:id]). Subscribes
// to the process-singleton ArthEventBus that persistNormalized publishes to.
registerSseRoutes(app);

// Phase 1 — Run SSE streaming routes:
//   /api/stream/runs/:runId                          (orchestrate detail view)
//   /api/stream/projects/:projectId/runs/stream      (run-list view; summary updates only)
registerRunSseRoutes(app);

registerOtlpRoutes(app);
registerAdminRoutes(app);
registerSegmentRoutes(app);
// arth-router history adapter (GET /api/scores) — integration plan Phase 2.
registerScoresRoutes(app);
registerEvaluationRoutes(app);
registerGithubEvaluationWebhookRoutes(app);

// ─── Start ────────────────────────────────────────────────────────────────────

export { app };

/**
 * Start the server. Called explicitly by the server entrypoint.
 * Not called automatically on import so test files can import `app` without
 * binding a real port.
 */
export function startServer(): void {
  // R7: refuse a non-loopback host-run bind before anything starts or binds.
  const refusal = engineBindRefusal();
  if (refusal) {
    console.error(refusal);
    process.exit(1);
  }
  const claim = engineContainerClaimWarning();
  if (claim) console.warn(claim);
  const hostsWarning = allowedHostsWarning();
  if (hostsWarning) console.warn(hostsWarning);
  // #233 Phase 3: cloud/production + auth disabled → refuse to boot. Runs here
  // (boot-time) rather than at import so tests exercising `app` are unaffected.
  assertSecurePosture();
  // Auth extensions register before boot (team entry); none may be added later.
  sealAuthRegistration();
  // Core build + AUTH_ENABLED=true: enforced with no resolver, so every guarded route 401s.
  const authWarning = coreAuthWarning();
  if (authWarning) console.warn(authWarning);

  startReconciliationWorker();

  // arth-memory auto-attach: probe ARTH_MEMORY_URL once at boot. Unset or
  // unreachable ⇒ sink/panels/env-injection/gates stay silently off (F8).
  void initMemoryAttachment();

  const server = serve({ fetch: app.fetch, port: PORT, hostname: HOST }, (info) => {
    const host = info.address.includes(":") ? `[${info.address}]` : info.address;
    console.log(`[arth-engine] OTLP server listening on http://${host}:${info.port}`);
    const warning = exposureWarning(info.address);
    if (warning) console.warn(warning);
  });

  // Session-watcher — synthesizes spans from CC's session JSONL transcripts for
  // sessions the toolkit hook didn't cover. Mounted at CLAUDE_PROJECTS_DIR
  // (defaults to /host-claude-projects inside container). Gated by env so
  // unit tests / one-shot scripts can opt out.
  const ccProjectsDir = watcherProjectsDir();
  let watcher: { stop: () => Promise<void> } | null = null;
  if (process.env.DISABLE_SESSION_WATCHER !== "1") {
    import("./session-watcher/watcher.js")
      .then(({ startSessionWatcher }) => {
        watcher = startSessionWatcher(
          { db: getDb(), persistFn: persistNormalized },
          { rootDir: ccProjectsDir },
        );
        console.log(`[arth-engine] session-watcher started on ${ccProjectsDir}`);
      })
      .catch((err) => {
        console.error("[arth-engine] session-watcher failed to start:", err);
      });
  }

  // Graceful shutdown — clear the reconciliation worker
  const shutdown = (): void => {
    stopReconciliationWorker();
    if (watcher) watcher.stop().catch(() => {});
    server.close();
    process.exit(0);
  };

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
