/**
 * Scanner orchestrator — runs all registered scanners in parallel.
 * Side-effect imports register each scanner at module load time.
 */
import type { SessionSnapshot } from "../parsers/claude-code-parser.js";
import type { ScanOptions } from "./types.js";
import { DEFAULT_SCAN_OPTIONS } from "./types.js";
import { getAllScanners } from "./registry.js";

// ─── Side-effect imports: register all scanners ─────────────────────────────
import "./claude-code-scanner.js";
import "./codex-scanner.js";

/**
 * Scan all registered tools for live sessions matching the project path.
 * 1. Parallel hasData() — fast stat checks (~5ms total)
 * 2. Parallel scan() — only for tools with data
 * 3. Merge + sort: active first, then most recent
 */
export async function scanAllSessions(
  projectPath: string,
  options?: Partial<ScanOptions>,
): Promise<SessionSnapshot[]> {
  const opts: ScanOptions = {
    cutoffMs: options?.cutoffMs ?? DEFAULT_SCAN_OPTIONS.cutoffMs,
    activeThresholdMs: options?.activeThresholdMs ?? DEFAULT_SCAN_OPTIONS.activeThresholdMs,
    maxFiles: options?.maxFiles ?? DEFAULT_SCAN_OPTIONS.maxFiles,
    skipSessionIds: options?.skipSessionIds,
  };

  const scanners = getAllScanners();

  // Phase 1: parallel hasData() checks
  const hasDataResults = await Promise.all(
    scanners.map(async (s) => {
      try {
        return { scanner: s, has: await s.hasData(projectPath) };
      } catch {
        return { scanner: s, has: false };
      }
    }),
  );

  const activeScanners = hasDataResults.filter((r) => r.has).map((r) => r.scanner);

  // Phase 2: parallel scan()
  const scanResults = await Promise.all(
    activeScanners.map(async (s) => {
      try {
        return await s.scan(projectPath, opts);
      } catch {
        return [];
      }
    }),
  );

  // Phase 3: merge + sort
  const snapshots = scanResults.flat();

  snapshots.sort((a, b) => {
    if (a.status === "active" && b.status !== "active") return -1;
    if (b.status === "active" && a.status !== "active") return 1;
    return new Date(b.startTime).getTime() - new Date(a.startTime).getTime();
  });

  return snapshots;
}

// Re-export types for convenience
export type { LiveScanner, ScanOptions } from "./types.js";
export { registerScanner, getScanner, getAllScanners } from "./registry.js";
export { detectCladeBlocks } from "./clade-detector.js";
