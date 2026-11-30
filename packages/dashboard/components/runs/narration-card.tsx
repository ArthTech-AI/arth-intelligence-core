/**
 * narration-card.tsx — Discriminated render for each NarrationKind.
 *
 * DS-9:  resync_marker is NOT a card — it is rendered as an auto-dismissing
 *        "Reconnected" banner in narration-stream.tsx. This component never
 *        receives that kind.
 * DS-10: Phase-transition system events rendered as a horizontal-rule separator.
 * DS-11: Density tiers applied from run-tokens.ts.
 *        log  → px-2 py-1, mono text-xs, no border
 *        card → px-3 py-2, border-l-2 colored, sans text-sm
 *        inject_ack specifically has NO border (log-density per DS-11 spec).
 */

"use client";

import { NARRATION_DENSITY, NARRATION_ACCENT, type NarrationKind } from "./run-tokens";

// ─── Payload shapes (discriminated) ──────────────────────────────────────────

interface ModeLinePayload {
  text: string;
  phase?: string;
}

interface LadderPayload {
  text: string;
  level?: number;
}

interface EscalationPayload {
  message: string;
  from?: string;
  to?: string;
}

interface NarratorPayload {
  text: string;
  phase?: string;
}

interface SystemPayload {
  text: string;
  /** DS-4: phase transition format "phase:{prev} completed → phase:{next} starting" */
  isPhaseTransition?: boolean;
  prevPhase?: string;
  nextPhase?: string;
}

interface ErrorPayload {
  message: string;
  code?: string;
  phase?: string;
}

interface InjectAckPayload {
  // Engine publishes payload.message; legacy callers may use payload.instruction.
  message?: string;
  instruction?: string;
  queueDepth?: number;
}

interface AuxiliaryPayload {
  text: string;
  kind: string;
  severity?: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO";
  phase?: string;
}

// ─── Props ────────────────────────────────────────────────────────────────────

export interface NarrationCardProps {
  kind: NarrationKind;
  payload: Record<string, unknown>;
  seq: number;
  createdAt: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  } catch {
    return "";
  }
}

function TimeStamp({ at }: { at: string }) {
  const t = formatTime(at);
  if (!t) return null;
  return <span className="text-zinc-600 font-mono text-xs ml-2 flex-shrink-0">{t}</span>;
}

// ─── Severity badge ───────────────────────────────────────────────────────────

function SeverityBadge({ severity }: { severity: string }) {
  const colorMap: Record<string, string> = {
    CRITICAL: "bg-red-900/50 text-red-300 border-red-700",
    HIGH: "bg-orange-900/50 text-orange-300 border-orange-700",
    MEDIUM: "bg-amber-900/50 text-amber-300 border-amber-700",
    LOW: "bg-zinc-800 text-zinc-400 border-zinc-700",
    INFO: "bg-zinc-900 text-zinc-500 border-zinc-700",
  };
  const cls = colorMap[severity] ?? colorMap["INFO"]!;
  return (
    <span className={`inline-flex items-center px-1.5 py-0.5 rounded-sm text-xs border font-mono uppercase ${cls}`}>
      {severity}
    </span>
  );
}

// ─── Variant renderers ────────────────────────────────────────────────────────

function ModeLineCard({ payload, at }: { payload: ModeLinePayload; at: string }) {
  return (
    <div className="flex items-center gap-1 px-2 py-1">
      <span className="font-mono text-xs text-zinc-500">&gt;</span>
      <span className="font-mono text-xs text-zinc-400 flex-1">{payload.text}</span>
      <TimeStamp at={at} />
    </div>
  );
}

function LadderCard({ payload, at }: { payload: LadderPayload; at: string }) {
  const indent = payload.level ? payload.level * 12 : 0;
  return (
    <div
      className="flex items-start gap-2 px-3 py-2 border-l-2 border-indigo-400 bg-indigo-950/10"
      style={{ paddingLeft: `${12 + indent}px` }}
    >
      <span className="font-mono text-xs text-indigo-400 flex-shrink-0 mt-0.5">╰</span>
      <span className="text-sm text-zinc-300 flex-1">{payload.text}</span>
      <TimeStamp at={at} />
    </div>
  );
}

function EscalationCard({ payload, at }: { payload: EscalationPayload; at: string }) {
  return (
    <div className="px-3 py-2 border-l-2 border-amber-400 bg-amber-950/10">
      <div className="flex items-center justify-between mb-1">
        <span className="text-xs text-amber-400 font-medium uppercase tracking-wide">Escalation</span>
        <TimeStamp at={at} />
      </div>
      {payload.from && payload.to && (
        <p className="text-xs text-zinc-500 mb-1">
          {payload.from} &rarr; {payload.to}
        </p>
      )}
      <p className="text-sm text-zinc-300">{payload.message}</p>
    </div>
  );
}

function NarratorCard({ payload, at }: { payload: NarratorPayload; at: string }) {
  // DS-2: narrator is log-density in the feed (historical). Live strip is the primary narrator surface.
  return (
    <div className="flex items-center gap-2 px-2 py-1">
      <span className="text-xs text-zinc-600 font-mono flex-shrink-0">&#8999;</span>
      <span className="text-xs text-zinc-400 italic flex-1">{payload.text}</span>
      {payload.phase && <span className="text-xs text-zinc-600">{payload.phase}</span>}
      <TimeStamp at={at} />
    </div>
  );
}

function SystemCard({ payload, at }: { payload: SystemPayload; at: string }) {
  // DS-4: phase transition events rendered as horizontal-rule separator
  if (payload.isPhaseTransition && (payload.prevPhase || payload.nextPhase)) {
    return (
      <div className="flex items-center gap-3 px-2 py-2" aria-label={`Phase transition: ${payload.text}`}>
        <div className="h-px flex-1 bg-zinc-800" />
        <span className="text-xs text-zinc-500 font-mono px-2">{payload.text}</span>
        <div className="h-px flex-1 bg-zinc-800" />
        <TimeStamp at={at} />
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2 px-2 py-1">
      <span className="font-mono text-xs text-zinc-600 flex-shrink-0">&#9679;</span>
      <span className="font-mono text-xs text-zinc-500 flex-1">{payload.text}</span>
      <TimeStamp at={at} />
    </div>
  );
}

function ErrorCard({ payload, at }: { payload: ErrorPayload; at: string }) {
  return (
    <div className="px-3 py-2 border-l-2 border-red-400 bg-red-950/10">
      <div className="flex items-center justify-between mb-1">
        <span className="text-xs text-red-400 font-medium uppercase tracking-wide">
          Error{payload.code ? ` (${payload.code})` : ""}
        </span>
        <TimeStamp at={at} />
      </div>
      <p className="text-sm text-zinc-300">{payload.message}</p>
    </div>
  );
}

function InjectAckCard({ payload, at }: { payload: InjectAckPayload; at: string }) {
  // DS-11: inject_ack is log-density — NO border.
  return (
    <div className="flex items-center gap-2 px-2 py-1">
      <span className="font-mono text-xs text-zinc-500 flex-shrink-0">&#8627;</span>
      <span className="font-mono text-xs text-zinc-400 flex-1 truncate">
        Injected: {payload.message ?? payload.instruction}
      </span>
      {payload.queueDepth !== undefined && (
        <span className="text-xs text-zinc-600">queue:{payload.queueDepth}</span>
      )}
      <TimeStamp at={at} />
    </div>
  );
}

function AuxiliaryCard({ payload, at }: { payload: AuxiliaryPayload; at: string }) {
  return (
    <div className="px-3 py-2 border-l-2 border-purple-400 bg-purple-950/10">
      <div className="flex items-center justify-between mb-1">
        <div className="flex items-center gap-2">
          <span className="text-xs text-purple-400 font-medium uppercase tracking-wide">
            {payload.kind}
          </span>
          {payload.severity && <SeverityBadge severity={payload.severity} />}
        </div>
        <TimeStamp at={at} />
      </div>
      <p className="text-sm text-zinc-300">{payload.text}</p>
    </div>
  );
}

// ─── Main export ──────────────────────────────────────────────────────────────

export function NarrationCard({ kind, payload, createdAt }: NarrationCardProps) {
  const density = NARRATION_DENSITY[kind];
  const accent = NARRATION_ACCENT[kind];

  // Outer wrapper: log vs card density — accent border applied by each variant for card-density kinds.
  // For log-density we suppress the border entirely (including inject_ack per DS-11).
  const wrapperCls =
    density === "card"
      ? `rounded-sm overflow-hidden ${accent ? "" : "border border-zinc-800"}`
      : "";

  return (
    <div className={wrapperCls} data-testid={`narration-card-${kind}`} data-seq={String(payload["seq"] ?? "")}>
      {kind === "mode_line" && (
        <ModeLineCard payload={payload as unknown as ModeLinePayload} at={createdAt} />
      )}
      {kind === "ladder" && (
        <LadderCard payload={payload as unknown as LadderPayload} at={createdAt} />
      )}
      {kind === "escalation" && (
        <EscalationCard payload={payload as unknown as EscalationPayload} at={createdAt} />
      )}
      {kind === "narrator" && (
        <NarratorCard payload={payload as unknown as NarratorPayload} at={createdAt} />
      )}
      {kind === "system" && (
        <SystemCard payload={payload as unknown as SystemPayload} at={createdAt} />
      )}
      {kind === "error" && (
        <ErrorCard payload={payload as unknown as ErrorPayload} at={createdAt} />
      )}
      {kind === "inject_ack" && (
        <InjectAckCard payload={payload as unknown as InjectAckPayload} at={createdAt} />
      )}
      {kind === "auxiliary" && (
        <AuxiliaryCard payload={payload as unknown as AuxiliaryPayload} at={createdAt} />
      )}
    </div>
  );
}
