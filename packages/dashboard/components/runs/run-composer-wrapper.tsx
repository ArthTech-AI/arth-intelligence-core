/**
 * run-composer-wrapper.tsx — Server wrapper for RunComposer.
 *
 * Fetches git state + latest session server-side and passes them to the
 * client RunComposer for the onboard-style status banner (Add 2).
 * On run created → navigates to /runs/:runId.
 */

"use client";

import { useRouter } from "next/navigation";
import { RunComposer } from "./run-composer";
import type { ActiveRunInfo, ComposerLatestSession } from "./run-composer";
import type { GitState } from "@arth/engine";

interface RunComposerWrapperProps {
  projectId: string;
  projectName?: string;
  activeRun?: ActiveRunInfo | null;
  /** Add 2: pre-fetched server-side git state */
  gitState?: GitState | null;
  /** Add 2: pre-fetched latest session for status banner */
  latestSession?: ComposerLatestSession | null;
}

export function RunComposerWrapper({
  projectId,
  projectName,
  activeRun,
  gitState,
  latestSession,
}: RunComposerWrapperProps) {
  const router = useRouter();

  function handleRunCreated(runId: string) {
    router.push(`/runs/${encodeURIComponent(runId)}`);
  }

  return (
    <RunComposer
      projectId={projectId}
      projectName={projectName}
      activeRun={activeRun}
      gitState={gitState}
      latestSession={latestSession}
      onRunCreated={handleRunCreated}
    />
  );
}
