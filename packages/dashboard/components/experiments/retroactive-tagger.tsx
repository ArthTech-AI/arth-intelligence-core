"use client";

// ─── RetroactiveTagger ────────────────────────────────────────────────────────
// No-CLI tagging: list recent sessions and stamp an `arth.experiment` label onto
// an already-ingested session via POST /api/experiments/tag. Collapsible so it
// stays out of the way until needed.

import { useState, useEffect, useCallback } from "react";
import { formatCost } from "@/lib/format-currency";

interface TaggableSession {
  sessionId: string;
  startedAt: string | null;
  costUsd: number;
  projectId: string | null;
  label: string | null;
}

export function RetroactiveTagger({ onTagged }: { onTagged?: () => void }) {
  const [open, setOpen] = useState(false);
  const [sessions, setSessions] = useState<TaggableSession[]>([]);
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/experiments/sessions?limit=50");
      if (res.ok) setSessions(await res.json());
      else setError(`Failed to load sessions (HTTP ${res.status})`);
    } catch {
      setError("Network error loading sessions");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) load();
  }, [open, load]);

  async function tag(sessionId: string) {
    const label = (draft[sessionId] ?? "").trim();
    if (!label || savingId) return;
    setSavingId(sessionId);
    setError(null);
    try {
      const res = await fetch("/api/experiments/tag", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, label }),
      });
      if (res.ok) {
        setDraft((d) => ({ ...d, [sessionId]: "" }));
        await load();
        onTagged?.();
      } else {
        const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        setError(body.error ?? `HTTP ${res.status}`);
      }
    } catch {
      setError("Network error while tagging");
    } finally {
      setSavingId(null);
    }
  }

  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-sm" data-testid="retroactive-tagger">
      <button
        type="button"
        onClick={() => setOpen((p) => !p)}
        className="w-full flex items-center justify-between px-3 py-2 text-xs text-zinc-300 hover:bg-zinc-800/40 transition-colors"
        aria-expanded={open}
        data-testid="retroactive-tagger-trigger"
      >
        <span className="flex items-center gap-2">
          <span aria-hidden="true" className="text-zinc-500">🏷</span>
          Tag a past session <span className="text-zinc-600">(no terminal needed)</span>
        </span>
        <span
          className="text-zinc-600 text-[10px] transition-transform duration-150"
          style={{ transform: open ? "rotate(180deg)" : "rotate(0deg)" }}
          aria-hidden="true"
        >
          ▾
        </span>
      </button>

      {open && (
        <div className="border-t border-zinc-800 p-3 space-y-2">
          {error && (
            <div role="alert" className="text-[11px] text-red-400 bg-red-500/5 border border-red-500/20 rounded-sm px-2 py-1">
              {error}
            </div>
          )}
          {loading ? (
            <p className="text-xs text-zinc-600 py-4 text-center">Loading recent sessions…</p>
          ) : sessions.length === 0 ? (
            <p className="text-xs text-zinc-600 py-4 text-center">No sessions found yet.</p>
          ) : (
            <ul className="divide-y divide-zinc-800/70">
              {sessions.map((s) => (
                <li key={s.sessionId} className="flex items-center gap-2 py-2" data-testid={`taggable-${s.sessionId}`}>
                  <div className="flex-1 min-w-0">
                    <div className="font-mono text-xs text-zinc-300 truncate">
                      {s.sessionId.slice(0, 8)}
                      <span className="text-zinc-600"> · {s.projectId ?? "—"}</span>
                    </div>
                    <div className="text-[10px] text-zinc-600 tabular-nums">
                      {s.startedAt ? new Date(s.startedAt).toLocaleString() : "—"} · {formatCost(s.costUsd)}
                      {s.label && <span className="text-indigo-400"> · {s.label}</span>}
                    </div>
                  </div>
                  <input
                    type="text"
                    value={draft[s.sessionId] ?? ""}
                    onChange={(e) => setDraft((d) => ({ ...d, [s.sessionId]: e.target.value }))}
                    onKeyDown={(e) => { if (e.key === "Enter") tag(s.sessionId); }}
                    placeholder={s.label ? "re-label…" : "label…"}
                    className="w-32 bg-zinc-950 border border-zinc-800 rounded-sm px-2 py-1 text-xs text-zinc-100 font-mono placeholder-zinc-600 focus:outline-none focus:ring-1 focus:ring-indigo-500/40"
                    data-testid={`tag-input-${s.sessionId}`}
                  />
                  <button
                    type="button"
                    onClick={() => tag(s.sessionId)}
                    disabled={!(draft[s.sessionId] ?? "").trim() || savingId === s.sessionId}
                    className="px-2 py-1 text-xs rounded-sm border bg-indigo-600 border-indigo-500 text-white hover:bg-indigo-500 disabled:bg-zinc-800 disabled:border-zinc-700 disabled:text-zinc-600 disabled:cursor-not-allowed transition-colors"
                    data-testid={`tag-save-${s.sessionId}`}
                  >
                    {savingId === s.sessionId ? "…" : "Tag"}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
