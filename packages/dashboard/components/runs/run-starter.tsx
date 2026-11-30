/**
 * RunStarter — hub-level "start a new run" card for /runs.
 *
 * Project picker + goal input + Start button. Submits to
 * /api/projects/:id/runs and redirects to /runs/:runId on success.
 *
 * Sits at top of /runs page so users have a clear path to action.
 * Falls back gracefully when no projects exist.
 */

"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";

export interface RunStarterProject {
  id: string;
  name: string;
  path: string;
}

interface RunStarterProps {
  projects: RunStarterProject[];
}

function generateIdempotencyKey(): string {
  return `compose-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function RunStarter({ projects }: RunStarterProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [projectId, setProjectId] = useState<string>(projects[0]?.id ?? "");
  const [goal, setGoal] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Set when the optional Claude Agent SDK is missing: the ONE command that installs it.
  const [installCmd, setInstallCmd] = useState<string | null>(null);

  const trimmed = goal.trim();
  const canSubmit = !!projectId && trimmed.length > 0 && !isPending;
  const selectedProject = projects.find((p) => p.id === projectId) ?? null;

  // ── Empty-state: no projects at all ──────────────────────────────────────
  if (projects.length === 0) {
    return (
      <div
        className="bg-zinc-900 border border-zinc-800 rounded-sm p-6 space-y-3"
        data-testid="run-starter-empty"
      >
        <p className="text-sm font-medium text-zinc-200">No projects registered yet</p>
        <p className="text-xs text-zinc-500 leading-relaxed">
          Arth needs to know which codebase to operate on before starting a mission. Open the{" "}
          <Link href="/" className="text-indigo-400 hover:text-indigo-300">
            Hub
          </Link>{" "}
          to register a project, or run a Claude Code session with{" "}
          <code className="font-mono text-indigo-400">
            OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4319
          </code>{" "}
          to auto-register.
        </p>
      </div>
    );
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canSubmit) return;
    setError(null);
    setInstallCmd(null);

    const idempotencyKey = generateIdempotencyKey();
    startTransition(async () => {
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/runs`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify({ goal: trimmed }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          if (body?.code === "claude_agent_sdk_missing" && typeof body?.install === "string") {
            setError("This local run needs the Claude Agent SDK, which this image does not include. Install it once, then start the mission again:");
            setInstallCmd(body.install);
            return;
          }
          setError(body?.error ?? `Failed to start mission (${res.status})`);
          return;
        }
        const body = (await res.json()) as { runId?: string };
        if (!body.runId) {
          setError("Run created but no runId returned");
          return;
        }
        router.push(`/runs/${body.runId}`);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Network error starting mission");
      }
    });
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden"
      data-testid="run-starter"
    >
      <div className="p-4 space-y-3">
        <div className="flex items-center gap-2 mb-1">
          <span className="inline-flex h-1.5 w-1.5 rounded-full bg-indigo-400" />
          <p className="text-xs font-semibold text-zinc-300 uppercase tracking-widest">
            Start a new mission
          </p>
        </div>

        {/* Project picker */}
        <div className="space-y-1">
          <label
            htmlFor="run-starter-project"
            className="text-[10px] uppercase tracking-widest text-zinc-500 font-mono"
          >
            Project
          </label>
          <select
            id="run-starter-project"
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
            disabled={isPending}
            className="w-full bg-zinc-950 border border-zinc-700 text-zinc-200 text-sm rounded-sm px-3 py-2 focus:outline-none focus:border-indigo-500 disabled:opacity-50"
            data-testid="run-starter-project"
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} — {p.path}
              </option>
            ))}
          </select>
        </div>

        {/* Goal */}
        <div className="space-y-1">
          <label
            htmlFor="run-starter-goal"
            className="text-[10px] uppercase tracking-widest text-zinc-500 font-mono"
          >
            Goal
          </label>
          <textarea
            id="run-starter-goal"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="Describe the feature you want Arth to build."
            disabled={isPending}
            rows={2}
            className="w-full bg-zinc-950 border border-zinc-700 text-zinc-200 text-sm rounded-sm px-3 py-2 focus:outline-none focus:border-indigo-500 disabled:opacity-50 resize-y placeholder:text-zinc-600"
            data-testid="run-starter-goal"
          />
        </div>

        {error && (
          <p className="text-xs text-red-400" role="alert">
            {error}
          </p>
        )}
        {installCmd && (
          <pre
            className="text-xs font-mono bg-zinc-950 border border-zinc-700 text-zinc-200 rounded-sm px-3 py-2 overflow-x-auto select-all"
            data-testid="run-starter-install-command"
          >
            {installCmd}
          </pre>
        )}

        <div className="flex items-center justify-between gap-2 pt-1">
          <p className="text-[10px] text-zinc-600 font-mono">
            {selectedProject ? (
              <>chain: planning → implement → qa → review-pr → ship</>
            ) : (
              <>pick a project to begin</>
            )}
          </p>
          <button
            type="submit"
            disabled={!canSubmit}
            className="px-3 py-1.5 rounded-sm text-xs font-medium border bg-indigo-600 border-indigo-500 text-white hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            data-testid="run-starter-start"
          >
            {isPending ? "Starting…" : "Start mission →"}
          </button>
        </div>
      </div>
    </form>
  );
}
