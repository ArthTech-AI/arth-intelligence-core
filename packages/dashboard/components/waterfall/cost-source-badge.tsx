/**
 * CostSourceBadge — small pill rendered next to a cost value indicating
 * whether the number is exact (reported by Claude Code's native OTEL) or
 * estimated (computed by the toolkit hook from token counts × price table).
 *
 * Customers ask "is this cost accurate?" — this badge answers it without
 * them having to ask. Tied to the `traces.cost_source` column:
 *
 *   - 'native_exact'         → ✓ Reported by Claude Code (green, calm)
 *   - 'hook_inferred'        → ~ Estimated (amber, informational)
 *   - 'expected_but_missing' → ⚠ Native OTEL not enabled (red dot)
 *   - 'unpriced'             → ? Unpriced model: the exact model id has no published
 *                              rate, so the turn carries no cost (never a guessed price)
 *   - null                   → no badge (no cost yet, also no claim of accuracy)
 *
 * Tailwind v4: literal class strings, no design tokens.
 */

interface CostSourceBadgeProps {
  costSource: string | null | undefined;
}

const VARIANTS = {
  native_exact: {
    label: "Reported by Claude Code",
    icon: "✓",
    className: "bg-emerald-500/10 text-emerald-400 border-emerald-500/20",
    title: "Cost reported by Claude Code's native OTEL emitter (Anthropic-authoritative). Updates automatically if Anthropic changes pricing.",
  },
  hook_inferred: {
    label: "Estimated",
    icon: "~",
    className: "bg-amber-500/10 text-amber-400 border-amber-500/20",
    title: "Cost estimated by the toolkit hook from token counts × pricing table. May drift from billing if pricing changes.",
  },
  unpriced: {
    label: "Unpriced model",
    icon: "?",
    className: "bg-zinc-500/10 text-zinc-300 border-zinc-500/30",
    title: "This model has no published rate in Arth's rate card, so these turns carry no cost (never a guessed price). Telemetry is not the cause.",
  },
  expected_but_missing: {
    label: "Native OTEL off",
    icon: "⚠",
    className: "bg-rose-500/10 text-rose-400 border-rose-500/20",
    title: "CLAUDE_CODE_ENABLE_TELEMETRY=1 is not set — native cost data isn't flowing. Run /otel-setup.",
  },
} as const;

export function CostSourceBadge({ costSource }: CostSourceBadgeProps) {
  if (!costSource) return null;

  const variant = VARIANTS[costSource as keyof typeof VARIANTS];
  if (!variant) {
    // Unknown source — render minimally so DB drift doesn't crash the UI
    return (
      <span
        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-[9px] font-medium uppercase tracking-wider border border-zinc-700 text-zinc-500"
        title={`Unknown cost source: ${costSource}`}
      >
        {costSource}
      </span>
    );
  }

  return (
    <span
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-[9px] font-medium uppercase tracking-wider border ${variant.className}`}
      title={variant.title}
      data-cost-source={costSource}
    >
      <span aria-hidden="true">{variant.icon}</span>
      {variant.label}
    </span>
  );
}
