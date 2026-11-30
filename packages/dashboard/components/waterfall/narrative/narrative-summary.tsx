"use client";

/**
 * NarrativeSummary — renders the 2-3 sentence auto-generated narrative.
 * Pure display component. Receives pre-computed NarrativeText.
 */

import type { NarrativeText } from "@/lib/narrative/build-narrative";

interface NarrativeSummaryProps {
  narrative: NarrativeText;
}

export function NarrativeSummary({ narrative }: NarrativeSummaryProps) {
  if (narrative.sentences.length === 0) return null;

  return (
    <div
      className="text-sm text-zinc-300 leading-relaxed space-y-0.5"
      data-testid="narrative-summary"
    >
      {narrative.sentences.map((sentence, i) => (
        <p key={i} className="text-zinc-300">
          {sentence}
        </p>
      ))}
    </div>
  );
}
