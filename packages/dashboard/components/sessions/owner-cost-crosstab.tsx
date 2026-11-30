"use client";

import { useState } from "react";

// ─── OwnerCostCrosstab — Phase 5 (M5 full panel) ─────────────────────────────
// Owner×model cross-tab table — answers both paying questions:
//   (1) "Is the toolkit earning its keep vs stock Claude Code?"
//   (2) "Which model tier is burning my budget?"
//
// Phase 3.5: static read-only table, "Unattributed" row (SC-7).
// Phase 5 additions (tasks 4 + 6):
//   - EC-7 delta badge: amber pill when |fact sum − native total| > ±1%
//     (or when an unpriced model tier is detected — DA#7).
//   - DA#5 mixed-registry inline warning (prominent banner, not just a chip).
//   - EC-8 registry-staleness indicator: "registry vN · synced <ISO timestamp>"
//     in the cross-tab header, sourced from registry_version (DB fact rows)
//     + REGISTRY_SYNCED_AT (static from @arth/shared at sync time).
//
// Patterned on cost-breakdown.tsx (the existing grouped cost matrix).
// Design palette from cost-attribution-provenance-design.html §owner-palette.
// SC-9: color + text + shape redundancy; model is NEVER the color channel.

import type {
  SessionOwnerCostRollup,
  OwnerBucket,
  OwnerTotalRow,
  ReconciliationResult,
} from "@/lib/queries-cost-rollup";
import {
  OWNER_BUCKET_LABEL,
  OWNER_BUCKET_FULL_LABEL,
  OWNER_BUCKET_TOOLTIP,
  OWNER_BUCKET_STYLE,
} from "@/lib/use-owner-filter";
import { formatCost as _formatCost } from "@/lib/format-currency";
import { LegacyCost, legacyText } from "@/components/run-explorer/legacy-cost";

// ─── Formatters ───────────────────────────────────────────────────────────────

function fmtCost(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return _formatCost(v);
}

function fmtTokens(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return "—";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return v.toFixed(0);
}

function fmtCount(v: number): string {
  return v.toFixed(0);
}

/** Title-case a model tier string for display. e.g. "opus" → "Opus" */
function formatModelTier(tier: string | null): string {
  if (!tier) return "Unknown";
  return tier.charAt(0).toUpperCase() + tier.slice(1);
}

// ─── Owner badge ──────────────────────────────────────────────────────────────

function OwnerBadge({ bucket }: { bucket: OwnerBucket }) {
  const style = OWNER_BUCKET_STYLE[bucket];
  // Full label in the cross-tab: "Direct conversation" rather than just "Direct"
  const label = OWNER_BUCKET_FULL_LABEL[bucket];
  const tooltip = OWNER_BUCKET_TOOLTIP[bucket];
  return (
    <span
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm border text-[10px] font-medium ${style.badge}`}
      title={tooltip}
    >
      {/* Shape + icon for a11y redundancy — SC-9: color never sole channel */}
      <span aria-hidden="true" className="text-[9px] leading-none">{style.icon}</span>
      {label}
    </span>
  );
}

// ─── Correlated cost annotation ───────────────────────────────────────────────
// Renders " ($X.XXXX via active skill)" when correlatedCostUsd is non-null and > 0.
// Prevents overstating TK ownership when cost was inferred by timing correlation
// rather than a direct owner tag.

function CorrelatedAnnotation({ correlatedCostUsd }: { correlatedCostUsd: number | null }) {
  if (correlatedCostUsd === null || correlatedCostUsd <= 0) return null;
  return (
    <span
      className="text-[9px] text-zinc-500 tabular-nums font-mono"
      title="Cost from turns that ran while this skill was active (attributed by timing, not a direct owner tag). May overstate true ownership."
      aria-label={`${legacyText(fmtCost(correlatedCostUsd))} attributed via active skill`}
    >
      {" "}(<LegacyCost>{fmtCost(correlatedCostUsd)}</LegacyCost> via active skill)
    </span>
  );
}

// ─── EC-8 Registry-staleness badge ───────────────────────────────────────────
// Shows: "registry vN · synced <timestamp>"
// versions: distinct registry_version values seen in turn_cost_facts for this session
// mixed: DA#5 — COUNT(DISTINCT registry_version) > 1
// syncedAt: REGISTRY_SYNCED_AT from @arth/shared (written at pnpm sync:owner-registry time)

function RegistryStalenessBadge({
  versions,
  mixed,
  syncedAt,
}: {
  versions: number[];
  mixed: boolean;
  syncedAt?: string | null;
}) {
  if (versions.length === 0 && !syncedAt) return null;

  // Use the max version seen in the DB facts (most recent classification)
  const maxVersion =
    versions.length > 0 ? Math.max(...versions) : null;

  // Format the synced_at timestamp for display
  let syncedLabel: string | null = null;
  if (syncedAt) {
    try {
      const d = new Date(syncedAt);
      // "Jun 7, 2026" — compact, unambiguous
      syncedLabel = d.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
    } catch {
      syncedLabel = syncedAt;
    }
  }

  const vLabel = maxVersion !== null ? `registry v${maxVersion}` : "registry";
  const fullLabel = syncedLabel ? `${vLabel} · synced ${syncedLabel}` : vLabel;

  return (
    <span
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm border text-[9px] tabular-nums ${
        mixed
          ? "text-amber-300 bg-amber-500/10 border-amber-500/25"
          : "text-zinc-500 bg-zinc-800/60 border-zinc-700"
      }`}
      title={
        mixed
          ? `Session spanned a registry sync — multiple registry versions detected (${versions.join(", ")}). Cost attribution may be inconsistent across turns.`
          : syncedAt
          ? `Registry synced at ${syncedAt}`
          : fullLabel
      }
      aria-label={fullLabel}
    >
      {mixed && (
        <span aria-hidden="true" className="text-amber-400">⚠</span>
      )}
      <span>{fullLabel}</span>
      {mixed && (
        <span className="text-amber-400/80"> · mixed</span>
      )}
    </span>
  );
}

// ─── EC-7 Delta badge ─────────────────────────────────────────────────────────
// Shows an amber pill when |fact sum − native total| > ±1% or when an unpriced
// model tier is detected (DA#7). Silent (renders null) when within tolerance.
// Also surfaces the "unpriced model" branch (exact id not in RATE_CARD) distinctly.

function DeltaBadge({
  reconciliation,
}: {
  reconciliation: ReconciliationResult | null | undefined;
}) {
  if (!reconciliation) return null;

  const { status, deltaPct, deltaUsd, unpricedModels } = reconciliation;

  if (status === "ok" || status === "no_facts" || status === "no_native") {
    return null;
  }

  if (status === "unpriced") {
    const names = unpricedModels.map((m) => m.model).join(", ");
    return (
      <span
        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm border text-[9px] font-medium text-amber-300 bg-amber-500/10 border-amber-500/25"
        title={`No published rate for model(s): ${names}. These turns carry no cost (never a guessed price); register the exact id in RATE_CARD (packages/shared/src/model-rates.ts) to price them.`}
        role="alert"
        aria-label={`Unpriced model: ${names}`}
      >
        <span aria-hidden="true">⚠</span>
        unpriced model
      </span>
    );
  }

  if (status === "amber") {
    const pctStr =
      deltaPct !== null ? `${(Math.abs(deltaPct) * 100).toFixed(1)}%` : null;
    const absStr =
      deltaUsd !== null ? legacyText(_formatCost(deltaUsd)) : null;
    const detail = [pctStr, absStr].filter(Boolean).join(" / ");
    return (
      <span
        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm border text-[9px] font-medium text-amber-300 bg-amber-500/10 border-amber-500/25"
        title={`Cost reconciliation delta exceeds ±1% tolerance (${detail}). Fact table SUM vs native trace total differ — may indicate re-ingest lag or MODEL_COSTS drift.`}
        role="alert"
        aria-label={`Cost delta ${detail} exceeds tolerance`}
      >
        <span aria-hidden="true">⚠</span>
        delta {pctStr ?? absStr}
      </span>
    );
  }

  return null;
}

// ─── Owner cost narrative sentence ───────────────────────────────────────────
// Plain-language summary of where cost went, sorted descending by cost.
// Leads with the biggest bucket. DC reads as a normal category — NOT an error.
// Only the genuine '?' remainder carries the "unattributed" qualifier.
//
// Example: "$40 direct conversation · $25 toolkit (mostly /onboard) · $8 Claude Code"

/**
 * Builds a plain-language narrative sentence from owner totals.
 * Returns null when there are no attributed rows (empty session).
 */
export function buildOwnerNarrativeSentence(ownerTotals: OwnerTotalRow[]): string | null {
  // Filter to buckets with actual cost > 0, then sort descending by cost
  const attributed = ownerTotals
    .filter((r) => r.costUsd !== null && r.costUsd > 0)
    .sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0));

  if (attributed.length === 0) return null;

  const parts = attributed.map((r) => {
    const cost = fmtCost(r.costUsd);
    const label = OWNER_BUCKET_FULL_LABEL[r.ownerBucket];
    return `${cost} ${label}`;
  });

  return parts.join(" · ");
}

/**
 * Plain-language cost narrative strip for the session summary area.
 * Renders a single sentence listing cost by owner bucket, largest first.
 * DC appears as a normal, expected category — no error styling.
 */
export function OwnerCostNarrative({
  ownerTotals,
  className = "",
}: {
  ownerTotals: OwnerTotalRow[];
  className?: string;
}) {
  const sentence = buildOwnerNarrativeSentence(ownerTotals);
  if (!sentence) return null;

  return (
    <p
      className={`text-[11px] text-zinc-400 leading-relaxed ${className}`}
      data-testid="owner-cost-narrative"
      aria-label="Cost by source bucket"
    >
      <LegacyCost variant="full">{sentence}</LegacyCost>
    </p>
  );
}

// ─── Props ────────────────────────────────────────────────────────────────────

interface OwnerCostCrosstabProps {
  /** Pre-fetched rollup from getSessionOwnerCostRollup() (server component). */
  rollup: SessionOwnerCostRollup;
  /**
   * EC-7: Reconciliation result from computeReconciliation() — drives the delta
   * badge. null/undefined = no reconciliation data (badge hidden).
   */
  reconciliation?: ReconciliationResult | null;
  /**
   * EC-8: ISO timestamp string written by pnpm sync:owner-registry (REGISTRY_SYNCED_AT
   * from @arth/shared/cc-builtins). Displayed as "registry vN · synced <date>".
   * Pass null/undefined to omit the timestamp from the staleness badge.
   */
  registrySyncedAt?: string | null;
  /** Optional className for the outer container. */
  className?: string;
  /** Render expanded on mount (default false = furled). Used by tests/embeds. */
  initialOpen?: boolean;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function OwnerCostCrosstab({
  rollup,
  reconciliation,
  registrySyncedAt,
  className = "",
  initialOpen = false,
}: OwnerCostCrosstabProps) {
  const {
    cells,
    ownerTotals,
    modelTotals,
    grandTotalCostUsd,
    grandTotalFactCount,
    mixedRegistry,
    registryVersions,
    hasUnattributed,
  } = rollup;

  // Furled by default (like Cost-by-skill) so the three cost panels don't overwhelm.
  const [open, setOpen] = useState(initialOpen);

  // Empty state: no classified rows yet
  if (ownerTotals.length === 0) {
    return (
      <div
        className={`bg-zinc-900 border border-zinc-800 rounded-sm p-4 ${className}`}
        data-testid="owner-cost-crosstab-empty"
      >
        <p className="text-[10px] text-zinc-500 uppercase tracking-widest mb-2">
          Cost by source
        </p>
        <div className="flex items-start gap-2 text-xs text-zinc-500">
          <span className="flex-shrink-0 mt-0.5" aria-hidden="true">○</span>
          <span>
            No attributed turns yet.{" "}
            <span
              className="underline decoration-dotted cursor-help"
              title="Owner classification runs after each session segment. New sessions may take a moment to appear."
            >
              Attribution runs post-session.
            </span>
          </span>
        </div>
      </div>
    );
  }

  // Derive the model columns in display order (from modelTotals)
  const modelColumns = modelTotals.map((m) => m.modelTier);

  // Build a lookup: (ownerBucket, modelTier) → costUsd for the cell grid
  const cellMap = new Map<string, { costUsd: number | null; factCount: number }>();
  for (const cell of cells) {
    cellMap.set(`${cell.ownerBucket}::${cell.modelTier ?? ""}`, {
      costUsd: cell.costUsd,
      factCount: cell.factCount,
    });
  }

  function getCell(
    owner: OwnerBucket,
    modelTier: string | null,
  ): { costUsd: number | null; factCount: number } {
    return cellMap.get(`${owner}::${modelTier ?? ""}`) ?? { costUsd: null, factCount: 0 };
  }

  // Grid column template: [owner-label] + [one col per model] + [row total]
  // Each model column is minmax(72px, auto); the total column is fixed.
  const colCount = modelColumns.length + 2; // owner + models + total
  const gridCols = `grid-cols-[minmax(120px,1fr)${modelColumns.map(() => "_minmax(72px,auto)").join("")}_minmax(80px,auto)]`.replace(/_/g, " ");

  return (
    <div
      className={`bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden ${className}`}
      data-testid="owner-cost-crosstab"
      aria-label="Source and model cost attribution"
    >
      {/* Header — click to furl/unfurl (collapsed by default; colorful toggle) */}
      <div
        role="button"
        tabIndex={0}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen((o) => !o); } }}
        aria-expanded={open}
        className={`group px-4 py-3 flex items-center justify-between gap-2 flex-wrap cursor-pointer transition-colors ${open ? "border-b border-zinc-800 bg-emerald-500/10 hover:bg-emerald-500/15" : "hover:bg-emerald-500/5"}`}
      >
        <span className="flex items-center gap-3 min-w-0">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-emerald-400/40 bg-emerald-500/20 text-emerald-200 text-[10px] font-semibold group-hover:bg-emerald-500/30 group-hover:border-emerald-400/60 transition-colors flex-shrink-0">
            <span className={`transition-transform duration-150 ${open ? "rotate-90" : ""}`} aria-hidden="true">▶</span>
            {open ? "Hide" : "Details"}
          </span>
          <span className="text-[10px] text-zinc-400 uppercase tracking-widest">Cost by source</span>
          {grandTotalCostUsd != null && (
            <span className="text-xs text-zinc-100 tabular-nums font-mono font-semibold"><LegacyCost>{fmtCost(grandTotalCostUsd)}</LegacyCost></span>
          )}
        </span>
        <div className="flex items-center gap-2 flex-wrap" onClick={(e) => e.stopPropagation()}>
          {/* EC-7 delta badge — amber when reconciliation delta exceeds ±1% */}
          <DeltaBadge reconciliation={reconciliation} />
          {/* Unattributed note — shown when '?' rows are present */}
          {hasUnattributed && (
            <span
              className="text-[9px] text-zinc-500 tabular-nums"
              title="Some turns could not be attributed to an owner. They appear in the Unattributed row and are included in the session total (SC-7)."
            >
              ○ includes unattributed
            </span>
          )}
          {/* EC-8 registry-staleness indicator + DA#5 mixed-registry warning */}
          <RegistryStalenessBadge
            versions={registryVersions}
            mixed={mixedRegistry}
            syncedAt={registrySyncedAt}
          />
        </div>
      </div>

      {open && (
      <>

      {/* Owner cost narrative — plain-language summary of where cost went.
           DC reads as a normal category; ? is the only "remainder" qualifier. */}
      <OwnerCostNarrative
        ownerTotals={ownerTotals}
        className="px-4 pt-3 pb-0"
      />

      {/* DA#5 mixed-registry inline warning banner */}
      {mixedRegistry && (
        <div
          className="px-4 py-2 border-b border-amber-500/20 bg-amber-500/5 flex items-start gap-2"
          role="alert"
          aria-live="polite"
        >
          <span className="text-amber-400 text-[11px] flex-shrink-0 mt-px" aria-hidden="true">⚠</span>
          <p className="text-[10px] text-amber-400/80 leading-relaxed">
            <span className="font-semibold">Mixed registry versions detected.</span>{" "}
            This session spans a registry sync — turns before the sync use an older
            owner classification. Attribution may be inconsistent across rows.
            Versions seen: v{registryVersions.join(", v")}.
          </p>
        </div>
      )}

      {/* Column headers — hidden on very small screens */}
      <div
        className={`hidden sm:grid ${gridCols} gap-0 px-4 py-2 border-b border-zinc-800/60`}
        aria-hidden="true"
      >
        <span className="text-[9px] text-zinc-600 uppercase tracking-widest">Owner</span>
        {modelColumns.map((tier) => (
          <span
            key={tier ?? "unknown"}
            className="text-right text-[9px] text-zinc-600 uppercase tracking-widest"
          >
            {formatModelTier(tier)}
          </span>
        ))}
        <span className="text-right text-[9px] text-zinc-600 uppercase tracking-widest">Total</span>
      </div>

      {/* Owner rows */}
      {ownerTotals.map((ownerRow) => {
        const isUnattributed = ownerRow.ownerBucket === "?";
        const fullLabel = OWNER_BUCKET_FULL_LABEL[ownerRow.ownerBucket];
        return (
          <div
            key={ownerRow.ownerBucket}
            className={`border-b border-zinc-800/40 last:border-0 ${
              isUnattributed ? "opacity-60 bg-zinc-800/10" : ""
            }`}
            role="row"
            aria-label={`${fullLabel} row`}
          >
            {/* Row content */}
            <div className={`grid ${gridCols} gap-0 px-4 py-2 items-center`}>
              {/* Owner badge + turn count + correlated annotation */}
              <div className="flex items-center gap-2 flex-wrap">
                <OwnerBadge bucket={ownerRow.ownerBucket} />
                <span className="text-[9px] text-zinc-600 tabular-nums">
                  {fmtCount(ownerRow.factCount)} turn{ownerRow.factCount !== 1 ? "s" : ""}
                </span>
              </div>

              {/* Per-model cells */}
              {modelColumns.map((tier) => {
                const cell = getCell(ownerRow.ownerBucket, tier);
                const hasData = cell.costUsd !== null && cell.factCount > 0;
                return (
                  <div
                    key={tier ?? "unknown"}
                    className="text-right"
                    title={
                      hasData
                        ? `${fullLabel} · ${formatModelTier(tier)}: ${cell.factCount} turn${cell.factCount !== 1 ? "s" : ""}`
                        : undefined
                    }
                  >
                    <span
                      className={`text-xs tabular-nums font-mono ${
                        hasData ? "text-zinc-300" : "text-zinc-700"
                      }`}
                    >
                      {hasData ? <LegacyCost>{fmtCost(cell.costUsd)}</LegacyCost> : "—"}
                    </span>
                  </div>
                );
              })}

              {/* Row total + correlated annotation */}
              <div className="text-right">
                <span
                  className={`text-xs tabular-nums font-mono font-medium ${
                    ownerRow.costUsd ? "text-zinc-200" : "text-zinc-600"
                  }`}
                >
                  <LegacyCost>{fmtCost(ownerRow.costUsd)}</LegacyCost>
                </span>
                <CorrelatedAnnotation correlatedCostUsd={ownerRow.correlatedCostUsd} />
              </div>
            </div>
          </div>
        );
      })}

      {/* Column-total row */}
      <div
        className={`grid ${gridCols} gap-0 px-4 py-2 bg-zinc-800/20 border-t border-zinc-800`}
        aria-label="Column totals"
      >
        <span className="text-[9px] text-zinc-500 uppercase tracking-widest self-center">
          Total ({fmtCount(grandTotalFactCount)} turns)
        </span>
        {modelColumns.map((tier) => {
          const modelTotal = modelTotals.find((m) => m.modelTier === tier);
          return (
            <span
              key={tier ?? "unknown"}
              className="text-right text-xs text-zinc-300 tabular-nums font-mono font-medium"
            >
              <LegacyCost>{fmtCost(modelTotal?.costUsd)}</LegacyCost>
            </span>
          );
        })}
        <span className="text-right text-xs text-zinc-100 tabular-nums font-mono font-semibold">
          <LegacyCost>{fmtCost(grandTotalCostUsd)}</LegacyCost>
        </span>
      </div>

      {/* SC-7: Unattributed row explanation — only when '?' appears.
           Note: "Direct conversation" (DC) is a normal, first-class category —
           it is NOT included here. Only genuine ?-classified turns appear below. */}
      {hasUnattributed && (
        <div className="px-4 py-2 border-t border-zinc-800/40 bg-zinc-800/5">
          <p className="text-[9px] text-zinc-600">
            <span
              className={`inline-flex items-center gap-1 ${OWNER_BUCKET_STYLE["?"].badge} rounded-sm border px-1 py-px mr-1 text-[9px]`}
            >
              <span aria-hidden="true">{OWNER_BUCKET_STYLE["?"].icon}</span>
              Unattributed
            </span>
            rows are included in the session total. Owner resolution runs forward-only
            — turns before this classifier deployment cannot be attributed and are
            honestly marked <span className="font-medium text-zinc-500">?</span>.
            Direct conversation (DC) is a separate, expected category and is not counted here.
          </p>
        </div>
      )}

      {/* Phase 3.5: stub note for missing columns (only in dev) */}
      {colCount <= 2 && (
        <div className="px-4 py-2 text-[9px] text-zinc-700">
          No model data — sessions may predate the CAP classifier deployment.
        </div>
      )}
      </>
      )}
    </div>
  );
}
