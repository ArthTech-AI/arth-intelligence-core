import { NextResponse } from "next/server";
import { getTraceSpansPage, DEFAULT_TRACE_SPANS_PAGE_LIMIT } from "@/lib/queries-traces";

export const dynamic = "force-dynamic";
export const revalidate = 0;

// #253: capped + cursor-paginated span read for the interactive waterfall
// (Trace tab / TraceMinimap). ?limit=&cursor= — omit both for page 1 at the
// default limit (200). Response carries nextCursor/totalSpanCount so the
// client can render a "Load more (N remaining)" affordance.
const MAX_LIMIT = 1000;

export async function GET(
  req: Request,
  { params }: { params: Promise<{ traceId: string }> },
) {
  const { traceId } = await params;
  if (!traceId) return NextResponse.json({ error: "traceId required" }, { status: 400 });

  const { searchParams } = new URL(req.url);
  const rawLimit = Number(searchParams.get("limit"));
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.trunc(rawLimit), MAX_LIMIT)
      : DEFAULT_TRACE_SPANS_PAGE_LIMIT;
  const rawCursor = searchParams.get("cursor");
  const cursor = rawCursor !== null && rawCursor !== "" && Number.isFinite(Number(rawCursor)) ? Number(rawCursor) : null;

  const page = await getTraceSpansPage(traceId, { limit, cursor });
  if (!page) return NextResponse.json({ error: "trace not found" }, { status: 404 });

  return NextResponse.json({
    traceId: page.traceId,
    traceDurationMs: page.traceDurationMs,
    traceStartNs: page.traceStartNs.toString(),
    spans: page.spans.map((s) => ({
      ...s,
      startNs: s.startNs?.toString() ?? null,
      endNs: s.endNs?.toString() ?? null,
    })),
    nextCursor: page.nextCursor,
    totalSpanCount: page.totalSpanCount,
  });
}
