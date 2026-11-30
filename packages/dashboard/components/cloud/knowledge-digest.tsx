"use client";

/**
 * KnowledgeDigest — the "what Arth found in your codebase" hero. Fetches the
 * LLM-generated digest (summary + highlights) for the project's latest calibrate
 * and renders it ABOVE the detailed sections so a developer instantly learns the
 * headline + key findings. Skeleton while generating; renders nothing if no LLM
 * key is configured (graceful — the detail sections still show).
 */

import { useEffect, useState } from "react";

interface Digest {
  summary: string;
  highlights: string[];
}

export function KnowledgeDigest({ runId, kind = "calibrate" }: { runId: string; kind?: "calibrate" | "planning" }) {
  const [state, setState] = useState<"loading" | "ready" | "none">("loading");
  const [digest, setDigest] = useState<Digest | null>(null);
  const heading = kind === "planning" ? "What Arth found planning this feature" : "What Arth found in your codebase";

  useEffect(() => {
    let alive = true;
    fetch(`/api/cloud-runs/${encodeURIComponent(runId)}/digest`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { digest?: Digest | null } | null) => {
        if (!alive) return;
        if (d?.digest && (d.digest.summary || d.digest.highlights?.length)) {
          setDigest(d.digest);
          setState("ready");
        } else {
          setState("none");
        }
      })
      .catch(() => alive && setState("none"));
    return () => {
      alive = false;
    };
  }, [runId]);

  if (state === "none") return null;

  return (
    <section className="rounded-2xl border border-indigo-500/30 bg-gradient-to-br from-indigo-500/12 via-fuchsia-500/[0.05] to-transparent p-5">
      <div className="mb-3 flex items-center gap-2">
        <span className="text-base">✨</span>
        <h2 className="text-[12px] font-semibold uppercase tracking-widest text-indigo-200">
          {heading}
        </h2>
      </div>

      {state === "loading" ? (
        <div className="animate-pulse space-y-2">
          <div className="h-4 w-3/4 rounded bg-neutral-800" />
          <div className="h-4 w-2/3 rounded bg-neutral-800" />
          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="h-10 rounded-lg bg-neutral-800/70" />
            ))}
          </div>
          <p className="pt-1 text-[11px] text-neutral-500">Generating highlights…</p>
        </div>
      ) : (
        <>
          {digest?.summary && (
            <p className="text-[15px] leading-relaxed text-neutral-100">{digest.summary}</p>
          )}
          {digest && digest.highlights.length > 0 && (
            <ul className="mt-4 grid gap-2 sm:grid-cols-2">
              {digest.highlights.map((h, i) => (
                <li
                  key={i}
                  className="flex gap-2 rounded-lg border border-neutral-800 bg-neutral-900/50 px-3 py-2 text-[13px] leading-relaxed text-neutral-200"
                >
                  <span className="mt-0.5 shrink-0 text-indigo-400">▸</span>
                  <span>{h}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
