"use client";

import { useState, useEffect, useCallback } from "react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import type { SessionAgentDag } from "@/lib/queries-agent-dag";
import type { SessionSegmentRow } from "@/lib/sessions-shared";
import type { RunQAItem } from "@/lib/queries-runs";
import { useOwnerFilter } from "@/lib/use-owner-filter";
import { AgentDagCanvas, type MarkerAnnotation } from "./agent-dag-canvas";
import { SessionDetailLive } from "./session-detail-live";
import { SessionStory } from "./session-story";
import { TraceTab } from "./trace-tab";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SessionViewToggleProps {
  dag: SessionAgentDag;
  sessionId: string;
  initialSegments: SessionSegmentRow[];
  live: boolean;
  /** Orchestrate run ID for deep-link badge wiring (HIGH #8). */
  runId?: string;
  /** T16: Marker annotations to render as amber ◆ glyphs on AgentDagCanvas (FIX-B). */
  markers?: MarkerAnnotation[];
  /** #27: the run's interactive Q&A (not present in spans) — shown in the story. */
  qa?: RunQAItem[];
}

type ViewMode = "story" | "dag" | "spans" | "trace";

const STORAGE_KEY = "session-view-mode";

interface TabMeta {
  label: string;
  icon: string;
  // Tailwind classes for the active filled pill
  activeBg: string;
  activeText: string;
  // Tailwind classes for hover on inactive tab
  hoverText: string;
}

const TABS: Record<ViewMode, TabMeta> = {
  story: {
    label:      "Story",
    icon:       "◈",
    activeBg:   "bg-indigo-500/20 border-indigo-500/40",
    activeText: "text-indigo-200",
    hoverText:  "hover:text-indigo-300",
  },
  dag: {
    label:      "DAG",
    icon:       "⊞",
    activeBg:   "bg-emerald-500/20 border-emerald-500/40",
    activeText: "text-emerald-200",
    hoverText:  "hover:text-emerald-300",
  },
  spans: {
    label:      "Spans",
    icon:       "☱",
    activeBg:   "bg-amber-500/20 border-amber-500/40",
    activeText: "text-amber-200",
    hoverText:  "hover:text-amber-300",
  },
  trace: {
    label:      "Trace",
    icon:       "〰",
    activeBg:   "bg-sky-500/20 border-sky-500/40",
    activeText: "text-sky-200",
    hoverText:  "hover:text-sky-300",
  },
};

const VIEW_ORDER = ["story", "dag", "spans", "trace"] as const;

// ─── Component ────────────────────────────────────────────────────────────────

export function SessionViewToggle({ dag, sessionId, initialSegments, live, runId, markers, qa }: SessionViewToggleProps) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const urlMode = searchParams.get("view") as ViewMode | null;
  const urlTraceId = searchParams.get("trace");
  const initialMode: ViewMode =
    urlMode === "story" || urlMode === "dag" || urlMode === "spans" || urlMode === "trace"
      ? urlMode
      : "dag";

  const [mode, setMode] = useState<ViewMode>(initialMode);
  const [pendingNodeId, setPendingNodeId] = useState<string | null>(null);

  // ─── US-9: shared owner-filter state — syncs DAG canvas + trace story ────────
  const ownerFilter = useOwnerFilter();

  // Sync state when URL changes (back/forward navigation)
  useEffect(() => {
    if (urlMode === "story" || urlMode === "dag" || urlMode === "spans" || urlMode === "trace") {
      if (urlMode !== mode) setMode(urlMode);
    } else {
      // No URL param yet — fall back to localStorage on first mount
      try {
        const stored = localStorage.getItem(STORAGE_KEY) as ViewMode | null;
        if (stored === "dag" || stored === "spans" || stored === "story") {
          if (stored !== mode) setMode(stored);
        }
      } catch {
        // localStorage unavailable
      }
    }
  }, [urlMode]);

  function switchTo(next: ViewMode) {
    setMode(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore
    }
    // Push tab into URL so back/forward + scroll restoration work
    const params = new URLSearchParams(searchParams.toString());
    params.set("view", next);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  }

  function handleKeyDown(e: React.KeyboardEvent, v: ViewMode) {
    const idx = VIEW_ORDER.indexOf(v);
    if (e.key === "ArrowRight") {
      e.preventDefault();
      switchTo(VIEW_ORDER[(idx + 1) % VIEW_ORDER.length]);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      switchTo(VIEW_ORDER[(idx - 1 + VIEW_ORDER.length) % VIEW_ORDER.length]);
    }
  }

  const openInDag = useCallback((nodeId: string) => {
    setPendingNodeId(nodeId);
    switchTo("dag");
  }, []);

  const clearPending = useCallback(() => setPendingNodeId(null), []);

  return (
    <div className="space-y-4">
      {/* Tab strip */}
      <div
        className="inline-flex items-center gap-1 p-1 rounded-lg bg-zinc-900/60 border border-zinc-800"
        role="tablist"
        aria-label="View mode"
      >
        {VIEW_ORDER.map((v) => {
          const tab = TABS[v];
          const active = mode === v;
          return (
            <button
              key={v}
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onClick={() => switchTo(v)}
              onKeyDown={(e) => handleKeyDown(e, v)}
              className={`
                inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium
                border transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400
                ${active
                  ? `${tab.activeBg} ${tab.activeText}`
                  : `border-transparent text-zinc-500 ${tab.hoverText} hover:bg-zinc-800/50`
                }
              `}
            >
              <span aria-hidden="true" className="text-[11px] leading-none">{tab.icon}</span>
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Views */}
      {mode === "story" ? (
        <SessionStory dag={dag} onOpenInDag={openInDag} ownerFilter={ownerFilter} qa={qa} />
      ) : mode === "dag" ? (
        <AgentDagCanvas
          dag={dag}
          live={live}
          initialSelectedNodeId={pendingNodeId}
          onInitialNodeConsumed={clearPending}
          markers={markers}
          ownerFilter={ownerFilter}
        />
      ) : mode === "spans" ? (
        <SessionDetailLive sessionId={sessionId} initialSegments={initialSegments} />
      ) : (
        <TraceTab
          dag={dag}
          initialTraceId={urlTraceId}
          runId={runId}
          onTraceChange={(traceId) => {
            const params = new URLSearchParams(searchParams.toString());
            params.set("view", "trace");
            params.set("trace", traceId);
            router.replace(`${pathname}?${params.toString()}`, { scroll: false });
          }}
        />
      )}
    </div>
  );
}
