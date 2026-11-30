/**
 * calibrate-view.tsx — Read-only display of a project's calibration state.
 *
 * Renders the contents of:
 * - .claude/project-profile.md
 * - .claude/knowledge/shared/conventions.md
 * - .claude/knowledge/shared/patterns.md
 * - .claude/knowledge/shared/domain.md
 * - .claude/knowledge/shared/vocabulary.md
 *
 * "Run /calibrate now" button copies the command to clipboard (v1).
 */

"use client";

import { useState } from "react";
import type { ProjectCalibration } from "@/lib/queries-calibrate";

// ─── Types ────────────────────────────────────────────────────────────────────

interface CalibrateViewProps {
  calibration: ProjectCalibration;
}

// ─── Copy button ──────────────────────────────────────────────────────────────

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard not available — noop
    }
  }

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      className="px-3 py-1.5 text-xs font-medium rounded-sm bg-indigo-700 hover:bg-indigo-600 text-white focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
      aria-label="Copy /calibrate command to clipboard"
      data-testid="btn-copy-calibrate"
    >
      {copied ? "Copied!" : "Copy command"}
    </button>
  );
}

// ─── Section card ─────────────────────────────────────────────────────────────

interface SectionCardProps {
  title: string;
  source: string;
  content: string | undefined;
}

function SectionCard({ title, source, content }: SectionCardProps) {
  const [expanded, setExpanded] = useState(false);

  if (!content) return null;

  const preview = content.slice(0, 300);
  const hasMore = content.length > 300;

  return (
    <div
      className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden"
      data-testid={`calibrate-section-${title.toLowerCase().replace(/\s+/g, "-")}`}
    >
      <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-xs font-medium text-zinc-200">{title}</h2>
          <p className="text-[10px] text-zinc-600 font-mono mt-0.5 truncate">{source}</p>
        </div>
        {hasMore && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-[10px] text-zinc-500 hover:text-zinc-300 flex-shrink-0 transition-colors"
            aria-expanded={expanded}
          >
            {expanded ? "Collapse" : "Expand"}
          </button>
        )}
      </div>
      <div className="px-4 py-3">
        <pre className="text-xs text-zinc-400 font-mono whitespace-pre-wrap break-words leading-relaxed">
          {expanded ? content : preview}
          {!expanded && hasMore && (
            <span className="text-zinc-600"> …</span>
          )}
        </pre>
      </div>
    </div>
  );
}

// ─── Empty state ──────────────────────────────────────────────────────────────

function EmptyState() {
  return (
    <div
      className="bg-zinc-900 border border-zinc-800 rounded-sm p-6 space-y-4"
      data-testid="calibrate-empty-state"
    >
      <div className="space-y-2">
        <p className="text-sm font-medium text-zinc-200">
          This project hasn&apos;t been calibrated yet.
        </p>
        <p className="text-xs text-zinc-500 leading-relaxed">
          Run{" "}
          <code className="font-mono text-indigo-400 bg-zinc-950 border border-zinc-800 rounded-sm px-1.5 py-0.5">
            /calibrate
          </code>{" "}
          in your Claude Code session in this project&apos;s directory to populate this view.
          It deep-learns your codebase, detects the framework and conventions, and configures
          the full toolkit.
        </p>
      </div>

      <div className="flex items-center gap-3 pt-1">
        <code className="flex-1 text-xs font-mono text-indigo-400 bg-zinc-950 border border-zinc-800 rounded-sm px-3 py-2 min-w-0">
          /calibrate
        </code>
        <CopyButton text="/calibrate" />
      </div>

      <p className="text-[10px] text-zinc-600 leading-relaxed">
        This command runs in your Claude Code session, not in the dashboard. Paste it in
        your CC terminal while your project is the working directory.
      </p>
    </div>
  );
}

// ─── Main export ──────────────────────────────────────────────────────────────

export function CalibrateView({ calibration }: CalibrateViewProps) {
  const hasAny =
    calibration.profile ||
    calibration.conventions ||
    calibration.patterns ||
    calibration.domain ||
    calibration.vocabulary;

  if (!hasAny) {
    return <EmptyState />;
  }

  return (
    <div className="space-y-4" data-testid="calibrate-view">
      {/* Run calibrate CTA — always visible at top even when data exists */}
      <div className="flex items-center gap-3 bg-zinc-900 border border-zinc-800 rounded-sm px-4 py-3">
        <div className="flex-1 min-w-0">
          <p className="text-xs text-zinc-400">
            Re-run to refresh from the latest codebase state.
          </p>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <code className="text-xs font-mono text-indigo-400">/calibrate</code>
          <CopyButton text="/calibrate" />
        </div>
      </div>

      <SectionCard
        title="Project Profile"
        source=".claude/project-profile.md"
        content={calibration.profile}
      />
      <SectionCard
        title="Conventions"
        source=".claude/knowledge/shared/conventions.md"
        content={calibration.conventions}
      />
      <SectionCard
        title="Patterns"
        source=".claude/knowledge/shared/patterns.md"
        content={calibration.patterns}
      />
      <SectionCard
        title="Domain"
        source=".claude/knowledge/shared/domain.md"
        content={calibration.domain}
      />
      <SectionCard
        title="Vocabulary"
        source=".claude/knowledge/shared/vocabulary.md"
        content={calibration.vocabulary}
      />
    </div>
  );
}
