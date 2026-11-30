import type { CostValue } from "@arth/engine";
import { formatCost } from "@/lib/format-currency";

// CostValue renderer (SC-21). Missing data is NEVER rendered as $0:
//   usd     -> list-price figure with a label glyph (estimate, not billed)
//   local0  -> "$0.00 (local)" (a registered local model: a real, labelled zero)
//   unknown -> "price unknown"
//   na      -> "n/a: <reason>"
// Deliberately no nullish-to-zero coalescing and no MODEL_COSTS in this file.

const MIN_DISPLAY_USD = 0.0001;

/** A registered local model, or an aggregate made only of them: a genuine $0. */
export const LOCAL_ZERO = "$0.00 (local)";

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd)) return "n/a: invalid value";
  if (usd === 0) return "$0.00";
  if (usd < MIN_DISPLAY_USD) return "<$0.0001";
  if (usd >= 0.01) return formatCost(usd);
  return `$${usd.toFixed(4)}`;
}

function humanizeReason(reason: string): string {
  return reason.replace(/_/g, " ");
}

export interface CostText {
  text: string;
  glyph: string | null;
  title: string;
}

export function describeCost(cost: CostValue): CostText {
  switch (cost.kind) {
    case "usd":
      return cost.label === "list_price_estimate_not_billed"
        ? {
            text: formatUsd(cost.usd),
            glyph: "≈",
            title: "List-price estimate, not billed",
          }
        : { text: formatUsd(cost.usd), glyph: "~", title: "Estimate" };
    case "local0":
      return { text: LOCAL_ZERO, glyph: null, title: "Registered local model: no per-token cost" };
    case "unknown":
      return {
        text: "price unknown",
        glyph: null,
        title: `Model not in the rate table (${humanizeReason(cost.reason)})`,
      };
    case "na":
      return { text: `n/a: ${humanizeReason(cost.reason)}`, glyph: null, title: "Not available" };
  }
}

export function CostValueText({
  cost,
  className = "",
  testId,
}: {
  cost: CostValue;
  className?: string;
  testId?: string;
}) {
  const { text, glyph, title } = describeCost(cost);
  const muted = cost.kind === "unknown" || cost.kind === "na";
  return (
    <span
      className={`tabular-nums ${muted ? "text-zinc-400" : "text-zinc-200"} ${className}`}
      title={title}
      data-testid={testId}
      data-cost-kind={cost.kind}
    >
      {glyph && <span aria-hidden="true">{glyph}</span>}
      {text}
      {glyph && <span className="sr-only">, {title.toLowerCase()}</span>}
    </span>
  );
}
