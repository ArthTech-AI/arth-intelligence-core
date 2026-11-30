"use client";

import { useState } from "react";
import type { SpanRow } from "@/lib/traces-schema";

// ─── Types ────────────────────────────────────────────────────────────────────

interface SpanDetailProps {
  span: SpanRow;
  /** Called when user clicks a parent span ID to scroll to it */
  onScrollToParent?: (spanId: string) => void;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatNs(ns: bigint | null): string {
  if (ns == null) return "—";
  const ms = Number(ns) / 1_000_000;
  return new Date(ms).toISOString();
}

function formatDurMs(ms: number | null, startNs: bigint | null, endNs: bigint | null): string {
  if (ms != null) return `${ms}ms`;
  if (startNs != null && endNs != null) {
    const diff = Number(endNs - startNs) / 1_000_000;
    return `${diff.toFixed(1)}ms`;
  }
  return "—";
}

// ─── Component ────────────────────────────────────────────────────────────────

export function SpanDetail({ span, onScrollToParent }: SpanDetailProps) {
  const [attrsExpanded, setAttrsExpanded] = useState(true);

  const attrs = span.attributes as Record<string, unknown> | null;
  const attrsJson = attrs ? JSON.stringify(attrs, null, 2) : null;
  const attrLineCount = attrsJson ? attrsJson.split("\n").length : 0;
  const attrsLong = attrLineCount > 20;

  const durStr = formatDurMs(span.durationMs, span.startNs, span.endNs);
  const startIso = formatNs(span.startNs);
  const endIso = formatNs(span.endNs);

  return (
    <div
      className="bg-zinc-950 border-t border-zinc-800 px-4 py-3 space-y-3"
      role="region"
      aria-label={`Details for span ${span.spanId}`}
    >
      {/* Identity */}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
        <dt className="text-zinc-500">Span ID</dt>
        <dd className="font-mono text-zinc-300 truncate">{span.spanId}</dd>

        {span.parentSpanId && (
          <>
            <dt className="text-zinc-500">Parent</dt>
            <dd>
              <button
                className="font-mono text-indigo-400 hover:text-indigo-300 underline underline-offset-2 text-xs focus:outline-none focus:ring-1 focus:ring-indigo-500/40 rounded-sm"
                onClick={() => onScrollToParent?.(span.parentSpanId!)}
                aria-label={`Scroll to parent span ${span.parentSpanId}`}
              >
                {span.parentSpanId}
              </button>
            </dd>
          </>
        )}

        <dt className="text-zinc-500">Name</dt>
        <dd className="text-zinc-300">{span.name}</dd>

        <dt className="text-zinc-500">Duration</dt>
        <dd className="num text-zinc-300">{durStr}</dd>

        <dt className="text-zinc-500">Start</dt>
        <dd className="num text-zinc-400 text-[11px]">{startIso}</dd>

        <dt className="text-zinc-500">End</dt>
        <dd className="num text-zinc-400 text-[11px]">{endIso}</dd>

        {(() => {
          const attrs = (span.attributes ?? {}) as Record<string, unknown>;
          const statusCode = (attrs["status.code"] ?? attrs["status_code"]) as
            | number
            | string
            | undefined;
          if (statusCode === undefined || statusCode === null) return null;
          const isError =
            statusCode === 2 ||
            statusCode === "2" ||
            String(statusCode).toUpperCase() === "ERROR";
          const label = isError ? "ERROR" : "OK";
          return (
            <>
              <dt className="text-zinc-500">Status</dt>
              <dd>
                <span
                  className={`inline-block px-1.5 py-0.5 rounded-sm text-[10px] font-medium uppercase tracking-wider ${
                    isError
                      ? "bg-rose-500/15 text-rose-400 border border-rose-500/20"
                      : "bg-emerald-500/15 text-emerald-400 border border-emerald-500/20"
                  }`}
                  role="status"
                >
                  {label}
                </span>
              </dd>
            </>
          );
        })()}
      </dl>

      {/* Attributes */}
      {attrsJson && (
        <div>
          <div className="flex items-center justify-between mb-1">
            <span className="text-[10px] text-zinc-600 uppercase tracking-wider">
              Attributes
            </span>
            {attrsLong && (
              <button
                className="text-[10px] text-zinc-500 hover:text-zinc-300 transition-colors focus:outline-none"
                onClick={() => setAttrsExpanded((v) => !v)}
                aria-expanded={attrsExpanded}
                aria-label="Toggle attributes"
              >
                {attrsExpanded ? "collapse" : "expand"}
              </button>
            )}
          </div>
          <div className={`overflow-hidden transition-[max-height] duration-[180ms] ease-out ${attrsExpanded ? "max-h-[600px]" : "max-h-24"}`}>
            <pre className="text-[11px] font-mono text-zinc-400 whitespace-pre-wrap overflow-x-auto bg-zinc-900 rounded-sm px-3 py-2 border border-zinc-800 leading-relaxed">
              {attrsJson}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
