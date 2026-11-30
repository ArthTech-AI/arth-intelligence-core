/**
 * /runs/new — "Start a new run" entry point.
 *
 * FLAG-OFF (ARTH_ORCHESTRATE_ENABLED unset): this page 404s — the sidebar "New Run"
 * button is also hidden, so users never reach it. The flag-off default surface is
 * byte-for-byte today's main (Hub, sessions, traces, DAG, Story).
 *
 * FLAG-ON + CLOUD-ON: redirects to /cloud/new which is the unified pick-a-project →
 * Calibrate / Planning flow (issue #11). Keeping both URLs valid so any bookmarks /
 * sidebar links continue to work.
 *
 * FLAG-ON + CLOUD-OFF (always the case in the core edition): shows the legacy RunStarter (local feature-build flow) as
 * before, since there is no cloud alternative to redirect to.
 */

import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getProjectsForPicker } from "@/lib/queries";
import { RunStarter } from "@/components/runs/run-starter";
import { orchestrateUiEnabled } from "@/lib/orchestrate-flag";
import { cloudRunsEnabled } from "@arth/ee-slots";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function NewRunPage() {
  if (!orchestrateUiEnabled()) notFound();

  // When cloud is fully enabled, the unified flow lives at /cloud/new.
  // Redirect so there's one canonical place for new runs (#11).
  if (cloudRunsEnabled()) {
    redirect("/cloud/new");
  }

  // Fallback: cloud off but orchestrate on — show the legacy local RunStarter.
  const projects = await getProjectsForPicker();

  return (
    <div className="p-6 space-y-6 animate-enter max-w-3xl">
      {/* Breadcrumb + header */}
      <div>
        <div className="flex items-center gap-2 mb-2">
          <Link
            href="/"
            className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            Orchestrator
          </Link>
          <span className="text-xs text-zinc-700">/</span>
          <Link
            href="/runs"
            className="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
          >
            Missions
          </Link>
          <span className="text-xs text-zinc-700">/</span>
          <span className="text-xs text-zinc-400">New</span>
        </div>
        <h1 className="text-xl font-semibold text-zinc-100">Start a new mission</h1>
        <p className="text-xs text-zinc-500 mt-1">
          Pick a project, describe the feature you want to build, and Arth drives
          the planning → implement → qa → review → ship chain via Claude Code.
          Feature builds only for now — fix / review / calibrate intents are coming.
        </p>
      </div>

      <RunStarter projects={projects} />

      <div className="text-xs text-zinc-600">
        <Link
          href="/runs"
          className="hover:text-zinc-400 transition-colors"
        >
          ← View mission history
        </Link>
      </div>
    </div>
  );
}
