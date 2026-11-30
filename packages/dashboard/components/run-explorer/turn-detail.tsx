"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { RunTimeline, TurnRow } from "@arth/engine";
import { CostValueText } from "./cost-value";
import { CHIP, REASON } from "./reason-meta";

// ─── TurnDetail (Run Explorer F2) ─────────────────────────────────────────────
// Inline panel (no modal). Section order is fixed: WHY, WHAT, HOW MUCH, WHEN,
// then the error. Everything is derived from the TurnRow; missing data renders
// as an explicit "not recorded" / "n/a" state, never as 0.

const NOT_RECORDED = "not recorded";

function fmtInt(v: number): string {
  return v.toLocaleString("en-US");
}

function fmtTok(v: number | null): string {
  return v === null ? NOT_RECORDED : fmtInt(v);
}

function SectionHeading({ id, children }: { id: string; children: string }) {
  return (
    <h3 id={id} className="text-[10px] font-semibold uppercase tracking-widest text-zinc-400">
      {children}
    </h3>
  );
}

// ─── WHY ──────────────────────────────────────────────────────────────────────

function flagLabel(flag: string): string {
  if (flag === "window, no session id") {
    return "window match, no session id (lower confidence)";
  }
  if (flag.startsWith("answered_mismatch:")) {
    return `answered_mismatch: the proxy log says ${flag.slice("answered_mismatch:".length)} answered`;
  }
  return flag;
}

function matchLabel(match: TurnRow["routing"]["match"]): string {
  if (match === "exact") return "matched by request id (exact)";
  if (match === "window") return "matched by time window (less certain than an exact match)";
  return "no proxy log entry matched";
}

const GAP_LABEL: Record<string, string> = {
  router: "Router",
  decisions: "Arth Decisions",
  memory: "Memory",
  nexus: "Nexus",
  phase: "Phase",
  quality: "Quality",
};

const COPY_STATUS_MS = 2000;

export function TraceLine({ line }: { line: string | null }) {
  // Status is tied to the line it was produced for, clears after ~2s, and a repeat
  // copy alternates its text so the live region re-announces.
  const [status, setStatus] = useState<{ line: string; kind: "copied" | "failed"; n: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const labelId = useId();
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  if (line === null) {
    return (
      <p className="text-zinc-400" data-testid="trace-line-missing">
        No routing line was recorded for this turn.
      </p>
    );
  }
  const current = status !== null && status.line === line ? status : null;
  function announce(kind: "copied" | "failed"): void {
    setStatus((prev) => ({ line: line as string, kind, n: prev !== null && prev.line === line ? prev.n + 1 : 1 }));
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus(null), COPY_STATUS_MS);
  }
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(line as string);
      announce("copied");
    } catch {
      announce("failed");
    }
  }
  const text =
    current === null
      ? ""
      : current.kind === "failed"
        ? current.n % 2 === 1
          ? "Copy failed: select the text instead"
          : "Copy failed again: select the text instead"
        : current.n % 2 === 1
          ? "Copied to clipboard"
          : "Copied to clipboard (again)";
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span id={labelId} className="text-zinc-400">
          trace line (as written by the assistant)
        </span>
        <button
          type="button"
          onClick={() => void copy()}
          className={`${CHIP} border-zinc-700 bg-zinc-900 text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400`}
          data-testid="trace-line-copy"
        >
          Copy trace line
        </button>
      </div>
      <pre
        aria-labelledby={labelId}
        className="overflow-x-auto whitespace-pre-wrap break-words rounded border border-zinc-800 bg-zinc-950 p-2 text-[11px] text-zinc-200"
        tabIndex={0}
        data-testid="trace-line"
      >
        {line}
      </pre>
      <span role="status" className="text-[10px] text-zinc-400" data-testid="trace-line-copy-status">
        {text}
      </span>
    </div>
  );
}

function RoutingReasonCard({ turn, gaps }: { turn: TurnRow; gaps: RunTimeline["gaps"] }) {
  const r = turn.routing;
  const meta = REASON[r.reason];
  const gapKeys = Object.keys(gaps).filter((k) => gaps[k as keyof RunTimeline["gaps"]] === "not_yet_linked");
  const proxyLinked = r.match !== null;
  return (
    <div className="space-y-2" data-testid="routing-reason-card">
      <p className="flex flex-wrap items-center gap-2 text-zinc-200">
        <span className={`${CHIP} ${meta.cls}`}>{meta.label}</span>
        <span>{meta.hint}</span>
      </p>
      <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1">
        <dt className="text-zinc-400">Answered by</dt>
        <dd className="text-zinc-200">{r.answered}</dd>
        <dt className="text-zinc-400">Requested</dt>
        <dd className="text-zinc-200">{r.requested ?? NOT_RECORDED}</dd>
        <dt className="text-zinc-400">Flags</dt>
        <dd className="text-zinc-200" data-testid="routing-flags">
          {r.flags.length === 0 ? (
            "none"
          ) : (
            <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
              {r.flags.map((f) => (
                <li key={f} className={`${CHIP} border-zinc-700 bg-zinc-900 text-zinc-200`}>
                  {flagLabel(f)}
                </li>
              ))}
            </ul>
          )}
        </dd>
        <dt className="text-zinc-400">Match</dt>
        <dd className="text-zinc-200" data-testid="routing-match">
          {matchLabel(r.match)}
        </dd>
      </dl>

      {/* Linked sources: full weight. */}
      <ul className="m-0 list-none space-y-0.5 p-0" aria-label="Linked sources" data-testid="routing-linked-sources">
        <li className="text-zinc-200">
          Transcript routing line: {r.traceLine !== null ? "linked" : "no routing line on this turn"}
        </li>
        <li className="text-zinc-200">Proxy log: {proxyLinked ? "linked" : "not linked to this turn"}</li>
      </ul>

      <TraceLine line={r.traceLine} />

      {/* ONE muted card for everything not yet linked. */}
      {gapKeys.length > 0 && (
        <div
          className="rounded border border-zinc-800 bg-zinc-900/40 px-2 py-1.5 text-zinc-400"
          data-testid="routing-gap-card"
        >
          Not yet linked: {gapKeys.map((k) => GAP_LABEL[k] ?? k).join(", ")}. These sources are not connected to turns
          yet, so they cannot explain this routing decision.
        </div>
      )}
    </div>
  );
}

// ─── WHAT ─────────────────────────────────────────────────────────────────────

function WhatSection({ turn }: { turn: TurnRow }) {
  const t = turn.tokens;
  const splitRecorded = t.cacheWrite5m !== null || t.cacheWrite1h !== null;
  return (
    <div className="space-y-2" data-testid="detail-what">
      <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1">
        <dt className="text-zinc-400">Model</dt>
        <dd className="text-zinc-200">
          {turn.model} · {turn.provider}
          {turn.isSidechain ? " · subagent" : ""}
        </dd>
        <dt className="text-zinc-400">Phase</dt>
        <dd className="text-zinc-200">{turn.phase ?? NOT_RECORDED}</dd>
        <dt className="text-zinc-400">Message id</dt>
        <dd className="break-all text-zinc-200">{turn.messageId}</dd>
        <dt className="text-zinc-400">Request id</dt>
        <dd className="break-all text-zinc-200">{turn.requestId ?? NOT_RECORDED}</dd>
      </dl>
      <table className="w-full text-left" data-testid="token-table">
        <caption className="sr-only">Tokens for turn {turn.index}</caption>
        <thead>
          <tr className="text-zinc-400">
            <th scope="col" className="py-0.5 pr-3 font-medium">
              Tokens
            </th>
            <th scope="col" className="py-0.5 text-right font-medium">
              Count
            </th>
          </tr>
        </thead>
        <tbody className="text-zinc-200 tabular-nums">
          <tr>
            <th scope="row" className="py-0.5 pr-3 font-normal text-zinc-300">
              Input (uncached)
            </th>
            <td className="text-right">{fmtInt(t.input)}</td>
          </tr>
          <tr>
            <th scope="row" className="py-0.5 pr-3 font-normal text-zinc-300">
              Cache read
            </th>
            <td className="text-right">{fmtTok(t.cacheRead)}</td>
          </tr>
          <tr>
            <th scope="row" className="py-0.5 pr-3 font-normal text-zinc-300">
              Cache write (total)
            </th>
            <td className="text-right">{fmtTok(t.cacheCreation)}</td>
          </tr>
          <tr>
            <th scope="row" className="py-0.5 pl-3 pr-3 font-normal text-zinc-400">
              5m / 1h split
            </th>
            <td className="text-right" data-testid="cache-split">
              {splitRecorded ? `${fmtTok(t.cacheWrite5m)} / ${fmtTok(t.cacheWrite1h)}` : "split not recorded"}
            </td>
          </tr>
          <tr>
            <th scope="row" className="py-0.5 pr-3 font-normal text-zinc-300">
              Output
            </th>
            <td className="text-right">{fmtInt(t.output)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

// ─── HOW MUCH ─────────────────────────────────────────────────────────────────

export function CacheFormula({ turn }: { turn: TurnRow }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const t = turn.tokens;
  const read = t.cacheRead;
  const creation = t.cacheCreation;
  const notRecorded = read === null || creation === null;
  const denom = read === null || creation === null ? 0 : t.input + read + creation;
  // Visible text uses "/" (a division sign is easily misread as "+" at this size);
  // the spoken version says "divided by".
  const pct = turn.cacheHitPct === null ? null : turn.cacheHitPct.toFixed(1);
  const visibleFormula =
    pct === null
      ? `cache hit = cache read / (input + cache read + cache creation). Undefined for this turn: ${
          notRecorded ? "cache usage was not recorded in the transcript." : "the denominator is 0."
        }`
      : `cache hit = cache read / (input + cache read + cache creation) = ${read === null ? NOT_RECORDED : fmtInt(read)} / ${fmtInt(denom)} = ${pct}%`;
  const spokenFormula =
    pct === null
      ? `Cache hit equals cache read divided by input plus cache read plus cache creation. Undefined for this turn because ${
          notRecorded ? "cache usage was not recorded in the transcript." : "the denominator is 0."
        }`
      : `Cache hit equals cache read divided by input plus cache read plus cache creation, which is ${read === null ? NOT_RECORDED : fmtInt(read)} divided by ${fmtInt(denom)}, equals ${pct} percent.`;
  return (
    <span className="relative inline-block">
      <button
        type="button"
        aria-describedby={id}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setOpen(false);
        }}
        className="rounded-sm border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-zinc-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400"
        data-testid="cache-formula-trigger"
      >
        Cache hit {turn.cacheHitPct === null ? "n/a" : `${turn.cacheHitPct.toFixed(1)}%`}{" "}
        <span aria-hidden="true">ⓘ</span>
      </button>
      <span
        id={id}
        role="tooltip"
        className={
          open
            ? "absolute left-0 top-full z-20 mt-1 w-72 rounded border border-zinc-700 bg-zinc-950 p-2 text-[11px] text-zinc-200 shadow-lg"
            : "sr-only"
        }
        data-testid="cache-formula"
        data-open={open ? "true" : "false"}
      >
        <span aria-hidden="true" data-testid="cache-formula-visible">
          {visibleFormula}
        </span>
        <span className="sr-only" data-testid="cache-formula-spoken">
          {spokenFormula}
        </span>
      </span>
    </span>
  );
}

const SPLIT_ROWS: { key: keyof TurnRow["costSplit"]; label: string }[] = [
  { key: "uncached", label: "Uncached input" },
  { key: "cacheRead", label: "Cache read" },
  { key: "cacheWrite", label: "Cache write" },
  { key: "output", label: "Output" },
];

function HowMuchSection({ turn, rateVersion }: { turn: TurnRow; rateVersion: string }) {
  const t = turn.tokens;
  const tokenFor: Record<keyof TurnRow["costSplit"], number | null> = {
    uncached: t.input,
    cacheRead: t.cacheRead,
    cacheWrite: t.cacheCreation,
    output: t.output,
  };
  const splitRecorded = t.cacheWrite5m !== null || t.cacheWrite1h !== null;
  return (
    <div className="space-y-2" data-testid="detail-how-much">
      <table className="w-full text-left" data-testid="cost-table">
        <caption className="sr-only">Cost for turn {turn.index} at rate table {rateVersion}</caption>
        <thead>
          <tr className="text-zinc-400">
            <th scope="col" className="py-0.5 pr-3 font-medium">
              Component
            </th>
            <th scope="col" className="py-0.5 pr-3 text-right font-medium">
              Tokens
            </th>
            <th scope="col" className="py-0.5 text-right font-medium">
              Cost
            </th>
          </tr>
        </thead>
        <tbody>
          {SPLIT_ROWS.map(({ key, label }) => (
            <tr key={key}>
              <th scope="row" className="py-0.5 pr-3 font-normal text-zinc-300">
                {label}
                {key === "cacheWrite" && (
                  <span className="block text-[10px] text-zinc-400" data-testid="cost-cache-write-split">
                    {splitRecorded
                      ? `5m: ${fmtTok(t.cacheWrite5m)} tok · 1h: ${fmtTok(t.cacheWrite1h)} tok`
                      : "split not recorded"}
                  </span>
                )}
              </th>
              <td className="pr-3 text-right tabular-nums text-zinc-200">{fmtTok(tokenFor[key])}</td>
              <td className="text-right">
                <CostValueText cost={turn.costSplit[key]} testId={`cost-split-${key}`} />
              </td>
            </tr>
          ))}
          <tr className="border-t border-zinc-800">
            <th scope="row" className="py-0.5 pr-3 font-medium text-zinc-200">
              Total
            </th>
            <td />
            <td className="text-right font-medium">
              <CostValueText cost={turn.cost} testId="cost-split-total" />
            </td>
          </tr>
        </tbody>
      </table>
      <p>
        <CacheFormula turn={turn} />
      </p>
    </div>
  );
}

// ─── WHEN ─────────────────────────────────────────────────────────────────────

function fmtLatencyDetail(l: TurnRow["latency"]): string {
  if (l.kind === "na") return l.reason === "logs_exporter_off" ? "n/a: logs exporter off" : "n/a: no match";
  const ttft = l.ttftMs === null ? "time to first token not recorded" : `time to first token ${Math.round(l.ttftMs)}ms`;
  return `${Math.round(l.ms)}ms · ${ttft}`;
}

function WhenSection({ turn }: { turn: TurnRow }) {
  const start = Date.parse(turn.tsFirst);
  const end = Date.parse(turn.tsLast);
  const span = Number.isNaN(start) || Number.isNaN(end) ? null : Math.max(0, end - start);
  return (
    <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1" data-testid="detail-when">
      <dt className="text-zinc-400">First line</dt>
      <dd className="text-zinc-200">{turn.tsFirst}</dd>
      <dt className="text-zinc-400">Last line</dt>
      <dd className="text-zinc-200">
        {turn.tsLast}
        {span !== null ? ` (${span}ms in transcript)` : ""}
      </dd>
      <dt className="text-zinc-400">Latency</dt>
      <dd className="text-zinc-200" data-testid="detail-latency">
        {fmtLatencyDetail(turn.latency)}
      </dd>
    </dl>
  );
}

// ─── Error ────────────────────────────────────────────────────────────────────

function ErrorSection({ turn, errorSourceKnown }: { turn: TurnRow; errorSourceKnown: boolean }) {
  if (turn.error) {
    return (
      <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1" data-testid="detail-error">
        <dt className="text-zinc-400">Type</dt>
        <dd className="text-rose-300">{turn.error.type}</dd>
        <dt className="text-zinc-400">Cause</dt>
        <dd className="text-zinc-200">{turn.error.cause}</dd>
        <dt className="text-zinc-400">Next step</dt>
        <dd className="text-zinc-200">{turn.error.nextStep}</dd>
        <dt className="text-zinc-400">Source</dt>
        <dd className="text-zinc-200">{turn.error.source}</dd>
      </dl>
    );
  }
  return (
    <p className="text-zinc-400" data-testid="detail-error">
      {errorSourceKnown
        ? "No error recorded for this turn."
        : "Error data not collected for this session (no logs exporter data and no proxy log)."}
    </p>
  );
}

// ─── Panel ────────────────────────────────────────────────────────────────────

export function TurnDetail({
  id,
  turn,
  gaps,
  rateVersion,
  errorSourceKnown,
}: {
  id: string;
  turn: TurnRow;
  gaps: RunTimeline["gaps"];
  rateVersion: string;
  errorSourceKnown: boolean;
}) {
  const h = (s: string) => `turn-${turn.index}-${s}`;
  return (
    <div
      id={id}
      role="region"
      aria-label={`Turn ${turn.index} detail`}
      data-testid="turn-detail-mount"
      className="space-y-3 bg-zinc-900/40 px-4 py-3 text-[11px] text-zinc-300"
    >
      <section aria-labelledby={h("why")} className="space-y-1">
        <SectionHeading id={h("why")}>Why this model</SectionHeading>
        <RoutingReasonCard turn={turn} gaps={gaps} />
      </section>
      <section aria-labelledby={h("what")} className="space-y-1">
        <SectionHeading id={h("what")}>What was sent</SectionHeading>
        <WhatSection turn={turn} />
      </section>
      <section aria-labelledby={h("cost")} className="space-y-1">
        <SectionHeading id={h("cost")}>How much</SectionHeading>
        <HowMuchSection turn={turn} rateVersion={rateVersion} />
      </section>
      <section aria-labelledby={h("when")} className="space-y-1">
        <SectionHeading id={h("when")}>When</SectionHeading>
        <WhenSection turn={turn} />
      </section>
      <section aria-labelledby={h("error")} className="space-y-1">
        <SectionHeading id={h("error")}>Error</SectionHeading>
        <ErrorSection turn={turn} errorSourceKnown={errorSourceKnown} />
      </section>
    </div>
  );
}
