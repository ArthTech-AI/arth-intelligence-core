"use client";

// ─── LaunchTaggedSessionModal — T17 ──────────────────────────────────────────
// SC-3: Clipboard-only modal for launching a tagged Claude Code session.
// NO terminal-spawn. NO open/spawn to terminal apps. Pure clipboard.
// Also contains the Settings cog "Download diagnostic bundle" button.

import { useState, useEffect, useRef } from "react";

interface LaunchTaggedSessionModalProps {
  /** Pre-populated label (e.g., from experiment picker) */
  defaultLabel?: string;
  onClose: () => void;
}

function buildExportCommand(
  label: string,
  task: string,
  observerOnly: boolean,
): string[] {
  const lines: string[] = [];
  let attrs = `arth.experiment=${label}`;
  if (task.trim()) attrs += `,arth.task=${task.trim()}`;
  lines.push(`export OTEL_RESOURCE_ATTRIBUTES=${attrs}`);
  if (observerOnly) lines.push(`export OTEL_OBSERVE_ONLY=true`);
  return lines;
}

export function LaunchTaggedSessionModal({
  defaultLabel = "",
  onClose,
}: LaunchTaggedSessionModalProps) {
  const [label, setLabel] = useState(defaultLabel);
  const [task, setTask] = useState("");
  const [observerOnly, setObserverOnly] = useState(false);
  const [copied, setCopied] = useState(false);
  const labelInputRef = useRef<HTMLInputElement>(null);

  // Sanitize label on blur: spaces→dashes, strip non-alnum/dash/underscore
  function sanitizeLabel(raw: string): string {
    return raw.replace(/\s+/g, "-").replace(/[^a-zA-Z0-9_-]/g, "");
  }

  function handleLabelBlur() {
    const sanitized = sanitizeLabel(label);
    if (sanitized !== label) setLabel(sanitized);
  }

  const exportLines = buildExportCommand(
    sanitizeLabel(label) || "<label>",
    task,
    observerOnly,
  );
  const commandText = exportLines.join("\n");

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(commandText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard unavailable — show fallback select
    }
  }

  // Focus label input on open
  useEffect(() => {
    labelInputRef.current?.focus();
  }, []);

  // Close on Escape
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const labelSanitized = sanitizeLabel(label);
  const labelChanged = label !== labelSanitized && label !== "" && labelSanitized !== "";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Launch tagged Claude Code session"
      data-testid="launch-modal"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="w-full max-w-lg bg-zinc-950 border border-zinc-800 rounded-sm shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-800">
          <h2 className="text-sm font-semibold text-zinc-100">Launch Tagged CC Session</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-zinc-500 hover:text-zinc-300 text-xs transition-colors"
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {/* Body */}
        <div className="px-5 py-4 space-y-4">
          {/* Label input */}
          <div>
            <label
              htmlFor="launch-modal-label"
              className="block text-[10px] text-zinc-500 uppercase tracking-widest mb-1.5"
            >
              Experiment label <span className="text-red-500">*</span>
            </label>
            <input
              ref={labelInputRef}
              id="launch-modal-label"
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              onBlur={handleLabelBlur}
              placeholder="e.g. toolkit-v2"
              className="w-full bg-zinc-900 border border-zinc-800 rounded-sm px-3 py-2 text-xs text-zinc-100 font-mono placeholder-zinc-600 focus:outline-none focus:ring-1 focus:ring-indigo-500/40 focus:border-indigo-500/40 transition-colors"
              data-testid="launch-modal-label-input"
            />
            {labelChanged && (
              <p className="mt-1 text-[10px] text-amber-400">
                Label will be sanitized to:{" "}
                <span className="font-mono">{labelSanitized}</span>
              </p>
            )}
          </div>

          {/* Task input (optional) */}
          <div>
            <label
              htmlFor="launch-modal-task"
              className="block text-[10px] text-zinc-500 uppercase tracking-widest mb-1.5"
            >
              Task tag{" "}
              <span className="text-zinc-700 normal-case">(optional — appended as arth.task=…)</span>
            </label>
            <input
              id="launch-modal-task"
              type="text"
              value={task}
              onChange={(e) => setTask(e.target.value)}
              placeholder="e.g. refactor-auth"
              className="w-full bg-zinc-900 border border-zinc-800 rounded-sm px-3 py-2 text-xs text-zinc-100 font-mono placeholder-zinc-600 focus:outline-none focus:ring-1 focus:ring-indigo-500/40 focus:border-indigo-500/40 transition-colors"
              data-testid="launch-modal-task-input"
            />
          </div>

          {/* Observer-only toggle */}
          <label className="flex items-center gap-3 cursor-pointer group">
            <input
              type="checkbox"
              checked={observerOnly}
              onChange={(e) => setObserverOnly(e.target.checked)}
              className="sr-only"
              data-testid="launch-modal-observer-only"
            />
            <span
              className={`inline-flex w-8 h-4 rounded-full border transition-colors duration-150 flex-shrink-0 items-center ${
                observerOnly
                  ? "bg-indigo-600 border-indigo-500"
                  : "bg-zinc-800 border-zinc-700"
              }`}
              aria-hidden="true"
            >
              <span
                className={`inline-block w-3 h-3 rounded-full bg-white shadow transition-transform duration-150 ${
                  observerOnly ? "translate-x-4" : "translate-x-0.5"
                }`}
              />
            </span>
            <span className="text-xs text-zinc-400 group-hover:text-zinc-300 transition-colors">
              Observer-only mode{" "}
              <span className="text-zinc-600">(adds OTEL_OBSERVE_ONLY=true)</span>
            </span>
          </label>

          {/* Generated command preview */}
          <div>
            <p className="text-[10px] text-zinc-500 uppercase tracking-widest mb-1.5">
              Command to copy &amp; paste into your terminal
            </p>
            <pre
              className="bg-zinc-900 border border-zinc-800 rounded-sm px-3 py-3 text-xs font-mono text-zinc-300 whitespace-pre-wrap break-all select-all"
              data-testid="launch-modal-command"
            >
              {commandText}
            </pre>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-zinc-800 flex items-center justify-between gap-3">
          <p className="text-[10px] text-zinc-600">
            Paste into your terminal before starting Claude Code.
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 border border-zinc-800 hover:border-zinc-700 rounded-sm transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleCopy}
              disabled={!labelSanitized}
              className={`px-3 py-1.5 text-xs rounded-sm border transition-colors font-medium ${
                copied
                  ? "bg-emerald-600/20 border-emerald-500/40 text-emerald-400"
                  : labelSanitized
                    ? "bg-indigo-600 hover:bg-indigo-500 border-indigo-500 text-white"
                    : "bg-zinc-800 border-zinc-700 text-zinc-600 cursor-not-allowed"
              }`}
              data-testid="launch-modal-copy-btn"
            >
              {copied ? "Copied!" : "Copy to clipboard"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── AdminExportButton ─────────────────────────────────────────────────────────
// Settings cog → "Download diagnostic bundle" button.
// POSTs /api/admin/export, triggers browser file-save via blob+URL.
// NOT a page navigation.

interface AdminExportButtonProps {
  className?: string;
  /** Optional default scope filters (e.g., set by /experiments page when a label is picked). */
  defaultExperiment?: string;
  defaultSessionId?: string;
  /** Compact mode: smaller button suitable for page headers. */
  compact?: boolean;
}

type RangeOption = { label: string; hours: number };
const RANGE_OPTIONS: RangeOption[] = [
  { label: "Last 1 hour", hours: 1 },
  { label: "Last 6 hours", hours: 6 },
  { label: "Last 24 hours", hours: 24 },
  { label: "Last 7 days", hours: 24 * 7 },
  { label: "Last 30 days", hours: 24 * 30 },
];

interface ExperimentLabelOption {
  label: string;
  traceCount: number;
}

interface MarkerOption {
  label: string;
  count: number;
}

export function AdminExportButton({
  className = "",
  defaultExperiment = "",
  defaultSessionId = "",
  compact = false,
}: AdminExportButtonProps) {
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [sinceHours, setSinceHours] = useState<number>(24);
  const [includeDockerLogs, setIncludeDockerLogs] = useState(true);
  const [experiment, setExperiment] = useState<string>(defaultExperiment);
  const [marker, setMarker] = useState<string>("");
  const [sessionId, setSessionId] = useState<string>(defaultSessionId);
  const [experimentOptions, setExperimentOptions] = useState<ExperimentLabelOption[]>([]);
  const [markerOptions, setMarkerOptions] = useState<MarkerOption[]>([]);

  // Lazy-load experiment + marker options when panel opens
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      try {
        const [expRes, mkRes] = await Promise.all([
          fetch("/api/experiments").catch(() => null),
          fetch("/api/markers").catch(() => null),
        ]);
        if (expRes?.ok && !cancelled) {
          const data = (await expRes.json()) as Array<{ label: string; traceCount: number }>;
          setExperimentOptions(data);
        }
        if (mkRes?.ok && !cancelled) {
          const data = (await mkRes.json()) as Array<{ label: string; count: number }>;
          setMarkerOptions(data);
        }
      } catch {
        /* fail silently — selectors still allow free text */
      }
    })();
    return () => { cancelled = true; };
  }, [open]);

  async function handleExport() {
    setStatus("loading");
    setErrorMsg(null);
    try {
      const params = new URLSearchParams({
        since_hours: String(sinceHours),
        include_docker_logs: String(includeDockerLogs),
      });
      if (experiment) params.set("experiment", experiment);
      if (marker) params.set("marker", marker);
      if (sessionId) params.set("session_id", sessionId);
      const res = await fetch(`/api/admin/export?${params.toString()}`, {
        method: "POST",
      });
      if (!res.ok) {
        const text = await res.text().catch(() => `HTTP ${res.status}`);
        throw new Error(text || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      // Use Content-Disposition filename if present, else fallback
      const cd = res.headers.get("content-disposition") ?? "";
      const match = /filename="?([^";]+)"?/.exec(cd);
      a.download = match?.[1] ?? `arth-diagnostic-${Date.now()}.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setStatus("idle");
      setOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Export failed");
      setStatus("error");
    }
  }

  const buttonLabel = compact ? "Export" : "Download diagnostic bundle";

  return (
    <div className={`${compact ? "relative inline-block" : ""} ${className}`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={status === "loading"}
        aria-expanded={open}
        className={`flex items-center gap-2 ${compact ? "px-2.5 py-1.5" : "px-3 py-2 w-full"} text-xs rounded-sm border transition-colors ${
          status === "loading"
            ? "bg-zinc-800 border-zinc-700 text-zinc-500 cursor-not-allowed"
            : status === "error"
              ? "bg-red-500/10 border-red-500/30 text-red-400 hover:bg-red-500/20"
              : "bg-zinc-900 border-zinc-800 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
        }`}
        data-testid="admin-export-btn"
      >
        {status === "loading" ? (
          <>
            <span className="inline-block h-2 w-2 rounded-full bg-zinc-500 animate-pulse" aria-hidden="true" />
            {compact ? "…" : "Preparing bundle…"}
          </>
        ) : (
          <>
            <span aria-hidden="true">↓</span>
            {buttonLabel}
            <span aria-hidden="true" className={`${compact ? "" : "ml-auto"} text-zinc-600`}>{open ? "▾" : "▸"}</span>
          </>
        )}
      </button>
      {open && status !== "loading" && (
        <div
          className={`mt-2 p-3 rounded-sm border border-zinc-800 bg-zinc-950 space-y-3 ${
            compact ? "absolute right-0 z-20 min-w-[280px] shadow-lg" : ""
          }`}
          data-testid="admin-export-options"
        >
          <label className="block text-[11px] text-zinc-400">
            <span className="block mb-1">Time range</span>
            <select
              value={sinceHours}
              onChange={(e) => setSinceHours(Number.parseInt(e.target.value, 10))}
              className="w-full bg-zinc-900 border border-zinc-800 rounded-sm px-2 py-1 text-zinc-200 text-xs focus:outline-none focus:ring-1 focus:ring-indigo-500/40"
              data-testid="admin-export-range"
            >
              {RANGE_OPTIONS.map((o) => (
                <option key={o.hours} value={o.hours}>{o.label}</option>
              ))}
            </select>
          </label>

          <label className="block text-[11px] text-zinc-400">
            <span className="block mb-1">Experiment (optional)</span>
            <select
              value={experiment}
              onChange={(e) => setExperiment(e.target.value)}
              className="w-full bg-zinc-900 border border-zinc-800 rounded-sm px-2 py-1 text-zinc-200 text-xs focus:outline-none focus:ring-1 focus:ring-indigo-500/40"
              data-testid="admin-export-experiment"
            >
              <option value="">— all experiments —</option>
              {experimentOptions.map((o) => (
                <option key={o.label} value={o.label}>
                  {o.label} ({o.traceCount})
                </option>
              ))}
            </select>
          </label>

          <label className="block text-[11px] text-zinc-400">
            <span className="block mb-1">Marker (optional)</span>
            <select
              value={marker}
              onChange={(e) => setMarker(e.target.value)}
              className="w-full bg-zinc-900 border border-zinc-800 rounded-sm px-2 py-1 text-zinc-200 text-xs focus:outline-none focus:ring-1 focus:ring-indigo-500/40"
              data-testid="admin-export-marker"
              disabled={markerOptions.length === 0}
            >
              <option value="">— no marker filter —</option>
              {markerOptions.map((m) => (
                <option key={m.label} value={m.label}>
                  ◆ {m.label} ({m.count})
                </option>
              ))}
            </select>
            {markerOptions.length === 0 && (
              <span className="block mt-1 text-[10px] text-zinc-600">
                No markers yet — drop one from a session page or via /marker CLI
              </span>
            )}
          </label>

          <label className="block text-[11px] text-zinc-400">
            <span className="block mb-1">Session ID (optional)</span>
            <input
              type="text"
              value={sessionId}
              onChange={(e) => setSessionId(e.target.value)}
              placeholder="e.g. 0c722106-2cd0-43ce-..."
              className="w-full bg-zinc-900 border border-zinc-800 rounded-sm px-2 py-1 text-zinc-200 text-xs font-mono focus:outline-none focus:ring-1 focus:ring-indigo-500/40"
              data-testid="admin-export-session"
            />
          </label>

          <label className="flex items-center gap-2 text-[11px] text-zinc-400">
            <input
              type="checkbox"
              checked={includeDockerLogs}
              onChange={(e) => setIncludeDockerLogs(e.target.checked)}
              className="rounded-sm border-zinc-700 bg-zinc-900 text-indigo-500 focus:ring-1 focus:ring-indigo-500/40"
              data-testid="admin-export-include-docker"
            />
            Include docker logs
          </label>

          <button
            type="button"
            onClick={handleExport}
            className="w-full px-3 py-1.5 text-xs rounded-sm border bg-indigo-500/20 border-indigo-500/40 text-indigo-300 hover:bg-indigo-500/30 transition-colors"
            data-testid="admin-export-download"
          >
            Download
          </button>
        </div>
      )}
      {status === "error" && errorMsg && (
        <p className="mt-1 text-[10px] text-red-400" role="alert">{errorMsg}</p>
      )}
    </div>
  );
}
