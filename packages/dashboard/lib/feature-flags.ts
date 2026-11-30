/**
 * Feature flags backed by localStorage.
 * All flags default ON for dev.
 *
 * Hook reads the flag AFTER mount (via useEffect) so SSR and first-paint
 * always render with defaults. This avoids React 19 hydration mismatch
 * warnings when the client value differs from the server-rendered HTML.
 *
 * localStorage access is wrapped in try/catch — some browsers throw
 * SecurityError when storage is blocked (Privacy Badger, Firefox ETP,
 * private mode in some configurations) instead of returning null.
 */

import { useEffect, useState } from "react";

const NARRATIVE_FLAG_KEY = "arth.narrative.enabled";
const NARRATIVE_DEFAULT = true;

function readNarrativeFlag(): boolean {
  if (typeof window === "undefined") return NARRATIVE_DEFAULT;
  try {
    const v = window.localStorage.getItem(NARRATIVE_FLAG_KEY);
    return v === null ? NARRATIVE_DEFAULT : v === "true";
  } catch {
    return NARRATIVE_DEFAULT;
  }
}

/**
 * Narrative layer feature flag.
 * Key: arth.narrative.enabled
 * Default: true
 *
 * Set to false to bypass SessionNarrative and render SpanWaterfall directly.
 */
export function useNarrativeFlag(): boolean {
  // Always start with the default so SSR HTML and the first client render match.
  // Read the actual flag in useEffect, then update state. If the user has the
  // flag toggled off, they see the narrative layer for one frame before
  // SpanWaterfall replaces it — acceptable trade-off vs. hydration error.
  const [enabled, setEnabled] = useState<boolean>(NARRATIVE_DEFAULT);

  useEffect(() => {
    setEnabled(readNarrativeFlag());
  }, []);

  return enabled;
}
