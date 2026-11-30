"use client";

import { useState, useEffect } from "react";
import type { Insight } from "@arth/engine";

interface CoachCardProps {
  insight: Insight;
}

function dismissKey(id: string): string {
  return `arth:coach:dismiss:${id}`;
}

function isDismissed(id: string): boolean {
  try {
    const raw = localStorage.getItem(dismissKey(id));
    if (!raw) return false;
    const expiry = parseInt(raw, 10);
    return Date.now() < expiry;
  } catch {
    return false;
  }
}

function dismiss(id: string): void {
  try {
    const expiry = Date.now() + 7 * 24 * 60 * 60 * 1000;
    localStorage.setItem(dismissKey(id), String(expiry));
  } catch {
    // ignore storage errors
  }
}

function categoryColor(category: string): string {
  switch (category) {
    case "toolkit":
      return "text-indigo-400";
    case "outcome":
      return "text-emerald-400";
    case "cost":
      return "text-amber-400";
    case "workflow":
      return "text-violet-400";
    default:
      return "text-zinc-400";
  }
}

export function CoachCard({ insight }: CoachCardProps) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    setVisible(!isDismissed(insight.id));
  }, [insight.id]);

  function handleDismiss() {
    dismiss(insight.id);
    setVisible(false);
  }

  if (!visible) return null;

  return (
    <div
      className="bg-zinc-900 border border-zinc-800 rounded-sm p-4 animate-enter"
      data-testid={`coach-card-${insight.id}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <span className={`text-xs font-medium uppercase tracking-wider ${categoryColor(insight.category)}`}>
              {insight.category}
            </span>
            {insight.actionable && (
              <span className="text-xs bg-indigo-500/10 text-indigo-400 px-1.5 py-0.5 rounded">
                Action
              </span>
            )}
          </div>
          <p className="text-sm font-medium text-zinc-200">{insight.title}</p>
          <p className="text-xs text-zinc-500 mt-1 leading-relaxed">{insight.description}</p>
          {insight.metric && (
            <p className="text-xs text-zinc-600 mt-2">
              <span className="text-zinc-400 font-medium">{insight.metric.value}</span>{" "}
              {insight.metric.unit}
              {insight.metric.comparison ? ` · ${insight.metric.comparison}` : ""}
            </p>
          )}
        </div>
        <button
          onClick={handleDismiss}
          className="text-zinc-600 hover:text-zinc-400 transition-colors shrink-0 mt-0.5"
          aria-label="Dismiss for 7 days"
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <path d="M1 1l12 12M13 1L1 13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
          </svg>
        </button>
      </div>
    </div>
  );
}
