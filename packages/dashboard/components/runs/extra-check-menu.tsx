/**
 * extra-check-menu.tsx — Per-phase extra-check dropdown (DS-15).
 *
 * Options: design critique / completion verifier / KB lookup /
 *          explore-light scan / red-team-now.
 *
 * POSTs to /api/runs/:id/extra-check { kind }.
 * Backend returns 501 + stub:true for v1 — surfaced clearly as a toast/inline
 * message: "Extra-check coming in v1.1" per the plan spec.
 *
 * Findings appear as kind='auxiliary' narration cards in the stream (backend side).
 */

"use client";

import { useEffect, useRef, useState } from "react";

// ─── Types ────────────────────────────────────────────────────────────────────

type ExtraCheckKind =
  | "design-critique"
  | "completion-verifier"
  | "kb-lookup"
  | "explore-light"
  | "redteam-now";

interface ExtraCheckMenuProps {
  runId: string;
  phaseId: string;
  disabled?: boolean;
  /** Override URL for tests */
  extraCheckUrl?: (runId: string) => string;
}

// ─── Check definitions ────────────────────────────────────────────────────────

const CHECKS: { kind: ExtraCheckKind; label: string; description: string }[] = [
  {
    kind: "design-critique",
    label: "Design critique",
    description: "Run a design-studio agent to critique the current approach",
  },
  {
    kind: "completion-verifier",
    label: "Completion verifier",
    description: "Verify all acceptance criteria are met by the current phase",
  },
  {
    kind: "kb-lookup",
    label: "KB lookup",
    description: "Search the project knowledge base for relevant context",
  },
  {
    kind: "explore-light",
    label: "Explore-light scan",
    description: "Fast Haiku-based codebase exploration of the affected files",
  },
  {
    kind: "redteam-now",
    label: "Red-team now",
    description: "Immediately run a security red-team pass on current changes",
  },
];

// ─── Component ────────────────────────────────────────────────────────────────

export function ExtraCheckMenu({ runId, phaseId, disabled = false, extraCheckUrl }: ExtraCheckMenuProps) {
  const [open, setOpen] = useState(false);
  const [pendingKind, setPendingKind] = useState<ExtraCheckKind | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [messageType, setMessageType] = useState<"info" | "error">("info");
  const [focusedIndex, setFocusedIndex] = useState<number>(-1);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // A11y: Escape closes the menu and returns focus to trigger (WCAG APG menu pattern)
  useEffect(() => {
    if (!open) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOpen(false);
        setFocusedIndex(-1);
        triggerRef.current?.focus();
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open]);

  // A11y: move focus to first item when menu opens
  useEffect(() => {
    if (!open) return;
    setFocusedIndex(0);
  }, [open]);

  // A11y: apply focus to the currently focused menu item
  useEffect(() => {
    if (!open || focusedIndex < 0) return;
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>("[role='menuitem']");
    items?.[focusedIndex]?.focus();
  }, [open, focusedIndex]);

  function handleMenuKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (!open) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setFocusedIndex((i) => (i + 1) % CHECKS.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setFocusedIndex((i) => (i - 1 + CHECKS.length) % CHECKS.length);
    } else if (e.key === "Tab") {
      setOpen(false);
      setFocusedIndex(-1);
    }
  }

  async function runCheck(kind: ExtraCheckKind) {
    setOpen(false);
    setPendingKind(kind);
    setMessage(null);

    try {
      const urlFn = extraCheckUrl ?? ((rid: string) => `/api/runs/${encodeURIComponent(rid)}/extra-check`);
      const res = await fetch(urlFn(runId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, phaseId }),
      });

      if (res.status === 501) {
        // DS-15: v1 stub — surface clearly to user
        setMessageType("info");
        setMessage("Extra-check coming in v1.1 — this check is not yet available.");
        return;
      }

      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        setMessageType("error");
        setMessage(data.message ?? `Error ${res.status}`);
        return;
      }

      const data = (await res.json()) as { taskId?: string; stub?: boolean };
      if (data.stub) {
        setMessageType("info");
        setMessage("Extra-check coming in v1.1.");
      } else {
        setMessageType("info");
        setMessage(`Check started (task ${data.taskId ?? ""}). Findings will appear in the activity stream.`);
      }
    } catch {
      setMessageType("error");
      setMessage("Network error — could not start extra check.");
    } finally {
      setPendingKind(null);
    }
  }

  return (
    <div className="relative" data-testid="extra-check-menu">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => { setOpen((v) => !v); }}
        disabled={disabled || pendingKind !== null}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? "extra-check-menu-list" : undefined}
        className="text-xs px-2 py-1 rounded-sm border border-zinc-700 text-zinc-400 hover:text-zinc-300 hover:border-zinc-600 disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
        aria-label="Extra checks menu"
      >
        {pendingKind ? "Running check…" : "+ Extra check"}
      </button>

      {open && (
        <div
          ref={menuRef}
          id="extra-check-menu-list"
          className="absolute left-0 top-full mt-1 z-20 w-56 bg-zinc-900 border border-zinc-700 rounded-sm shadow-xl"
          role="menu"
          aria-label="Extra checks"
          onKeyDown={handleMenuKeyDown}
        >
          {CHECKS.map((check, idx) => (
            <button
              key={check.kind}
              type="button"
              role="menuitem"
              tabIndex={focusedIndex === idx ? 0 : -1}
              onClick={() => void runCheck(check.kind)}
              title={check.description}
              className="w-full text-left px-3 py-2 text-xs text-zinc-300 hover:bg-zinc-800 focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
            >
              {check.label}
              <span className="block text-zinc-600 text-xs mt-0.5">{check.description}</span>
            </button>
          ))}
        </div>
      )}

      {message && (
        <div
          className={`mt-1 px-2 py-1.5 rounded-sm text-xs ${
            messageType === "error"
              ? "bg-red-950/30 border border-red-800 text-red-400"
              : "bg-zinc-900 border border-zinc-700 text-zinc-400"
          }`}
          role={messageType === "error" ? "alert" : "status"}
        >
          {message}
          <button
            type="button"
            className="ml-2 text-zinc-600 hover:text-zinc-400"
            onClick={() => setMessage(null)}
            aria-label="Dismiss message"
          >
            &#10005;
          </button>
        </div>
      )}
    </div>
  );
}
