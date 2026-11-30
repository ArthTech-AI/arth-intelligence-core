/**
 * run-list-hub.tsx — Cross-project runs list for /runs hub page.
 *
 * Same visual style as run-list.tsx, but adds a project name column.
 * Static (no SSE) — the hub page uses force-dynamic server component.
 */

"use client";

import { useState, useCallback } from "react";
import Link from "next/link";
import {
  RUN_STATUS_COLOR,
  PHASE_DISPLAY_LABEL,
  type RunStatus,
  type DbPhase,
} from "./run-tokens";
import { formatCost } from "@/lib/format-currency";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface HubRunRow {
  id: string;
  goal: string;
  status: RunStatus;
  startedAt?: string | null;
  endedAt?: string | null;
  costUsd: number | null;
  currentPhase?: string | null;
  projectName: string;
  projectId: string;
}

interface RunListHubProps {
  runs: HubRunRow[];
}

// ─── Click-to-copy run ID ─────────────────────────────────────────────────────

function CopyableRunId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async (e: React.MouseEvent) => {
    e.preventDefault();
    try {
      await navigator.clipboard.writeText(id);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard unavailable — no-op
    }
  }, [id]);

  return (
    <span className="relative group/copy inline-flex items-center gap-1">
      <Link
        href={`/runs/${encodeURIComponent(id)}`}
        className="font-mono text-xs text-indigo-400 hover:text-indigo-300"
        aria-label={`View mission ${id.slice(0, 8)}`}
      >
        {id.slice(0, 8)}&hellip;
      </Link>
      <button
        type="button"
        onClick={handleCopy}
        className="opacity-0 group-hover/copy:opacity-100 text-[9px] text-zinc-600 hover:text-zinc-400 transition-opacity px-0.5"
        aria-label="Copy mission ID"
        title={copied ? "Copied!" : "Copy mission ID"}
      >
        {copied ? "✓" : "⎘"}
      </button>
      {copied && (
        <span className="absolute -top-6 left-0 px-1.5 py-0.5 rounded-sm bg-zinc-800 border border-zinc-700 text-[10px] text-zinc-300 whitespace-nowrap pointer-events-none z-10">
          Copied!
        </span>
      )}
    </span>
  );
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function isDbPhase(s: string): s is DbPhase {
  return ["planning", "implement", "qa", "review_pr", "ship"].includes(s);
}

function phaseLabel(phase: string | null | undefined): string {
  if (!phase) return "";
  if (isDbPhase(phase)) return PHASE_DISPLAY_LABEL[phase];
  return phase;
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    return d.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return "";
  }
}

function StatusPill({ status }: { status: RunStatus }) {
  const token = RUN_STATUS_COLOR[status];
  return (
    <span
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-xs ${token.bg} ${token.border} border ${token.fg}`}
      aria-label={`Mission status: ${status}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full flex-shrink-0 ${token.dot}`} aria-hidden="true" />
      {status}
    </span>
  );
}

// ─── Run row ──────────────────────────────────────────────────────────────────

function HubRunRow({ run }: { run: HubRunRow }) {
  return (
    <tr className="border-b border-zinc-800 hover:bg-zinc-900/50 transition-colors">
      <td className="px-3 py-2 align-middle max-w-[120px]">
        <Link
          href={`/project/${encodeURIComponent(run.projectId)}`}
          className="text-xs text-zinc-400 hover:text-zinc-200 truncate block"
          aria-label={`Go to project ${run.projectName}`}
        >
          {run.projectName}
        </Link>
      </td>
      <td className="px-3 py-2 align-middle">
        <CopyableRunId id={run.id} />
      </td>
      <td className="px-3 py-2 align-middle">
        <StatusPill status={run.status} />
      </td>
      <td className="px-3 py-2 align-middle max-w-xs">
        <Link
          href={`/runs/${encodeURIComponent(run.id)}`}
          className="text-xs text-zinc-300 hover:text-zinc-100 truncate block"
        >
          {run.goal}
        </Link>
      </td>
      <td className="px-3 py-2 align-middle text-xs text-zinc-500 whitespace-nowrap">
        {phaseLabel(run.currentPhase) || "–"}
      </td>
      <td className="px-3 py-2 align-middle text-xs text-zinc-500 whitespace-nowrap">
        {formatDate(run.startedAt) || "–"}
      </td>
      <td className="px-3 py-2 align-middle text-xs text-zinc-500 font-mono tabular-nums whitespace-nowrap">
        {run.costUsd == null ? "Unknown" : formatCost(run.costUsd)}
      </td>
    </tr>
  );
}

// ─── Main export ──────────────────────────────────────────────────────────────

export function RunListHub({ runs }: RunListHubProps) {
  if (runs.length === 0) {
    return (
      <div
        className="bg-zinc-900 border border-zinc-800 rounded-sm px-4 py-10 text-center"
        data-testid="run-list-hub-empty"
      >
        <p className="text-sm text-zinc-500">
          Start a mission from any project to see it here.
        </p>
        <p className="text-xs text-zinc-600 mt-1">
          Go to a project&apos;s{" "}
          <span className="text-zinc-400">Orchestrate</span> tab to begin.
        </p>
      </div>
    );
  }

  return (
    <div
      className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden"
      data-testid="run-list-hub"
    >
      <div className="px-3 py-2 border-b border-zinc-800">
        <h2 className="text-xs font-medium text-zinc-400 uppercase tracking-wider">
          Recent missions — all projects
        </h2>
      </div>
      <div className="overflow-x-auto">
        <table
          className="w-full text-left"
          role="grid"
          aria-label="Missions across all projects"
        >
          <thead>
            <tr className="border-b border-zinc-800">
              <th className="px-3 py-2 text-xs font-medium text-zinc-500 uppercase tracking-wide">
                Project
              </th>
              <th className="px-3 py-2 text-xs font-medium text-zinc-500 uppercase tracking-wide">
                Mission ID
              </th>
              <th className="px-3 py-2 text-xs font-medium text-zinc-500 uppercase tracking-wide">
                Status
              </th>
              <th className="px-3 py-2 text-xs font-medium text-zinc-500 uppercase tracking-wide">
                Goal
              </th>
              <th className="px-3 py-2 text-xs font-medium text-zinc-500 uppercase tracking-wide">
                Phase
              </th>
              <th className="px-3 py-2 text-xs font-medium text-zinc-500 uppercase tracking-wide">
                Started
              </th>
              <th className="px-3 py-2 text-xs font-medium text-zinc-500 uppercase tracking-wide">
                Cost
              </th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <HubRunRow key={run.id} run={run} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
