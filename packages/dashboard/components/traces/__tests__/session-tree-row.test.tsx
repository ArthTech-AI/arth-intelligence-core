/**
 * Tests for the Traces tab session-grouped hierarchy.
 *
 * Covers:
 *   - zero sessions → empty state renders
 *   - one session with 1 segment → expanded by default, no divider
 *   - one session with 4 segments → collapsed by default (> 3 rule)
 *   - open (live) vs ended (closed) session state
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup, screen, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { SessionWithSegmentsAndTraces, SegmentWithTraces } from "@/lib/traces-schema";

// ─── Mocks ────────────────────────────────────────────────────────────────────

// Timestamp is a client component that calls toLocaleString — stub it out
vi.mock("@/components/shared/timestamp", () => ({
  Timestamp: ({ date, className }: { date: string | null; className?: string }) => (
    <span className={className}>{date ?? "—"}</span>
  ),
}));

// IdleGapDivider renders a role=separator — keep the real one
// (it doesn't depend on any browser-only APIs)

// ─── Component imports (AFTER mocks) ─────────────────────────────────────────

import { SessionTreeRow } from "../session-tree-row";

afterEach(cleanup);

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function makeSeg(
  overrides: Partial<SegmentWithTraces> & { segmentIdx: number },
): SegmentWithTraces {
  const idx = overrides.segmentIdx;
  return {
    startedAt: "2024-01-15T10:00:00.000Z",
    endedAt: "2024-01-15T10:30:00.000Z",
    boundaryReason: "session_start",
    spanCount: 5,
    durationMs: 1800000,
    costUsd: 0.05,
    dominantSkill: null,
    segmentationSource: "live",
    manualOverride: false,
    traceIds: [`trace-${idx}`],
    traces: [],
    ...overrides,
  };
}

function makeSession(
  overrides: Partial<SessionWithSegmentsAndTraces> & {
    segments: SegmentWithTraces[];
  },
): SessionWithSegmentsAndTraces {
  const segs = overrides.segments;
  return {
    sessionId: "session-abc123",
    projectId: "my-project",
    projectName: null,
    startedAt: segs[0]?.startedAt ?? "2024-01-15T10:00:00.000Z",
    endedAt: segs[segs.length - 1]?.endedAt ?? null,
    maxLastSpanAt: null,
    totalSegments: segs.length,
    totalTraces: segs.length,
    totalSpans: segs.reduce((s, g) => s + g.spanCount, 0),
    totalCostUsd: 0.1,
    totalDurationMs: 3600000,
    isOrchestrate: false,
    runId: null,
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("SessionTreeRow — 1 segment (expanded by default)", () => {
  it("renders session id and project", () => {
    const session = makeSession({ segments: [makeSeg({ segmentIdx: 1 })] });
    const { container } = render(<SessionTreeRow session={session} />);
    const details = container.querySelector("details")!;
    expect(details).toBeInTheDocument();
    // ≤ 3 segments → open by default
    expect(details.hasAttribute("open")).toBe(true);
    // sessionId "session-abc123" → slice(0,8) = "session-"
    expect(container.textContent).toContain("session-");
    expect(container.textContent).toContain("my-project");
  });

  it("renders the single segment row", () => {
    const session = makeSession({ segments: [makeSeg({ segmentIdx: 1 })] });
    render(<SessionTreeRow session={session} />);
    const segRows = screen.getAllByTestId("segment-row");
    expect(segRows).toHaveLength(1);
  });

  it("renders a trace chip linking to /traces/<traceId>", () => {
    const session = makeSession({ segments: [makeSeg({ segmentIdx: 1, traceIds: ["trace-aabbcc"] })] });
    render(<SessionTreeRow session={session} />);
    const chip = screen.getByRole("link", { name: /view trace trace-aabbcc/i });
    expect(chip).toHaveAttribute("href", "/traces/trace-aabbcc");
    expect(chip.textContent).toContain("#trace-aa");
  });

  it("does NOT render an idle-gap divider for a single segment", () => {
    const session = makeSession({ segments: [makeSeg({ segmentIdx: 1 })] });
    const { container } = render(<SessionTreeRow session={session} />);
    const dividers = container.querySelectorAll("[role='separator']");
    expect(dividers).toHaveLength(0);
  });
});

describe("SessionTreeRow — 4 segments (collapsed by default)", () => {
  const fourSegments = [
    makeSeg({ segmentIdx: 1, endedAt: "2024-01-15T10:30:00.000Z" }),
    makeSeg({ segmentIdx: 2, startedAt: "2024-01-15T11:00:00.000Z", endedAt: "2024-01-15T11:30:00.000Z" }),
    makeSeg({ segmentIdx: 3, startedAt: "2024-01-15T12:00:00.000Z", endedAt: "2024-01-15T12:30:00.000Z" }),
    makeSeg({ segmentIdx: 4, startedAt: "2024-01-15T13:00:00.000Z", endedAt: "2024-01-15T13:30:00.000Z" }),
  ];

  it("is collapsed by default (> 3 segments)", () => {
    const session = makeSession({ segments: fourSegments });
    const { container } = render(<SessionTreeRow session={session} />);
    const details = container.querySelector("details")!;
    expect(details.hasAttribute("open")).toBe(false);
  });

  it("renders all 4 segment rows in the collapsed details content", () => {
    const session = makeSession({ segments: fourSegments });
    render(<SessionTreeRow session={session} />);
    const segRows = screen.getAllByTestId("segment-row");
    expect(segRows).toHaveLength(4);
  });

  it("renders idle-gap dividers between segments that have gaps", () => {
    const session = makeSession({ segments: fourSegments });
    const { container } = render(<SessionTreeRow session={session} />);
    // Segments 1→2, 2→3, 3→4 each have a 30-min gap (ended 10:30, started 11:00 etc.)
    const dividers = container.querySelectorAll("[role='separator']");
    expect(dividers).toHaveLength(3);
  });

  it("shows total segment count in summary row", () => {
    const session = makeSession({ segments: fourSegments });
    const { container } = render(<SessionTreeRow session={session} />);
    const summary = container.querySelector("summary")!;
    expect(summary.textContent).toContain("4 segments");
  });
});

describe("SessionTreeRow — open (live) session", () => {
  it("shows Live indicator in summary when recent activity", () => {
    const openSeg = makeSeg({ segmentIdx: 1, endedAt: null });
    const session = makeSession({
      segments: [openSeg],
      endedAt: null,
      // Activity within the 2-min liveness window
      maxLastSpanAt: new Date(Date.now() - 30_000).toISOString(),
    });
    render(<SessionTreeRow session={session} />);
    const liveElements = screen.getAllByText("Live");
    expect(liveElements.length).toBeGreaterThanOrEqual(1);
  });

  it("does NOT show session-summary Live when last span is stale (>2 min)", () => {
    // Quick-exit case: segment is open but no recent activity. Pre-fix this
    // showed "Live" forever; post-fix it must NOT, because we now require
    // recent activity, not just an open segment.
    const openSeg = makeSeg({ segmentIdx: 1, endedAt: null });
    const session = makeSession({
      segments: [openSeg],
      endedAt: null,
      // Last span 10 min ago — outside the liveness window
      maxLastSpanAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    });
    const { container } = render(<SessionTreeRow session={session} />);
    // The session-summary Live badge must NOT render.
    const summary = container.querySelector("summary")!;
    expect(summary.textContent).not.toContain("Live");
  });

  it("does NOT show a segment-row Live badge once the session is past the 2-min window (#296)", () => {
    // SessionEnd never closed the segment (endedAt null), last span 10 min ago:
    // the segment row must agree with the Hub and not claim Live.
    const openSeg = makeSeg({ segmentIdx: 1, endedAt: null });
    const session = makeSession({
      segments: [openSeg],
      endedAt: null,
      maxLastSpanAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    });
    render(<SessionTreeRow session={session} />);
    expect(screen.queryByText("Live")).not.toBeInTheDocument();
  });

  it("shows the segment-row Live badge while the session is live", () => {
    const openSeg = makeSeg({ segmentIdx: 1, endedAt: null });
    const session = makeSession({
      segments: [openSeg],
      endedAt: null,
      maxLastSpanAt: new Date(Date.now() - 30_000).toISOString(),
    });
    const { container } = render(<SessionTreeRow session={session} />);
    const row = container.querySelector('[data-testid="segment-row"]')!;
    expect(row.textContent).toContain("Live");
  });

  it("does NOT show Live when maxLastSpanAt is null (no activity ever)", () => {
    // Engine has no last_span_at recorded yet — treat as not-live, not as
    // 'stuck Live forever'. Matches the deriveLifecycleState 'stale' branch.
    const openSeg = makeSeg({ segmentIdx: 1, endedAt: null });
    const session = makeSession({
      segments: [openSeg],
      endedAt: null,
      maxLastSpanAt: null,
    });
    const { container } = render(<SessionTreeRow session={session} />);
    const summary = container.querySelector("summary")!;
    expect(summary.textContent).not.toContain("Live");
  });
});

describe("SessionTreeRow — ended (closed) session", () => {
  it("does NOT show Live indicator", () => {
    const session = makeSession({ segments: [makeSeg({ segmentIdx: 1 })] });
    render(<SessionTreeRow session={session} />);
    // No live indicators anywhere
    expect(screen.queryByText("Live")).not.toBeInTheDocument();
  });
});
