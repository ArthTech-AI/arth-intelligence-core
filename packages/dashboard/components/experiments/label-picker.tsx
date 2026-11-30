"use client";

// ─── LabelPicker — T12 ────────────────────────────────────────────────────────
// Dropdown for selecting an experiment label from the /api/experiments list.
// EC-2: empty state with instructional copy (no spinner loop).
// US-1 AC: labels with zero traces are excluded (server-side filtered).

import { useState, useRef, useEffect } from "react";

export interface ExperimentLabel {
  label: string;
  traceCount: number;
  firstSeen: string; // ISO
  lastSeen: string;  // ISO
}

interface LabelPickerProps {
  id: string;
  labels: ExperimentLabel[];
  value: string | null;
  onChange: (label: string | null) => void;
  placeholder?: string;
  /** Disable picking the sibling label (prevents left === right) */
  disabledLabel?: string | null;
}

export function LabelPicker({
  id,
  labels,
  value,
  onChange,
  placeholder = "Select experiment…",
  disabledLabel,
}: LabelPickerProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // Close on outside click
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    if (open) document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [open]);

  const selected = labels.find((l) => l.label === value) ?? null;

  // EC-2: no labels at all — show compact placeholder (guidance is in the page banner above)
  if (labels.length === 0) {
    return (
      <div
        id={id}
        className="flex items-center px-3 py-2 bg-zinc-900 border border-zinc-800 rounded-sm text-xs text-zinc-600 cursor-not-allowed"
        data-testid="label-picker-empty"
      >
        {placeholder}
      </div>
    );
  }

  return (
    <div ref={containerRef} className="relative" data-testid="label-picker">
      {/* Trigger button */}
      <button
        type="button"
        id={id}
        onClick={() => setOpen((p) => !p)}
        className="w-full flex items-center justify-between gap-2 px-3 py-2 bg-zinc-900 border border-zinc-800 hover:border-zinc-700 rounded-sm text-xs transition-colors duration-150 focus:outline-none focus:ring-1 focus:ring-indigo-500/40"
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid="label-picker-trigger"
      >
        <span className={selected ? "text-zinc-100" : "text-zinc-500"}>
          {selected ? (
            <span className="flex items-center gap-2">
              <span className="font-mono">{selected.label}</span>
              <span className="text-zinc-600 tabular-nums">
                {selected.traceCount} trace{selected.traceCount !== 1 ? "s" : ""}
              </span>
            </span>
          ) : (
            placeholder
          )}
        </span>
        <span
          className="text-zinc-600 text-[10px] transition-transform duration-150"
          style={{ transform: open ? "rotate(180deg)" : "rotate(0deg)" }}
          aria-hidden="true"
        >
          ▾
        </span>
      </button>

      {/* Dropdown */}
      {open && (
        <div
          role="listbox"
          aria-label="Experiment labels"
          className="absolute z-50 top-full left-0 right-0 mt-1 bg-zinc-900 border border-zinc-800 rounded-sm shadow-xl overflow-hidden"
          data-testid="label-picker-dropdown"
        >
          {/* Clear option */}
          {value && (
            <button
              type="button"
              role="option"
              aria-selected={false}
              onClick={() => { onChange(null); setOpen(false); }}
              className="w-full flex items-center px-3 py-2 text-xs text-zinc-500 hover:bg-zinc-800/50 transition-colors duration-100 border-b border-zinc-800"
            >
              Clear selection
            </button>
          )}

          {labels.map((item) => {
            const isDisabled = item.label === disabledLabel;
            const isSelected = item.label === value;
            return (
              <button
                key={item.label}
                type="button"
                role="option"
                aria-selected={isSelected}
                disabled={isDisabled}
                onClick={() => {
                  if (!isDisabled) {
                    onChange(item.label);
                    setOpen(false);
                  }
                }}
                title={
                  isDisabled
                    ? "Already selected on the other side"
                    : `${item.traceCount} trace${item.traceCount !== 1 ? "s" : ""} · first seen ${new Date(item.firstSeen).toLocaleDateString()}`
                }
                className={[
                  "w-full flex items-center justify-between px-3 py-2 text-xs transition-colors duration-100",
                  isSelected
                    ? "bg-indigo-500/10 text-indigo-300 border-l-2 border-indigo-500"
                    : isDisabled
                      ? "opacity-40 cursor-not-allowed text-zinc-400"
                      : "text-zinc-300 hover:bg-zinc-800/50",
                ].join(" ")}
                data-testid={`label-option-${item.label}`}
              >
                <span className="font-mono truncate">{item.label}</span>
                <span className="text-zinc-600 tabular-nums flex-shrink-0 ml-2">
                  {item.traceCount}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
