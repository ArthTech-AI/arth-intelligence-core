import { NextRequest, NextResponse } from "next/server";

/**
 * Lightweight API endpoint for live session polling.
 * Only calls scanAllSessions — no DB queries for recommendations, insights, etc.
 * Target response time: <500ms.
 *
 * GET /api/live-sessions?project=/path/to/project
 */
export async function GET(request: NextRequest) {
  const projectPath = request.nextUrl.searchParams.get("project");

  if (!projectPath) {
    return NextResponse.json(
      { error: "Missing 'project' query parameter" },
      { status: 400 },
    );
  }

  try {
    const { scanAllSessions } = await import("@arth/engine");

    // Scan with tight active threshold for fast live detection.
    // No skipSessionIds — we want ALL recent sessions for the UI,
    // including already-ingested ones (they may still be active).
    const snapshots = await scanAllSessions(projectPath, {
      activeThresholdMs: 120_000, // 2 min — match scanner default
      maxFiles: 30,
    });

    return NextResponse.json({ sessions: snapshots });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: `Scan failed: ${message}` },
      { status: 500 },
    );
  }
}
