/**
 * GET /api/experiments
 *
 * Returns distinct arth.experiment labels with trace counts and first/last seen.
 * Query params:
 *   ?since=ISO              (default: 7 days ago)
 *   ?include_archived=true  (bypass auto-tag cap of 12 most recent)
 *
 * Response 200: Array<{ label, traceCount, firstSeen, lastSeen }>
 * Empty state: [] (never 500 — EC-2)
 *
 * Auto-* labels are capped to 12 most recent (by lastSeen) unless
 * include_archived=true. Manual labels are never capped. Cap is applied
 * inside listExperimentLabels() so server-rendered /experiments page and
 * this JSON endpoint stay in lockstep.
 */

import { NextRequest, NextResponse } from "next/server";
import { listExperimentLabels } from "@/lib/queries-sessions";
import { sevenDaysAgo } from "@/lib/date-helpers";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export interface ExperimentLabel {
  label: string;
  traceCount: number;
  firstSeen: string;
  lastSeen: string;
}

export async function GET(req: NextRequest) {
  const sinceParam = req.nextUrl.searchParams.get("since");
  let since: string;
  if (sinceParam) {
    const parsed = new Date(sinceParam);
    since = (Number.isNaN(parsed.getTime()) ? sevenDaysAgo() : parsed).toISOString();
  } else {
    since = sevenDaysAgo().toISOString();
  }
  const includeArchived = req.nextUrl.searchParams.get("include_archived") === "true";

  try {
    const labels = await listExperimentLabels(since, includeArchived);
    return NextResponse.json(labels);
  } catch {
    return NextResponse.json([]);
  }
}
