/**
 * redteam-gate.tsx — Red-team verdict gate for /implement's internal red-team cycles.
 *
 * Aggregates findings: severity counts (CRITICAL/HIGH/MEDIUM/LOW), expandable
 * finding stack with FIXED/DEFENDED/ACKNOWLEDGED action chips per item.
 * Top-level action bar: [Fix all] / [Override accepted risks] / [Abort run]
 * matching the skill BLOCK protocol.
 *
 * Renders when:
 * - onElicitation callback emits the verdict prompt (via useRunStream), OR
 * - aggregated redteam.finding events arrive in the narration stream.
 *
 * Inline (NOT a modal — no role=dialog).
 */

"use client";

import { useRef, useEffect, useState } from "react";

// ─── Types ────────────────────────────────────────────────────────────────────

export type FindingSeverity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
export type FindingDisposition = "FIXED" | "DEFENDED" | "ACKNOWLEDGED" | "OPEN";

export interface RedTeamFinding {
  id: string;
  title: string;
  description: string;
  severity: FindingSeverity;
  disposition: FindingDisposition;
  file?: string | null;
  line?: number | null;
}

export interface RedTeamGateProps {
  runId: string;
  phaseId: string;
  findings: RedTeamFinding[];
  /** Narrator one-sentence summary above the gate */
  narratorSummary?: string | null;
  /** Whether the gate has been resolved */
  resolved?: boolean;
  resolvedAction?: "fix_all" | "override" | "abort";
  /** Override URLs for tests */
  actionUrl?: (runId: string, action: string) => string;
}

// ─── Severity color map ───────────────────────────────────────────────────────

const SEVERITY_COLOR: Record<FindingSeverity, { badge: string; count: string }> = {
  CRITICAL: {
    badge: "bg-red-900/50 text-red-300 border-red-700",
    count: "text-red-400 font-bold",
  },
  HIGH: {
    badge: "bg-orange-900/50 text-orange-300 border-orange-700",
    count: "text-orange-400 font-bold",
  },
  MEDIUM: {
    badge: "bg-amber-900/50 text-amber-300 border-amber-700",
    count: "text-amber-400 font-medium",
  },
  LOW: {
    badge: "bg-zinc-800 text-zinc-400 border-zinc-700",
    count: "text-zinc-500",
  },
};

// ─── Finding row ──────────────────────────────────────────────────────────────

function FindingRow({
  finding,
  onDispositionChange,
}: {
  finding: RedTeamFinding;
  onDispositionChange: (id: string, disposition: FindingDisposition) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const severityColors = SEVERITY_COLOR[finding.severity];

  return (
    <div
      className="border border-zinc-800 rounded-sm overflow-hidden"
      data-testid={`finding-${finding.id}`}
    >
      <button
        type="button"
        className="w-full flex items-center gap-2 px-3 py-2 text-left focus-visible:outline focus-visible:outline-indigo-500 bg-zinc-900 hover:bg-zinc-850"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
      >
        <span
          className={`text-xs px-1.5 py-0.5 rounded-sm border font-mono uppercase flex-shrink-0 ${severityColors.badge}`}
        >
          {finding.severity}
        </span>
        <span className="text-sm text-zinc-300 flex-1">{finding.title}</span>
        {finding.disposition !== "OPEN" && (
          <span className="text-xs text-zinc-500">{finding.disposition}</span>
        )}
        <span className="text-xs text-zinc-600 ml-1" aria-hidden="true">
          {expanded ? "▲" : "▼"}
        </span>
      </button>

      {expanded && (
        <div className="px-3 pb-3 pt-2 border-t border-zinc-800 space-y-2">
          <p className="text-xs text-zinc-400 leading-relaxed">{finding.description}</p>
          {finding.file && (
            <p className="text-xs font-mono text-zinc-500">
              {finding.file}{finding.line !== null && finding.line !== undefined ? `:${finding.line}` : ""}
            </p>
          )}

          {/* Disposition chips */}
          <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label={`Disposition for: ${finding.title}`}>
            {(["FIXED", "DEFENDED", "ACKNOWLEDGED"] as FindingDisposition[]).map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => onDispositionChange(finding.id, d)}
                className={`text-xs px-2 py-1 rounded-sm border transition-colors focus-visible:outline focus-visible:outline-indigo-500 ${
                  finding.disposition === d
                    ? "bg-indigo-800 border-indigo-600 text-indigo-200"
                    : "bg-zinc-900 border-zinc-700 text-zinc-400 hover:border-zinc-600 hover:text-zinc-300"
                }`}
                aria-pressed={finding.disposition === d}
              >
                {d}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Severity counts ──────────────────────────────────────────────────────────

function SeverityCounts({ findings }: { findings: RedTeamFinding[] }) {
  const counts: Record<FindingSeverity, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
  for (const f of findings) counts[f.severity]++;

  return (
    <div className="flex items-center gap-3 flex-wrap">
      {(["CRITICAL", "HIGH", "MEDIUM", "LOW"] as FindingSeverity[]).map((sev) => {
        if (counts[sev] === 0) return null;
        return (
          <span key={sev} className={SEVERITY_COLOR[sev].count} aria-label={`${counts[sev]} ${sev} findings`}>
            {counts[sev]} {sev}
          </span>
        );
      })}
    </div>
  );
}

// ─── Main export ──────────────────────────────────────────────────────────────

export function RedTeamGate({
  runId,
  phaseId,
  findings,
  narratorSummary,
  resolved: initialResolved = false,
  resolvedAction,
  actionUrl,
}: RedTeamGateProps) {
  const cardRef = useRef<HTMLDivElement>(null);

  // DS-3: auto-scroll when a redteam_verdict blocking event fires
  useEffect(() => {
    function handleBlocking(e: Event) {
      const ce = e as CustomEvent<{ type?: string; gateType?: string }>;
      if (ce.detail?.type !== "redteam_verdict" && ce.detail?.gateType !== "redteam_verdict") return;
      cardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      // A11y: move focus to first interactive element in the card when it opens
      const first = cardRef.current?.querySelector<HTMLElement>("button, input, textarea, [tabindex]");
      first?.focus();
    }
    window.addEventListener("arth:run:blocking-event", handleBlocking);
    return () => window.removeEventListener("arth:run:blocking-event", handleBlocking);
  }, []);

  const [localFindings, setLocalFindings] = useState<RedTeamFinding[]>(findings);
  const [resolved, setResolved] = useState(initialResolved);
  const [resolvedWith, setResolvedWith] = useState(resolvedAction);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // HIGH #5: two-step confirmation for destructive actions (abort/override)
  const [confirmingAction, setConfirmingAction] = useState<"abort" | "override" | null>(null);

  function handleDispositionChange(id: string, disposition: FindingDisposition) {
    setLocalFindings((prev) =>
      prev.map((f) => (f.id === id ? { ...f, disposition } : f))
    );
  }

  async function handleAction(action: "fix_all" | "override" | "abort") {
    setIsSubmitting(true);
    setError(null);
    try {
      const urlFn = actionUrl ?? ((rid: string, act: string) =>
        `/api/runs/${encodeURIComponent(rid)}/phases/${encodeURIComponent(phaseId)}/redteam-action?action=${encodeURIComponent(act)}`
      );
      const res = await fetch(urlFn(runId, action), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          dispositions: localFindings.map((f) => ({ id: f.id, disposition: f.disposition })),
        }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        setError(data.message ?? `Error ${res.status}`);
        return;
      }
      setResolved(true);
      setResolvedWith(action);
    } catch {
      setError("Network error.");
    } finally {
      setIsSubmitting(false);
    }
  }

  const openCount = localFindings.filter((f) => f.disposition === "OPEN").length;
  const criticalOpen = localFindings.filter((f) => f.severity === "CRITICAL" && f.disposition === "OPEN").length;

  if (resolved) {
    const labels: Record<string, string> = {
      fix_all: "Fixing all findings…",
      override: "Accepted risks — continuing.",
      abort: "Run aborted.",
    };
    return (
      <div
        ref={cardRef}
        className="border border-zinc-700 bg-zinc-900 rounded-sm px-3 py-2 flex items-center gap-2"
        data-testid="redteam-gate-resolved"
      >
        <span className="text-sm text-zinc-400">{labels[resolvedWith ?? "override"] ?? "Resolved."}</span>
      </div>
    );
  }

  return (
    <div
      ref={cardRef}
      className="border border-red-800 bg-red-950/20 rounded-sm overflow-hidden"
      data-testid="redteam-gate"
      // NO role=dialog
    >
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-red-800">
        <span className="h-2 w-2 rounded-full bg-red-400 animate-pulse" aria-hidden="true" />
        <span className="text-xs font-medium text-red-300 uppercase tracking-wide">Red-team verdict</span>
      </div>

      {/* Narrator summary */}
      {narratorSummary && (
        <div className="px-3 py-2 border-b border-red-900/50">
          <p className="text-xs text-zinc-400 italic">{narratorSummary}</p>
        </div>
      )}

      {/* Severity counts */}
      <div className="px-3 py-2 border-b border-zinc-800">
        <SeverityCounts findings={localFindings} />
      </div>

      {/* Finding stack */}
      <div className="px-3 py-3 space-y-1.5 max-h-96 overflow-y-auto" aria-label="Security findings">
        {localFindings.length === 0 && (
          <p className="text-xs text-zinc-600">No findings — all clear.</p>
        )}
        {localFindings.map((f) => (
          <FindingRow
            key={f.id}
            finding={f}
            onDispositionChange={handleDispositionChange}
          />
        ))}
      </div>

      {error && (
        <div className="px-3 pb-2">
          <p className="text-xs text-red-400" role="alert">{error}</p>
        </div>
      )}

      {/* Action bar — HIGH #5: abort/override require two-step confirmation; fix_all is safe (no confirm needed) */}
      <div className="px-3 pb-3 pt-2 border-t border-zinc-800 flex items-center gap-2 flex-wrap">
        {/* Fix all — single click (safe: spawns more work, no data loss) */}
        <button
          type="button"
          onClick={() => { setConfirmingAction(null); void handleAction("fix_all"); }}
          disabled={isSubmitting}
          className="px-3 py-1.5 text-xs font-medium rounded-sm bg-red-800 hover:bg-red-700 text-red-100 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
          aria-label="Fix all findings"
          data-testid="btn-fix-all"
        >
          Fix all
        </button>

        {/* Override — two-step: first click → confirmation prompt; second click → fire */}
        {confirmingAction === "override" ? (
          <span className="flex items-center gap-1.5">
            <span className="text-xs text-amber-300">Accept risks and continue?</span>
            <button
              type="button"
              onClick={() => { setConfirmingAction(null); void handleAction("override"); }}
              disabled={isSubmitting}
              className="px-2 py-1 text-xs font-medium rounded-sm bg-amber-700 hover:bg-amber-600 text-amber-100 disabled:opacity-40 focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
              aria-label="Confirm override accepted risks"
              data-testid="btn-override-confirm"
            >
              Yes, override
            </button>
            <button
              type="button"
              onClick={() => setConfirmingAction(null)}
              className="px-2 py-1 text-xs rounded-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-300 focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
              aria-label="Cancel override"
              data-testid="btn-override-cancel"
            >
              Cancel
            </button>
          </span>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmingAction("override")}
            disabled={isSubmitting || criticalOpen > 0}
            title={criticalOpen > 0 ? "Cannot override with open CRITICAL findings" : undefined}
            className="px-3 py-1.5 text-xs font-medium rounded-sm bg-amber-800 hover:bg-amber-700 text-amber-100 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
            aria-label={`Override accepted risks (${openCount} open)`}
            data-testid="btn-override-risks"
          >
            Override accepted risks
          </button>
        )}

        {/* Abort — two-step: first click → confirmation prompt; second click → fire */}
        {confirmingAction === "abort" ? (
          <span className="flex items-center gap-1.5">
            <span className="text-xs text-red-300">Abort run?</span>
            <button
              type="button"
              onClick={() => { setConfirmingAction(null); void handleAction("abort"); }}
              disabled={isSubmitting}
              className="px-2 py-1 text-xs font-medium rounded-sm bg-red-700 hover:bg-red-600 text-red-100 disabled:opacity-40 focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
              aria-label="Confirm abort run"
              data-testid="btn-abort-confirm"
            >
              Yes, abort
            </button>
            <button
              type="button"
              onClick={() => setConfirmingAction(null)}
              className="px-2 py-1 text-xs rounded-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-300 focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
              aria-label="Cancel abort"
              data-testid="btn-abort-cancel"
            >
              Cancel
            </button>
          </span>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmingAction("abort")}
            disabled={isSubmitting}
            className="px-3 py-1.5 text-xs font-medium rounded-sm bg-zinc-800 hover:bg-zinc-700 text-zinc-300 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
            aria-label="Abort run"
            data-testid="btn-abort-run"
          >
            Abort run
          </button>
        )}
      </div>
    </div>
  );
}
