/**
 * Next.js instrumentation hook — runs once at server startup.
 * Starts the background ingestion worker so page loads are pure DB reads.
 *
 * ARTH_DISABLE_INGESTION_WORKER=1 skips the worker — needed in dev when the
 * projects table points at real workspaces whose transcript backlog is large
 * enough to OOM the dev server (scanner memory blowup, see #244).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (process.env.ARTH_DISABLE_INGESTION_WORKER === "1") {
      console.log("[instrumentation] ingestion worker disabled via ARTH_DISABLE_INGESTION_WORKER");
      return;
    }
    const { startWorker } = await import("./lib/ingestion-worker");
    startWorker();
  }
}
