"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { RoutingReason, RunTimeline, TurnRow } from "@arth/engine";
import { CostValueText } from "./cost-value";
import { StateNotice } from "./state-notice";
import { CHIP, REASON } from "./reason-meta";
import { auditFlags, hasErrorSource, plural } from "./timeline-helpers";
import { TurnDetail } from "./turn-detail";
import { QualityStrip, TimelineNotices } from "./quality-strip";
import { CostSplitChart } from "./cost-split-chart";

// ─── TurnTimeline (Run Explorer, Phase 5 / F1) ────────────────────────────────
// Disclosure list of API turns: native <button aria-expanded> rows (not
// role=grid), virtualized with measureElement (same pattern as span-waterfall).
// Filters / sort / expansion live in local state AND are mirrored to the URL via
// history.replaceState (no server round trip per click; the server component
// only re-runs on the live router.refresh()). Because state is local and rows
// are keyed by turn index, a live refresh that appends turns keeps expansion,
// filters and focus intact. New turns are held behind an "N new turns" pill.

// ─── Formatting ───────────────────────────────────────────────────────────────

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toISOString().slice(11, 19);
}

function fmtLatency(l: TurnRow["latency"]): string {
  if (l.kind === "na") return l.reason === "logs_exporter_off" ? "n/a: logs exporter off" : "n/a: no match";
  return l.ms >= 1000 ? `${(l.ms / 1000).toFixed(1)}s` : `${Math.round(l.ms)}ms`;
}

const MODE_LABEL: Record<RunTimeline["mode"], string> = {
  plain: "plain Claude",
  proxy_subagents: "proxy (subagents)",
  proxy_whole_session: "proxy (whole session)",
  proxy_lane_unknown: "proxy (lane unknown)",
  direct: "direct",
  eval_arm: "eval arm",
  unknown: "mode unknown",
};

const ROW_ESTIMATE = 44;
const VIEWPORT_MAX_HEIGHT = 640;

// ─── URL-backed view state ────────────────────────────────────────────────────

type SortKey = "turn" | "latency";

interface ViewState {
  model: string;
  errors: boolean;
  reason: RoutingReason | "";
  sort: SortKey;
  open: number[];
}

const REASONS: RoutingReason[] = ["repoint", "fallback", "proxy_plain", "no_proxy_log", "unattributed"];

function parseView(sp: URLSearchParams): ViewState {
  const reason = sp.get("reason");
  const open = (sp.get("open") ?? "")
    .split(",")
    .filter((s) => /^\d{1,9}$/.test(s))
    .map((s) => Number.parseInt(s, 10));
  return {
    model: sp.get("model") ?? "",
    errors: sp.get("errors") === "1",
    reason: REASONS.includes(reason as RoutingReason) ? (reason as RoutingReason) : "",
    sort: sp.get("sort") === "latency" ? "latency" : "turn",
    open,
  };
}

function writeUrl(v: ViewState): void {
  if (typeof window === "undefined") return;
  const sp = new URLSearchParams(window.location.search);
  const set = (k: string, val: string | null) => (val ? sp.set(k, val) : sp.delete(k));
  set("model", v.model || null);
  set("errors", v.errors ? "1" : null);
  set("reason", v.reason || null);
  set("sort", v.sort === "latency" ? "latency" : null);
  set("open", v.open.length ? v.open.join(",") : null);
  const qs = sp.toString();
  window.history.replaceState(null, "", `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`);
}

// ─── Header ───────────────────────────────────────────────────────────────────

function TotalSentence({ total }: { total: RunTimeline["total"] }) {
  const strong = "font-semibold";
  switch (total.kind) {
    case "usd":
      return total.label === "list_price_estimate_not_billed" ? (
        <>
          <CostValueText cost={total} className={strong} testId="run-explorer-total" /> list-price estimate, not
          billed
        </>
      ) : (
        <>
          <CostValueText cost={total} className={strong} testId="run-explorer-total" /> estimate (mixed/partial
          pricing)
        </>
      );
    case "local0":
      return (
        <span className={`tabular-nums text-zinc-200 ${strong}`} data-testid="run-explorer-total" data-cost-kind="local0">
          $0.00 · local models, no API cost
        </span>
      );
    case "unknown":
      return (
        <span className={`text-zinc-300 ${strong}`} data-testid="run-explorer-total" data-cost-kind="unknown">
          price unknown (unregistered model)
        </span>
      );
    case "na":
      return (
        <span className={`text-zinc-300 ${strong}`} data-testid="run-explorer-total" data-cost-kind="na">
          n/a: {total.reason.replace(/_/g, " ")}
        </span>
      );
  }
}

function TimelineHeader({ timeline, pending }: { timeline: RunTimeline; pending: number }) {
  const { totalPartial, attribution: a, evalArm } = timeline;
  return (
    <header className="space-y-1" data-testid="run-explorer-header">
      <p className="text-sm text-zinc-200" data-testid="run-explorer-summary">
        <TotalSentence total={timeline.total} />
        {totalPartial && <span className="text-amber-300"> · partial: some turns unpriced</span>}
        {pending > 0 && (
          <span className="text-zinc-400" data-testid="run-explorer-pending-note">
            {" "}
            (includes {pending} new {pending === 1 ? "turn" : "turns"} not shown)
          </span>
        )}{" "}
        · {timeline.models.length} {timeline.models.length === 1 ? "model" : "models"} · {MODE_LABEL[timeline.mode]}
        {timeline.live && (
          <>
            {" "}
            ·{" "}
            <span className={`${CHIP} text-emerald-400 bg-emerald-500/10 border-emerald-500/20`}>
              <span aria-hidden="true" className="mr-1 inline-block h-1.5 w-1.5 rounded-full bg-emerald-500" />
              Live
            </span>
          </>
        )}
      </p>
      {evalArm && (
        <p className="text-[11px] text-zinc-300" data-testid="run-explorer-eval-arm">
          Eval arm <span className="font-medium">{evalArm.tag}</span> · <code>{evalArm.armSpec}</code>
          {evalArm.mainLoopOnClaude && (
            <span
              className={`${CHIP} ml-2 text-amber-300 bg-amber-500/10 border-amber-500/30`}
              role="status"
              data-testid="eval-arm-mislabel-warning"
            >
              <span aria-hidden="true" className="mr-1">
                ⚠
              </span>
              main loop ran on Claude — arm label {evalArm.armSpec} is not what answered
            </span>
          )}
        </p>
      )}
      <p className="text-[11px] text-zinc-400" data-testid="run-explorer-attribution">
        Attribution: {a.matchedExact} exact · {a.matchedWindow} window · {a.unattributed} unattributed
        {a.noProxyLog > 0 ? ` · ${a.noProxyLog} no proxy log` : ""}
        {a.notes.length > 0 ? ` · ${a.notes.join(" · ")}` : ""} · Rates {timeline.rateVersion} (
        {timeline.rateDate})
      </p>
    </header>
  );
}

function FailedRequests({ errors }: { errors: RunTimeline["unmatchedErrors"] }) {
  if (errors.length === 0) return null;
  return (
    <section
      aria-labelledby="failed-requests-heading"
      className="rounded-md border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-[11px]"
      data-testid="failed-requests"
    >
      <h3 id="failed-requests-heading" className="text-[10px] font-semibold uppercase tracking-widest text-rose-200">
        Failed requests (no turn): {errors.length}
      </h3>
      <p className="mt-0.5 text-zinc-400">
        These requests failed before any assistant message, so no turn exists for them.
      </p>
      <ul className="m-0 mt-1 max-h-48 list-none space-y-1.5 overflow-y-auto p-0">
        {errors.map((e, i) => (
          <li key={`${e.ts}-${e.requestId ?? i}`} className="text-zinc-300" data-testid="failed-request">
            <span className="text-rose-300">
              <span aria-hidden="true">✕ </span>
              {e.type}
              {e.statusCode !== null ? ` (HTTP ${e.statusCode})` : ""}
            </span>
            <span className="text-zinc-400">
              {" "}
              · {e.ts}
              {e.model ? ` · ${e.model}` : ""}
              {e.attempts !== null ? ` · ${plural(e.attempts, "attempt")}` : ""}
            </span>
            <br />
            <span className="text-zinc-200">Cause: {e.cause}</span>
            <br />
            <span className="text-zinc-200">Next step: {e.nextStep}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function DegradedNotices({ timeline }: { timeline: RunTimeline }) {
  return (
    <div className="space-y-2" data-testid="run-explorer-notices">
      {timeline.logsExporter === "off" && (
        <StateNotice tone="warn" title="Latency unavailable" testId="notice-logs-exporter-off">
          The OTEL logs exporter is off, so per-turn latency shows as n/a.
        </StateNotice>
      )}
      {timeline.unregisteredModels.length > 0 && (
        <StateNotice tone="warn" title="Price unknown for unregistered models" testId="notice-unregistered">
          {timeline.unregisteredModels.join(", ")} {timeline.unregisteredModels.length === 1 ? "has" : "have"} no
          rate entry; those turns are excluded from the total.
        </StateNotice>
      )}
      {auditFlags(timeline).length > 0 && (
        <StateNotice tone="warn" title="Transcript data is incomplete" testId="notice-audit">
          {auditFlags(timeline).join(" · ")}
        </StateNotice>
      )}
    </div>
  );
}

// ─── Row ──────────────────────────────────────────────────────────────────────

function TurnRowItem({
  turn,
  expanded,
  onToggle,
  timeline,
  errorSourceKnown,
}: {
  turn: TurnRow;
  expanded: boolean;
  onToggle: () => void;
  timeline: RunTimeline;
  errorSourceKnown: boolean;
}) {
  const reason = REASON[turn.routing.reason];
  const panelId = `turn-panel-${turn.index}`;
  return (
    <div className="border-b border-zinc-800/60">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        onClick={onToggle}
        data-testid={`turn-row-${turn.index}`}
        className="grid w-full grid-cols-[3.5rem_4.5rem_minmax(8rem,1.5fr)_auto_7rem_3.5rem_9rem_6rem] items-center gap-3 px-3 py-2 text-left text-[11px] text-zinc-400 hover:bg-zinc-900/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400"
      >
        <span className="tabular-nums text-zinc-300">
          <span className="sr-only">Turn </span>#{turn.index}
        </span>
        <span className="tabular-nums text-zinc-400">{fmtTime(turn.tsFirst)}</span>
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-zinc-200" title={turn.model}>
            {turn.model}
          </span>
          {turn.isSidechain && (
            <span className={`${CHIP} text-sky-300 bg-sky-500/10 border-sky-500/20`}>subagent</span>
          )}
        </span>
        <span
          className={`${CHIP} ${reason.cls}`}
          title={reason.hint}
          data-testid={`turn-reason-${turn.index}`}
        >
          <span className="sr-only">. Routing: </span>
          {reason.label}
        </span>
        <span className="text-right">
          <span className="sr-only">. Cost: </span>
          <CostValueText cost={turn.cost} testId={`turn-cost-${turn.index}`} />
        </span>
        <span className="text-right tabular-nums text-zinc-400">
          <span className="sr-only">. Cache hit: </span>
          {turn.cacheHitPct === null ? "—" : `${turn.cacheHitPct.toFixed(0)}%`}
        </span>
        <span className="text-right tabular-nums text-zinc-400">
          <span className="sr-only">. Latency: </span>
          {fmtLatency(turn.latency)}
        </span>
        <span className={turn.error ? "text-rose-300" : "text-zinc-400"} data-testid={`turn-status-${turn.index}`}>
          <span className="sr-only">. Status: </span>
          {turn.error ? (
            <>
              <span aria-hidden="true">✕ </span>
              {turn.error.type}
            </>
          ) : (
            "—"
          )}
        </span>
      </button>
      {expanded && (
        <TurnDetail
          id={panelId}
          turn={turn}
          gaps={timeline.gaps}
          rateVersion={timeline.rateVersion}
          errorSourceKnown={errorSourceKnown}
        />
      )}
    </div>
  );
}

// ─── Main ─────────────────────────────────────────────────────────────────────

export function TurnTimeline({ timeline }: { timeline: RunTimeline }) {
  const searchParams = useSearchParams();
  const [view, setView] = useState<ViewState>(() => parseView(new URLSearchParams(searchParams?.toString() ?? "")));
  const [revealed, setRevealed] = useState<number>(timeline.turns.length);
  const scrollRef = useRef<HTMLDivElement>(null);

  const update = useCallback((patch: Partial<ViewState>) => {
    setView((prev) => {
      const next = { ...prev, ...patch };
      writeUrl(next);
      return next;
    });
  }, []);

  const toggleOpen = useCallback(
    (index: number) => {
      setView((prev) => {
        const open = prev.open.includes(index) ? prev.open.filter((i) => i !== index) : [...prev.open, index];
        const next = { ...prev, open };
        writeUrl(next);
        return next;
      });
    },
    [],
  );

  // Nothing was held back before the first turn existed: a first-run session
  // that gains turns via live refresh must show them, not park them behind the pill.
  if (revealed === 0 && timeline.turns.length > 0) setRevealed(timeline.turns.length);

  // Turns beyond `revealed` are held back behind the pill so a live append never
  // shifts what the user is reading. A shrinking list (rare) clamps.
  const shown = revealed === 0 ? timeline.turns.length : Math.min(revealed, timeline.turns.length);
  const pending = timeline.turns.length - shown;
  const base = useMemo(() => timeline.turns.slice(0, shown), [timeline.turns, shown]);

  const rows = useMemo(() => {
    let r = base;
    if (view.model) r = r.filter((t) => t.model === view.model);
    if (view.errors) r = r.filter((t) => t.error !== null);
    if (view.reason) r = r.filter((t) => t.routing.reason === view.reason);
    if (view.sort === "latency") {
      // Latency-less turns (n/a) sink to the bottom; they are never treated as 0ms.
      r = [...r].sort((a, b) => {
        const la = a.latency.kind === "ms" ? a.latency.ms : null;
        const lb = b.latency.kind === "ms" ? b.latency.ms : null;
        if (la === null && lb === null) return a.index - b.index;
        if (la === null) return 1;
        if (lb === null) return -1;
        return lb - la;
      });
    }
    return r;
  }, [base, view.model, view.errors, view.reason, view.sort]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_ESTIMATE,
    getItemKey: (i) => rows[i]?.index ?? i,
    overscan: 10,
  });

  const unmatched = timeline.unmatchedErrors;
  const errorCount = base.filter((t) => t.error !== null).length + unmatched.length;
  const repointCount = base.filter((t) => t.routing.reason === "repoint").length;
  const fallbackCount = base.filter((t) => t.routing.reason === "fallback").length;
  const errorSourceKnown = hasErrorSource(timeline);
  const filtered = view.model !== "" || view.errors || view.reason !== "";

  if (timeline.firstRun) {
    return (
      <section aria-label="Run explorer" className="space-y-3" data-testid="run-explorer">
        <TimelineHeader timeline={timeline} pending={0} />
        <StateNotice title="No turns recorded for this session yet" testId="run-explorer-first-run">
          Run a Claude Code session, then ingest it with <code className="text-zinc-300">arth record all</code>.
          Turns appear here once the transcript has been read.
        </StateNotice>
        <TimelineNotices notices={timeline.notices} />
        <FailedRequests errors={timeline.unmatchedErrors} />
        <DegradedNotices timeline={timeline} />
      </section>
    );
  }

  const chipBtn = (pressed: boolean) =>
    `${CHIP} cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400 ${
      pressed ? "bg-indigo-500/20 border-indigo-400/50 text-indigo-200" : "bg-zinc-900 border-zinc-700 text-zinc-300"
    }`;
  const selectCls =
    "rounded-sm border border-zinc-700 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400";

  return (
    <section aria-label="Run explorer" className="space-y-3" data-testid="run-explorer">
      <TimelineHeader timeline={timeline} pending={pending} />
      <QualityStrip timeline={timeline} />
      <DegradedNotices timeline={timeline} />
      <CostSplitChart turns={rows} allTurns={base} />

      {/* Anomaly chips + filters. Each chip is a one-action filter. */}
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Turn filters">
        {repointCount > 0 && (
          <button
            type="button"
            aria-pressed={view.reason === "repoint"}
            className={chipBtn(view.reason === "repoint")}
            onClick={() => update({ reason: view.reason === "repoint" ? "" : "repoint" })}
            data-testid="chip-repoint"
          >
            {repointCount} re-pointed
          </button>
        )}
        {fallbackCount > 0 && (
          <button
            type="button"
            aria-pressed={view.reason === "fallback"}
            className={chipBtn(view.reason === "fallback")}
            onClick={() => update({ reason: view.reason === "fallback" ? "" : "fallback" })}
            data-testid="chip-fallback"
          >
            {fallbackCount} fallback
          </button>
        )}
        {errorSourceKnown ? (
          <button
            type="button"
            aria-pressed={view.errors}
            className={chipBtn(view.errors)}
            onClick={() => update({ errors: !view.errors })}
            data-testid="chip-errors"
          >
            {errorCount} {errorCount === 1 ? "error" : "errors"}
          </button>
        ) : (
          <span className={`${CHIP} border-zinc-700 bg-zinc-900 text-zinc-300`} data-testid="chip-errors-unchecked">
            errors: not checked
            {timeline.quality.audit.apiErrorLines > 0 &&
              ` (${plural(timeline.quality.audit.apiErrorLines, "API error line")} in transcript)`}
          </span>
        )}

        <label className="flex items-center gap-1 text-[11px] text-zinc-400">
          Model
          <select
            className={selectCls}
            value={view.model}
            onChange={(e) => update({ model: e.target.value })}
            data-testid="filter-model"
          >
            <option value="">All</option>
            {view.model !== "" && !timeline.models.some((m) => m.model === view.model) && (
              <option value={view.model}>{view.model} (not in this run)</option>
            )}
            {timeline.models.map((m) => (
              <option key={m.model} value={m.model}>
                {m.model}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1 text-[11px] text-zinc-400">
          Routing
          <select
            className={selectCls}
            value={view.reason}
            onChange={(e) => update({ reason: e.target.value as RoutingReason | "" })}
            data-testid="filter-reason"
          >
            <option value="">All</option>
            {REASONS.map((r) => (
              <option key={r} value={r}>
                {REASON[r].label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1 text-[11px] text-zinc-400">
          Sort
          <select
            className={selectCls}
            value={view.sort}
            onChange={(e) => update({ sort: e.target.value as SortKey })}
            data-testid="sort-select"
          >
            <option value="turn">Turn order</option>
            <option value="latency">Latency (slowest first)</option>
          </select>
        </label>
        {filtered && (
          <button
            type="button"
            className="text-[11px] text-zinc-400 underline hover:text-zinc-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400"
            onClick={() => update({ model: "", errors: false, reason: "" })}
          >
            Clear filters
          </button>
        )}
        <span className="ml-auto text-[11px] text-zinc-400" aria-live="polite" data-testid="turn-count">
          {rows.length} of {base.length} turns
        </span>
      </div>

      {view.model === "" && view.reason === "" && <FailedRequests errors={unmatched} />}

      {filtered && (
        <ul className="flex flex-wrap items-center gap-2 m-0 list-none p-0" aria-label="Active filters" data-testid="active-filters">
          {view.model !== "" && (
            <li>
              <button
                type="button"
                className={`${CHIP} border-indigo-400/50 bg-indigo-500/20 text-indigo-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400`}
                onClick={() => update({ model: "" })}
                aria-label={`Clear model filter ${view.model}`}
                data-testid="active-filter-model"
              >
                model: {view.model}
                {base.some((t) => t.model === view.model) ? "" : " (0 matches)"} <span aria-hidden="true">✕</span>
              </button>
            </li>
          )}
          {view.reason !== "" && (
            <li>
              <button
                type="button"
                className={`${CHIP} border-indigo-400/50 bg-indigo-500/20 text-indigo-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400`}
                onClick={() => update({ reason: "" })}
                aria-label={`Clear routing filter ${REASON[view.reason].label}`}
                data-testid="active-filter-reason"
              >
                routing: {REASON[view.reason].label} <span aria-hidden="true">✕</span>
              </button>
            </li>
          )}
          {view.errors && (
            <li>
              <button
                type="button"
                className={`${CHIP} border-indigo-400/50 bg-indigo-500/20 text-indigo-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400`}
                onClick={() => update({ errors: false })}
                aria-label="Clear errors filter"
                data-testid="active-filter-errors"
              >
                errors only <span aria-hidden="true">✕</span>
              </button>
            </li>
          )}
        </ul>
      )}

      {pending > 0 && (
        <div className="flex justify-center">
          <button
            type="button"
            className={`${CHIP} border-indigo-400/40 bg-indigo-500/15 text-indigo-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400`}
            onClick={() => {
              setRevealed(timeline.turns.length);
              // User-initiated: land focus on the list so it is not lost when the pill unmounts.
              scrollRef.current?.focus();
            }}
            data-testid="new-turns-pill"
          >
            {pending} new {pending === 1 ? "turn" : "turns"}
          </button>
        </div>
      )}

      {rows.length === 0 ? (
        <StateNotice title="No turns match these filters" testId="run-explorer-no-match">
          Clear a filter to see all {base.length} turns.
        </StateNotice>
      ) : (
        <div>
          <div
            aria-hidden="true"
            className="grid grid-cols-[3.5rem_4.5rem_minmax(8rem,1.5fr)_auto_7rem_3.5rem_9rem_6rem] gap-3 rounded-t-md border border-b-0 border-zinc-800 bg-zinc-900 px-3 py-1.5 text-[10px] uppercase tracking-wider text-zinc-400"
          >
            <span>Turn</span>
            <span>Time</span>
            <span>Model</span>
            <span>Routing</span>
            <span className="text-right">Cost</span>
            <span className="text-right">Cache</span>
            <span className="text-right">Latency</span>
            <span>Status</span>
          </div>
        <div
          ref={scrollRef}
          role="region"
          aria-label="Turns"
          tabIndex={0}
          className="overflow-y-auto rounded-b-md border border-zinc-800 bg-zinc-950/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400"
          style={{ maxHeight: VIEWPORT_MAX_HEIGHT }}
          data-testid="turn-timeline-viewport"
        >
          <ul style={{ height: virtualizer.getTotalSize(), position: "relative" }} className="m-0 list-none p-0">
            {virtualizer.getVirtualItems().map((item) => {
              const turn = rows[item.index];
              if (!turn) return null;
              return (
                <li
                  key={item.key}
                  ref={virtualizer.measureElement}
                  data-index={item.index}
                  data-testid="turn-row"
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${item.start}px)`,
                  }}
                >
                  <TurnRowItem
                    turn={turn}
                    expanded={view.open.includes(turn.index)}
                    onToggle={() => toggleOpen(turn.index)}
                    timeline={timeline}
                    errorSourceKnown={errorSourceKnown}
                  />
                </li>
              );
            })}
          </ul>
        </div>
        </div>
      )}
    </section>
  );
}
