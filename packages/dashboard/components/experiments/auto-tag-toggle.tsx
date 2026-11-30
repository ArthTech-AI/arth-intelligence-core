"use client";

// ─── AutoTagToggle ────────────────────────────────────────────────────────────
// Toggles `native_autotag_enabled` — whether the engine auto-labels native-OTEL
// sessions with an `auto-baseline-…` experiment tag at finalize. OFF by default.
// Reads/writes /api/settings/native-autotag. A change takes effect within ~2s
// (engine caches the flag).

import { useState, useEffect, useRef } from "react";

export function AutoTagToggle() {
  const [enabled, setEnabledState] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);

  // Keep a ref that's always current. `toggle` reads from here rather than the
  // closure-captured state, preventing the first-click-swallowed bug: in React
  // concurrent mode the GET resolves and schedules a re-render, but if the user
  // clicks before the commit, the old render's closure still sees enabled=null
  // and returns early. The ref is always the latest value.
  const enabledRef = useRef<boolean | null>(null);

  function applyEnabled(v: boolean | null) {
    enabledRef.current = v;
    setEnabledState(v);
  }

  useEffect(() => {
    let cancelled = false;
    fetch("/api/settings/native-autotag")
      .then((r) => (r.ok ? r.json() : { enabled: false }))
      .then((d) => { if (!cancelled) applyEnabled(!!d.enabled); })
      .catch(() => { if (!cancelled) applyEnabled(false); });
    return () => { cancelled = true; };
  }, []);

  async function toggle() {
    // Read from ref, not closure, so the first click always sees the latest value.
    const current = enabledRef.current;
    if (current === null || saving) return;
    const next = !current;
    setSaving(true);
    applyEnabled(next); // optimistic
    try {
      const res = await fetch("/api/settings/native-autotag", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      if (!res.ok) {
        applyEnabled(!next); // revert
      } else {
        const d = await res.json();
        applyEnabled(!!d.enabled);
      }
    } catch {
      applyEnabled(!next);
    } finally {
      setSaving(false);
    }
  }

  const isOn = enabled === true;

  return (
    <div className="flex items-center gap-3 px-3 py-2 bg-zinc-900 border border-zinc-800 rounded-sm">
      <button
        type="button"
        role="switch"
        aria-checked={isOn}
        aria-label="Auto-tag native sessions"
        disabled={enabled === null || saving}
        onClick={toggle}
        className={`inline-flex w-8 h-4 rounded-full border transition-colors duration-150 flex-shrink-0 items-center ${
          isOn ? "bg-indigo-600 border-indigo-500" : "bg-zinc-800 border-zinc-700"
        } ${enabled === null ? "opacity-50 cursor-wait" : "cursor-pointer"}`}
        data-testid="auto-tag-toggle"
      >
        <span
          className={`inline-block w-3 h-3 rounded-full bg-white shadow transition-transform duration-150 ${
            isOn ? "translate-x-4" : "translate-x-0.5"
          }`}
        />
      </button>
      <div className="text-xs leading-tight">
        <div className="text-zinc-300">Auto-tag native sessions</div>
        <div className="text-zinc-600 text-[10px]">
          {enabled === null
            ? "loading…"
            : isOn
              ? "New native sessions get an auto-baseline label."
              : "Off — native sessions stay untagged until you label them."}
        </div>
      </div>
    </div>
  );
}
