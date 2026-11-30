import type { SpanRow } from "@/lib/traces-schema";

// ─── Types ────────────────────────────────────────────────────────────────────

interface SpanDensitySparklineProps {
  spans: SpanRow[];
  traceStartNs: bigint;
  traceDurationMs: number;
  width?: number;
  height?: number;
  buckets?: number;
}

// ─── Component (Server) ───────────────────────────────────────────────────────

export function SpanDensitySparkline({
  spans,
  traceStartNs,
  traceDurationMs,
  width = 80,
  height = 20,
  buckets = 20,
}: SpanDensitySparklineProps) {
  if (traceDurationMs <= 0 || spans.length === 0) {
    return <svg width={width} height={height} aria-hidden="true" />;
  }

  // Count spans per time bucket
  const counts = new Array<number>(buckets).fill(0);
  for (const span of spans) {
    if (span.startNs == null) continue;
    const offsetMs = Number(span.startNs - traceStartNs) / 1_000_000;
    const bucket = Math.floor((offsetMs / traceDurationMs) * buckets);
    const clampedBucket = Math.max(0, Math.min(bucket, buckets - 1));
    counts[clampedBucket]++;
  }

  const maxCount = Math.max(1, ...counts);
  const barW = width / buckets;
  const padding = 1;

  return (
    <svg
      width={width}
      height={height}
      aria-label="Span density over time"
      role="img"
      style={{ display: "block" }}
    >
      {counts.map((count, i) => {
        const barH = (count / maxCount) * (height - padding);
        return (
          <rect
            key={i}
            x={i * barW + 0.5}
            y={height - barH}
            width={Math.max(1, barW - 1)}
            height={barH}
            rx={0.5}
            fill="#6366f1"
            opacity={0.6 + (count / maxCount) * 0.4}
          />
        );
      })}
    </svg>
  );
}
