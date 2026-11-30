"use client";

import { useState, useEffect, useRef } from "react";
import { LegacyIfCost } from "@/components/run-explorer/legacy-cost";

// Grounded "Explain this session" (Approach B). The narrative is generated
// server-side, constrained strictly to the session's real facts, so it reads
// like a human summary without inventing anything.
//
// B7: with autoLoad it generates on mount and renders inline (promoted to the
// session header for completed sessions). The server route caches completed
// sessions, so a viewed session costs one cheap call, then nothing.
export function ExplainSessionButton({
  sessionId,
  autoLoad = false,
}: {
  sessionId: string;
  autoLoad?: boolean;
}) {
  const [loading, setLoading] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const ranRef = useRef(false);

  useEffect(() => {
    if (autoLoad && !ranRef.current) {
      ranRef.current = true;
      void run();
    }
  }, [autoLoad]);

  async function run() {
    setLoading(true);
    setError(false);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/explain`, { method: "POST" });
      const json = (await res.json()) as { explanation?: string | null; error?: string; unavailable?: boolean };
      if (json.unavailable) {
        // No API key configured — feature unavailable; hide silently, no error.
        setUnavailable(true);
      } else if (!res.ok || json.error) {
        setError(true);
      } else {
        setText(json.explanation ?? "No explanation available for this session.");
      }
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }

  // No API key configured → show a clear, actionable message instead of vanishing,
  // so the user knows WHY there's no summary and how to turn it on. (Silently
  // disappearing made this look broken — you couldn't tell a key was missing.)
  if (unavailable) {
    return (
      <div
        className="flex items-start gap-2 rounded-md border border-zinc-700 bg-zinc-800/40 px-3 py-2 text-[11px] text-zinc-400"
        data-testid="explain-unavailable"
      >
        <span className="text-indigo-300/80 mt-px" aria-hidden="true">✨</span>
        <span className="leading-relaxed">
          <span className="font-semibold text-zinc-300">Explain this session</span> needs an LLM key —
          run <code className="text-indigo-300">/cloud-setup</code> and provide a key
          (Anthropic / OpenAI / Gemini / Bedrock, or local <strong>Ollama</strong> for free) to enable AI summaries.
          {" "}Already set up earlier? Re-run <code className="text-indigo-300">/cloud-setup</code> to add the key to your existing install.
        </span>
      </div>
    );
  }

  if (text) {
    return (
      <div className="rounded-md border border-indigo-500/25 bg-indigo-500/5 px-4 py-3" data-testid="session-explanation">
        <div className="flex items-center gap-2 mb-1.5">
          <span className="text-indigo-300 text-[11px]" aria-hidden="true">✨</span>
          <span className="text-[10px] font-semibold text-indigo-300 uppercase tracking-[0.18em]">Explained</span>
          <button
            onClick={() => setText(null)}
            className="ml-auto text-[10px] text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            dismiss
          </button>
        </div>
        <p className="text-[13px] text-zinc-200 leading-relaxed"><LegacyIfCost>{text}</LegacyIfCost></p>
        <p className="text-[9px] text-zinc-600 mt-1.5">Generated from this session&rsquo;s recorded facts — grounded, not inferred.</p>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <button
        onClick={run}
        disabled={loading}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-indigo-400/40 bg-indigo-500/15 text-indigo-200 text-[11px] font-semibold hover:bg-indigo-500/25 hover:border-indigo-400/60 disabled:opacity-60 transition-colors"
        data-testid="explain-session-button"
      >
        <span aria-hidden="true">✨</span>
        {loading ? "Explaining…" : "Explain this session"}
      </button>
      {error && (
        <span className="text-[11px] text-amber-400">Couldn&rsquo;t generate — try again.</span>
      )}
    </div>
  );
}
