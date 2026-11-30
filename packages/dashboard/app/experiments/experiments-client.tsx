"use client";

// ─── ExperimentsClient — interactive half of /experiments page ────────────────
// Handles label picker state, date-range, compare fetch, and result rendering.

import { useState, useEffect, useCallback, useRef } from "react";
import { useRouter, useSearchParams, usePathname } from "next/navigation";
import { useAllSessionsStream } from "@/lib/use-session-stream";
import { LabelPicker, type ExperimentLabel } from "@/components/experiments/label-picker";
import { CompareTable, type MetricBlock } from "@/components/experiments/compare-table";
import { WorkflowPanel, type WorkflowBlock } from "@/components/experiments/workflow-panel";
import { LaunchTaggedSessionModal } from "@/components/experiments/launch-tagged-session-modal";
import { AutoTagToggle } from "@/components/experiments/auto-tag-toggle";
import { RetroactiveTagger } from "@/components/experiments/retroactive-tagger";

// ─── Types ────────────────────────────────────────────────────────────────────

interface CompareResult {
  left: MetricBlock;
  right: MetricBlock;
  workflow: WorkflowBlock | null;
  nonOverlapping?: boolean;
}

type FetchState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; data: CompareResult }
  | { status: "error"; message: string };

// ─── Date-range control ───────────────────────────────────────────────────────

const DATE_RANGE_OPTIONS = [
  { label: "Last 7 days",  value: "7d" },
  { label: "Last 30 days", value: "30d" },
  { label: "Last 90 days", value: "90d" },
  { label: "All time",     value: "all" },
] as const;

type DateRangeOption = typeof DATE_RANGE_OPTIONS[number]["value"];

function sinceFromOption(opt: DateRangeOption): string | undefined {
  if (opt === "all") return undefined;
  const days = opt === "7d" ? 7 : opt === "30d" ? 30 : 90;
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function optionFromSince(since: string | null): DateRangeOption {
  if (!since) return "all";
  const ms = Date.now() - new Date(since).getTime();
  const days = ms / (24 * 60 * 60 * 1000);
  if (days <= 8) return "7d";
  if (days <= 31) return "30d";
  if (days <= 91) return "90d";
  return "all";
}

// ─── ExperimentsClient ────────────────────────────────────────────────────────

export interface ExperimentsClientProps {
  initialLabels: ExperimentLabel[];
  initialLeft: string | null;
  initialRight: string | null;
  initialSince: string | null;
}

export function ExperimentsClient({
  initialLabels,
  initialLeft,
  initialRight,
  initialSince,
}: ExperimentsClientProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const [labels, setLabels] = useState<ExperimentLabel[]>(initialLabels);
  const [left, setLeft] = useState<string | null>(initialLeft);
  const [right, setRight] = useState<string | null>(initialRight);
  const [dateRange, setDateRange] = useState<DateRangeOption>(optionFromSince(initialSince));
  const [fetchState, setFetchState] = useState<FetchState>({ status: "idle" });
  const [showLaunchModal, setShowLaunchModal] = useState(false);

  // SSE-driven live refresh (D4) — re-run compare and refresh labels when a
  // session.updated event arrives. Debounced 1s to collapse bursts.
  const sseDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leftRef = useRef(left);
  const rightRef = useRef(right);
  const dateRangeRef = useRef(dateRange);
  leftRef.current = left;
  rightRef.current = right;
  dateRangeRef.current = dateRange;

  useAllSessionsStream({
    enabled: true,
    onEvent: useCallback(() => {
      if (sseDebounceRef.current) clearTimeout(sseDebounceRef.current);
      sseDebounceRef.current = setTimeout(() => {
        // Re-run compare only if both labels are selected.
        if (leftRef.current && rightRef.current) {
          void (async () => {
            const since = sinceFromOption(dateRangeRef.current);
            let url = `/api/experiments/compare?left=${encodeURIComponent(leftRef.current!)}&right=${encodeURIComponent(rightRef.current!)}`;
            if (since) url += `&since=${encodeURIComponent(since)}`;
            try {
              const res = await fetch(url);
              if (res.ok) {
                const data = await res.json();
                setFetchState({ status: "ready", data });
              }
            } catch {
              // keep existing result on network error
            }
          })();
        }
        // Always refresh the label list so new sessions appear.
        void (async () => {
          const since = sinceFromOption(dateRangeRef.current);
          const url = since
            ? `/api/experiments?since=${encodeURIComponent(since)}`
            : `/api/experiments`;
          try {
            const res = await fetch(url);
            if (res.ok) setLabels(await res.json());
          } catch {
            // keep existing labels
          }
        })();
      }, 1000);
    }, []),
  });

  // Sync URL params on picker/range change
  function updateUrl(l: string | null, r: string | null, range: DateRangeOption) {
    const params = new URLSearchParams(searchParams.toString());
    if (l) params.set("left", l); else params.delete("left");
    if (r) params.set("right", r); else params.delete("right");
    const since = sinceFromOption(range);
    if (since) params.set("since", since); else params.delete("since");
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  }

  function handleLeftChange(label: string | null) {
    setLeft(label);
    setFetchState({ status: "idle" });
    updateUrl(label, right, dateRange);
  }

  function handleRightChange(label: string | null) {
    setRight(label);
    setFetchState({ status: "idle" });
    updateUrl(left, label, dateRange);
  }

  function handleRangeChange(range: DateRangeOption) {
    setDateRange(range);
    setFetchState({ status: "idle" });
    updateUrl(left, right, range);
    // Re-fetch labels for the new range
    fetchLabels(range);
  }

  const fetchLabels = useCallback(async (range: DateRangeOption) => {
    try {
      const since = sinceFromOption(range);
      const url = since
        ? `/api/experiments?since=${encodeURIComponent(since)}`
        : `/api/experiments`;
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        setLabels(data);
      }
    } catch {
      // silently ignore — keep existing labels
    }
  }, []);

  const runCompare = useCallback(async () => {
    if (!left || !right) return;
    setFetchState({ status: "loading" });
    try {
      const since = sinceFromOption(dateRange);
      let url = `/api/experiments/compare?left=${encodeURIComponent(left)}&right=${encodeURIComponent(right)}`;
      if (since) url += `&since=${encodeURIComponent(since)}`;
      const res = await fetch(url);
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        setFetchState({ status: "error", message: body.error ?? `HTTP ${res.status}` });
        return;
      }
      const data = await res.json();
      setFetchState({ status: "ready", data });
    } catch (err) {
      setFetchState({
        status: "error",
        message: err instanceof Error ? err.message : "Network error",
      });
    }
  }, [left, right, dateRange]);

  // Auto-compare when both labels are selected
  useEffect(() => {
    if (left && right) {
      runCompare();
    } else {
      setFetchState({ status: "idle" });
    }
  }, [left, right, dateRange, runCompare]);

  return (
    <div className="space-y-6">
      {/* Tagging toolbar — always visible so the page is never a dead end,
          even with zero labels (you can tag a past session or enable auto-tag
          right here, no terminal required). */}
      <div className="flex items-start gap-3 flex-wrap">
        <AutoTagToggle />
        <div className="flex-1 min-w-[260px]">
          <RetroactiveTagger onTagged={() => fetchLabels(dateRange)} />
        </div>
      </div>

      {labels.length === 0 && (
        <div className="text-xs text-zinc-500 bg-zinc-900/50 border border-zinc-800 rounded-sm px-3 py-2">
          No experiment labels yet. Tag a past session above, enable auto-tagging,
          or use <span className="text-zinc-400">+ Tag new session</span> to label a
          run before launching it — then pick two labels to compare.
        </div>
      )}

      {/* Controls row */}
      <div className="flex items-start gap-4 flex-wrap">
        {/* Left label picker */}
        <div className="flex-1 min-w-[200px] space-y-1">
          <label
            htmlFor="picker-left"
            className="block text-[9px] text-zinc-600 uppercase tracking-widest"
          >
            Baseline (left)
          </label>
          <LabelPicker
            id="picker-left"
            labels={labels}
            value={left}
            onChange={handleLeftChange}
            placeholder="Select baseline…"
            disabledLabel={right}
          />
        </div>

        {/* vs separator */}
        <div className="flex items-end pb-2">
          <span className="text-xs text-zinc-600 px-1">vs</span>
        </div>

        {/* Right label picker */}
        <div className="flex-1 min-w-[200px] space-y-1">
          <label
            htmlFor="picker-right"
            className="block text-[9px] text-zinc-600 uppercase tracking-widest"
          >
            Experiment (right)
          </label>
          <LabelPicker
            id="picker-right"
            labels={labels}
            value={right}
            onChange={handleRightChange}
            placeholder="Select experiment…"
            disabledLabel={left}
          />
        </div>

        {/* Date-range picker */}
        <div className="space-y-1">
          <label
            htmlFor="date-range"
            className="block text-[9px] text-zinc-600 uppercase tracking-widest"
          >
            Date range
          </label>
          <select
            id="date-range"
            value={dateRange}
            onChange={(e) => handleRangeChange(e.target.value as DateRangeOption)}
            className="bg-zinc-900 border border-zinc-800 hover:border-zinc-700 rounded-sm px-3 py-2 text-xs text-zinc-300 focus:outline-none focus:ring-1 focus:ring-indigo-500/40 transition-colors"
            data-testid="date-range-select"
          >
            {DATE_RANGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </div>

        {/* Launch modal button */}
        <div className="flex items-end pb-0.5">
          <button
            type="button"
            onClick={() => setShowLaunchModal(true)}
            className="flex items-center gap-1.5 px-3 py-2 text-xs rounded-sm border bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:border-zinc-700 hover:bg-zinc-800 transition-colors"
            data-testid="launch-modal-trigger"
          >
            <span aria-hidden="true">+</span>
            Tag new session
          </button>
        </div>
      </div>

      {/* Results area */}
      {!left || !right ? (
        <div className="flex items-center justify-center py-16 bg-zinc-900/50 border border-zinc-800 rounded-sm">
          <p className="text-xs text-zinc-600">Select two experiment labels to compare.</p>
        </div>
      ) : fetchState.status === "loading" ? (
        <div className="flex items-center gap-2 py-16 justify-center bg-zinc-900/50 border border-zinc-800 rounded-sm">
          <span className="inline-block h-2 w-2 rounded-full bg-indigo-500/50 animate-pulse" />
          <span className="inline-block h-2 w-2 rounded-full bg-indigo-500/30 animate-pulse [animation-delay:200ms]" />
          <span className="inline-block h-2 w-2 rounded-full bg-indigo-500/10 animate-pulse [animation-delay:400ms]" />
        </div>
      ) : fetchState.status === "error" ? (
        <div
          role="alert"
          className="flex items-start gap-2 px-4 py-3 bg-red-500/5 border border-red-500/20 rounded-sm text-xs text-red-400"
        >
          <span className="flex-shrink-0 mt-0.5" aria-hidden="true">✕</span>
          <span>{fetchState.message}</span>
        </div>
      ) : fetchState.status === "ready" ? (
        <div className="space-y-4">
          {/* Compare table — SC-5: 6 metrics, no NaN/undefined */}
          <CompareTable
            leftLabel={left}
            rightLabel={right}
            left={fetchState.data.left}
            right={fetchState.data.right}
            nonOverlapping={fetchState.data.nonOverlapping}
          />

          {/* Workflow attribution panel — US-5 / EC-8 */}
          {fetchState.data.workflow && (
            <WorkflowPanel
              leftLabel={left}
              rightLabel={right}
              workflow={fetchState.data.workflow}
            />
          )}
        </div>
      ) : null}

      {/* Launch modal */}
      {showLaunchModal && (
        <LaunchTaggedSessionModal
          defaultLabel={left ?? right ?? ""}
          onClose={() => setShowLaunchModal(false)}
        />
      )}
    </div>
  );
}
