/**
 * run-detail.tsx — Wires all run-tab components for a single run view.
 *
 * Visibility matrix per runs.status:
 * - queued/planning:      phase-progress (pending), narration-stream, control-bar
 * - running:              phase-progress, narration-stream, control-bar, ask-arth-panel
 * - paused:               phase-progress, narration-stream, control-bar
 * - awaiting_user:        narration-stream, ask-user-card (blocking), control-bar
 * - awaiting_gate:        narration-stream, gate card (plan-gate or ship-gate or redteam-gate), control-bar
 * - completed/failed/cancelled: phase-progress (readonly), run-summary
 *
 * DS-3:  auto-scroll wired via useRunStream.lastBlockingEvent (dispatched as DOM event).
 * DS-13: ask-arth-panel shown during active/paused runs.
 * DS-14: amend-plan-editor triggered from ask-arth-panel propose_amendment accept.
 */

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRunStream } from "@/lib/use-run-stream";
import { PhaseProgress } from "./phase-progress";
import { NarrationStream } from "./narration-stream";
import { StoryStream } from "./story-stream";
import { AskUserCard } from "./ask-user-card";
import { PlanGate } from "./plan-gate";
import { ShipGate } from "./ship-gate";
import { RedTeamGate } from "./redteam-gate";
import { ControlBar } from "./control-bar";
import { AskArthPanel } from "./ask-arth-panel";
import { AmendPlanEditor } from "./amend-plan-editor";
import { ExtraCheckMenu } from "./extra-check-menu";
import { RunSummary } from "./run-summary";
import { MissingInputCard } from "./missing-input-card";
import { ACTIVE_STATUSES_CLIENT } from "@/lib/run-statuses.client";
import type { RunStatus, RunPhaseStatus, DbPhase } from "./run-tokens";
import type { ShipSummary } from "./ship-gate";
import type { RedTeamFinding } from "./redteam-gate";
import type { PhaseFlagRegistry } from "./flag-picker";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface RunDetailPhase {
  id: string;
  phase: string;
  phaseIdx: number;
  status: RunPhaseStatus;
  gateType?: string | null;
  gateState?: string | null;
  sessionId?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  costUsd?: number | null;
  summary?: string | null;
}

export interface RunDetailQuestion {
  id: string;
  question: string;
  choices?: Array<{ value: string; label?: string }> | null;
  defaultChoice?: string | null;
  status: "open" | "answered" | "expired" | "superseded";
  answer?: string | null;
}

export interface RunDetailData {
  id: string;
  projectId: string;
  goal: string;
  status: RunStatus;
  currentPhaseId?: string | null;
  shipGateConfirmed?: boolean;
  shipGateLockedAt?: string | null;
  costUsd: number | null;
  startedAt?: string | null;
  endedAt?: string | null;
  options?: Record<string, unknown>;
}

export interface RunDetailProps {
  initialRun: RunDetailData;
  initialPhases: RunDetailPhase[];
  initialQuestions: RunDetailQuestion[];
  initialNarration?: Array<{
    id: string;
    kind: string;
    payload: Record<string, unknown>;
    seq: number;
    createdAt: string;
  }>;
  shipSummary?: ShipSummary | null;
  redTeamFindings?: RedTeamFinding[];
  planMarkdown?: string | null;
  /** Flag registry for per-phase flag controls (US-7 / FlagPicker). HIGH #6. */
  flagRegistry?: PhaseFlagRegistry[];
  /** Distinct phase names present in the plan (EC-J filter for FlagPicker). HIGH #6. */
  presentPhases?: DbPhase[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const TERMINAL_STATUSES = new Set<RunStatus>(["completed", "failed", "cancelled"]);

/**
 * EC-12: Phase dependency map.
 * Keys: a phase that is running. Values: phases whose output it requires.
 * Client-side derivation when metadata.missing_input_from is not set.
 */
const PHASE_DEPENDENCIES: Partial<Record<string, string[]>> = {
  implement: ["planning"],
  qa: ["implement"],
  review_pr: ["implement", "qa"],
  ship: ["review_pr"],
};

/**
 * EC-12: Detect whether the current phase has a missing upstream dependency.
 * Returns the name of the first skipped upstream phase, or null if none.
 *
 * Client-side derivation. MUST stay aligned with engine/runs/runner.ts:_checkSkipDependencies.
 * If you change phases, update both.
 *
 * @param runOptions - run.options to check for intentional QA skip (EC-4).
 *   When run.options.qa_skipped === true, suppress false-positive missing-input
 *   for qa → downstream phases (user explicitly chose to continue past QA failure).
 */
function detectMissingInput(
  currentPhase: RunDetailPhase | undefined,
  allPhases: RunDetailPhase[],
  runOptions?: Record<string, unknown>
): string | null {
  if (!currentPhase || currentPhase.status !== "running") return null;
  // Client-side derivation: check if any declared dependency phase was skipped
  const deps = PHASE_DEPENDENCIES[currentPhase.phase] ?? [];
  for (const dep of deps) {
    const depPhase = allPhases.find((p) => p.phase === dep);
    if (depPhase?.status === "skipped") {
      // EC-4: suppress false positive when user intentionally skipped QA via
      // "Continue past QA failure" — qa_skipped=true means the skip was deliberate.
      if (dep === "qa" && runOptions?.["qa_skipped"] === true) continue;
      return dep;
    }
  }
  return null;
}

// ─── Main component ───────────────────────────────────────────────────────────

export function RunDetail({
  initialRun,
  initialPhases,
  initialQuestions,
  initialNarration = [],
  shipSummary,
  redTeamFindings = [],
  planMarkdown,
  flagRegistry = [],
  presentPhases = [],
}: RunDetailProps) {
  const [phases, setPhases] = useState<RunDetailPhase[]>(initialPhases);
  const [questions, setQuestions] = useState<RunDetailQuestion[]>(initialQuestions);
  const [narrationRows, setNarrationRows] = useState(initialNarration);
  // #91: story events — new event kinds for the terminal-style story stream
  const [storyEvents, setStoryEvents] = useState<import("@arth/engine").RunEvent[]>([]);
  const [run, setRun] = useState(initialRun);
  const [narratorText, setNarratorText] = useState<string | null>(null);
  const [narratorUnavailable, setNarratorUnavailable] = useState(false);
  const [showAskArth, setShowAskArth] = useState(false);
  const [showAmendEditor, setShowAmendEditor] = useState(false);
  const [amendInitialContent, setAmendInitialContent] = useState(planMarkdown ?? "");
  const [shipFailureMessage, setShipFailureMessage] = useState<string | null>(null);
  // A11y: assertive live region for important status transitions (WCAG 2.1 AA)
  const [statusAnnouncement, setStatusAnnouncement] = useState<string | null>(null);
  const prevStatusRef = useRef<string>(initialRun.status);

  const isTerminal = TERMINAL_STATUSES.has(run.status);
  const isActive = ([...ACTIVE_STATUSES_CLIENT] as string[]).includes(run.status);
  const shipGateLocked = Boolean(run.shipGateLockedAt);

  // Browser tab title (DS-9)
  useEffect(() => {
    if (narratorText) {
      const phase = phases.find((p) => p.id === run.currentPhaseId);
      const phaseLabel = phase?.phase ?? "running";
      document.title = `${run.goal.slice(0, 30)} · ${phaseLabel} — Arth`;
    }
    return () => {
      document.title = "Arth Dashboard";
    };
  }, [narratorText, run.goal, run.currentPhaseId, phases]);

  // A11y: announce important status transitions to screen readers (assertive live region)
  useEffect(() => {
    const prev = prevStatusRef.current;
    const curr = run.status;
    if (prev === curr) return;
    prevStatusRef.current = curr;
    const messages: Partial<Record<string, string>> = {
      awaiting_user: "Question awaiting your answer",
      awaiting_gate: (() => {
        const gate = phases.find((p) => p.status === "awaiting_gate");
        if (gate?.gateType === "plan_approval") return "Plan ready for approval";
        if (gate?.gateType === "ship_confirmation") return "Ship gate confirmation needed";
        return "Gate confirmation needed";
      })(),
      completed: "Mission completed",
      failed: "Mission failed",
      cancelled: "Mission cancelled",
    };
    const msg = messages[curr];
    if (msg) {
      setStatusAnnouncement(msg);
      const id = setTimeout(() => setStatusAnnouncement(null), 5000);
      return () => clearTimeout(id);
    }
  }, [run.status, phases]);

  // Process SSE events
  const handleEvent = useCallback((event: { type: string; [key: string]: unknown }) => {
    if (event.type === "run.narration") {
      const row = event as unknown as {
        type: string;
        id?: string;
        kind?: string;
        payload?: Record<string, unknown>;
        seq?: number;
        createdAt?: string;
      };
      if (row.kind === "narrator") {
        const payload = row.payload ?? {};
        const text = String(payload["message"] ?? payload["text"] ?? "");
        if (text) {
          setNarratorText(text);
          // #88: successful narration clears the unavailable indicator
          setNarratorUnavailable(false);
        }
      }
      if (row.kind === "resync_marker") {
        window.dispatchEvent(new CustomEvent("arth:run:resync"));
        return;
      }
      if (row.id && row.kind && row.payload && row.seq !== undefined && row.createdAt) {
        setNarrationRows((prev) => {
          if (prev.find((r) => r.id === row.id)) return prev;
          return [...prev, {
            id: row.id as string,
            kind: row.kind as string,
            payload: row.payload as Record<string, unknown>,
            seq: row.seq as number,
            createdAt: row.createdAt as string,
          }];
        });
      }
    }
    if (event.type === "run.phase.started" || event.type === "run.phase.ended") {
      // Phase list updates also come via REST refetch on resync — see below.
    }
    // HIGH #4 (finding #7): optimistically update phase gate state on run.gate.requested
    // so the gate renders immediately without waiting for the next resync/REST refetch.
    if (event.type === "run.gate.requested") {
      const gateEvent = event as unknown as { phaseId?: string; gateType?: string };
      if (gateEvent.phaseId && gateEvent.gateType) {
        setPhases((prev) =>
          prev.map((p) =>
            p.id === gateEvent.phaseId
              ? { ...p, status: "awaiting_gate" as import("./run-tokens").RunPhaseStatus, gateType: gateEvent.gateType, gateState: "requested" }
              : p
          )
        );
      }
    }
    if (event.type === "run.question.opened") {
      const q = event as unknown as RunDetailQuestion & { type: string };
      // DB / SSE may emit choices as string[] OR [{value,label}]; normalize.
      const normChoices: Array<{ value: string; label?: string }> | null =
        Array.isArray(q.choices) && q.choices.length > 0
          ? q.choices.map((c) => {
              if (typeof c === "string") return { value: c, label: c };
              if (c && typeof c === "object" && "value" in c) {
                const obj = c as { value: string; label?: string };
                return { value: obj.value, label: obj.label ?? obj.value };
              }
              return { value: String(c), label: String(c) };
            })
          : null;
      setQuestions((prev) => {
        if (prev.find((qu) => qu.id === q.id)) return prev;
        return [...prev, { id: q.id, question: q.question, choices: normChoices, defaultChoice: q.defaultChoice, status: "open" }];
      });
    }
    if (event.type === "run.question.answered") {
      const qid = event["questionId"] as string;
      setQuestions((prev) => prev.map((q) => q.id === qid ? { ...q, status: "answered" } : q));
    }
    if (event.type === "run.terminal") {
      const s = event["status"] as RunStatus | undefined;
      if (s) setRun((r) => ({ ...r, status: s }));
      const failMsg = event["failureMessage"] as string | undefined;
      if (failMsg) setShipFailureMessage(failMsg);
    }
    // #88: narrator_unavailable → show indicator; narrator success already clears it above
    if (event.type === "run.narration" && event["kind"] === "narrator_unavailable") {
      setNarratorUnavailable(true);
    }
    // #91: story events — accumulate for StoryStream
    const STORY_EVENT_TYPES = new Set([
      "run.assistant.text",
      "run.assistant.tool_use",
      "run.assistant.tool_result",
      "run.agent.spawned",
      "run.phase.report",
      // Also capture question events so aggregate() can build question items
      "run.question.opened",
      "run.question.answered",
      // Capture narration events for phase-level fallback rendering in StoryStream
      "run.narration",
    ]);
    if (STORY_EVENT_TYPES.has(event.type)) {
      setStoryEvents((prev) => {
        // Dedup by seq (monotonic per run — seq is unique within a run)
        if (prev.find((e) => e.seq === event.seq && e.type === event.type)) return prev;
        const next = [...prev, event as unknown as import("@arth/engine").RunEvent];
        return next.length > 2000 ? next.slice(next.length - 2000) : next;
      });
    }
  }, []);

  const { isConnected, reconnect, runState } = useRunStream({
    runId: isActive ? run.id : null,
    onEvent: handleEvent,
  });

  // Sync runState on resync (ATTACK-4 contract)
  useEffect(() => {
    if (!runState) return;
    if (runState.run) {
      const s = runState.run["status"] as RunStatus | undefined;
      // Also merge options: flags written mid-run (e.g. qa_skipped after an
      // EC-4 continue) must reach the ship-gate badge without a manual reload.
      const opts = runState.run["options"] as Record<string, unknown> | undefined;
      setRun((r) => ({
        ...r,
        ...(s ? { status: s } : {}),
        ...(opts ? { options: opts } : {}),
      }));
    }
    if (runState.phases) {
      setPhases(runState.phases as unknown as RunDetailPhase[]);
    }
    if (runState.openQuestions) {
      setQuestions(runState.openQuestions as unknown as RunDetailQuestion[]);
    }
  }, [runState]);

  // EC-12: detect missing-input from skipped upstream phase
  const currentPhase = phases.find((p) => p.id === run.currentPhaseId);
  const missingInputFrom = detectMissingInput(currentPhase, phases, run.options);

  // Find the current active gate phase
  const gatePhase = phases.find((p) => p.status === "awaiting_gate");
  const planGatePhase = gatePhase?.gateType === "plan_approval" ? gatePhase : null;
  const shipGatePhase = gatePhase?.gateType === "ship_confirmation" ? gatePhase : null;
  const redTeamGatePhase = gatePhase?.gateType === "redteam_verdict" ? gatePhase : null;
  // Defensively hide the question card when the run is in a terminal state.
  // The cancel/fail/complete paths now close open questions in the DB, but a
  // stale row from an older run could still match status='open' — so the UI
  // also gates on isTerminal.
  const openQuestion = isTerminal
    ? undefined
    : questions.find((q) => q.status === "open");

  // Phases as PhaseArtifact for RunSummary
  const phaseArtifacts = useMemo(() => phases.map((p) => ({
    phaseId: p.id,
    phase: p.phase,
    sessionId: p.sessionId,
    costUsd: p.costUsd ?? null,
    startedAt: p.startedAt,
    endedAt: p.endedAt,
    status: p.status,
  })), [phases]);

  // Replan handler — preserves the original goal as the default direction.
  // Hardcoded "same" was a bug: it landed as the new run's goal verbatim.
  function handleReplan() {
    const newDirection = window.prompt(
      "Replan with a new direction (or keep current goal). This cancels the current mission and starts a new planning pass.",
      run.goal,
    );
    if (newDirection === null) return; // user cancelled
    const trimmed = newDirection.trim();
    if (!trimmed) {
      window.alert("Replan cancelled — direction cannot be empty.");
      return;
    }
    fetch(`/api/runs/${encodeURIComponent(run.id)}/replan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ direction: trimmed }),
    })
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          window.alert(`Replan failed: ${body.error ?? `HTTP ${res.status}`}`);
          return;
        }
        const body = (await res.json()) as { runId?: string };
        if (body.runId) {
          window.location.href = `/runs/${encodeURIComponent(body.runId)}`;
        }
      })
      .catch(() => window.alert("Replan request failed (network error)."));
  }

  // Skip handler — skips the NEXT pending phase, not the active one.
  // The skip-phase API rejects active phases (they've already started).
  function handleSkip() {
    // Find the next phase whose status is pending (not started, not skipped).
    const sorted = [...phases].sort((a, b) => a.phaseIdx - b.phaseIdx);
    const nextPending = sorted.find((p) => p.status === "pending");
    if (!nextPending) {
      window.alert("Nothing to skip — no pending phases ahead.");
      return;
    }
    if (!window.confirm(`Skip phase "${nextPending.phase}"?`)) return;
    fetch(`/api/runs/${encodeURIComponent(run.id)}/skip-phase`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phaseId: nextPending.id }),
    })
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          window.alert(`Skip failed: ${body.error ?? `HTTP ${res.status}`}`);
        }
      })
      .catch(() => window.alert("Skip request failed (network error)."));
  }

  return (
    <div className="space-y-4" data-testid="run-detail">
      {/* A11y: hidden assertive live region for status transitions (WCAG 2.1 AA) */}
      <span
        aria-live="assertive"
        aria-atomic="true"
        className="sr-only"
        data-testid="run-status-announcer"
      >
        {statusAnnouncement ?? ""}
      </span>
      {/* Connection status / reconnect banner */}
      {isActive && !isConnected && (
        <div className="flex items-center gap-2 px-3 py-1.5 bg-zinc-900 border border-zinc-700 rounded-sm text-xs text-zinc-400">
          <span>Stream disconnected</span>
          <button
            type="button"
            onClick={reconnect}
            className="text-indigo-400 hover:text-indigo-300 underline ml-2"
          >
            Reconnect
          </button>
        </div>
      )}

      {/* Goal header */}
      <div className="space-y-1">
        <p className="text-xs text-zinc-500 uppercase tracking-wide font-medium">Goal</p>
        <p className="text-sm text-zinc-200 leading-relaxed">{run.goal}</p>
      </div>

      {/* Phase progress rail */}
      <PhaseProgress
        phases={phases}
        currentPhaseId={run.currentPhaseId}
      />

      {/* Active run controls */}
      {isActive && (
        <ControlBar
          runId={run.id}
          runStatus={run.status}
          shipGateLocked={shipGateLocked}
          onReplan={handleReplan}
          onSkip={handleSkip}
        />
      )}

      {/* Narration stream */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-sm overflow-hidden">
        <div className="flex items-center justify-between px-3 py-2 border-b border-zinc-800">
          <span className="text-xs font-medium text-zinc-400 uppercase tracking-wide">Activity</span>
          {isActive && (
            <div className="flex items-center gap-2">
              {/* Extra check menu on current phase */}
              {run.currentPhaseId && (
                <ExtraCheckMenu
                  runId={run.id}
                  phaseId={run.currentPhaseId}
                  disabled={!isActive}
                />
              )}
              {/* Amend plan editor trigger */}
              <button
                type="button"
                onClick={() => { setAmendInitialContent(planMarkdown ?? ""); setShowAmendEditor(true); }}
                className="text-xs text-zinc-500 hover:text-zinc-300 px-2 py-1 rounded-sm border border-zinc-700 hover:border-zinc-600 transition-colors focus-visible:outline focus-visible:outline-indigo-500"
              >
                Amend plan
              </button>
              {/* Ask Arth toggle */}
              <button
                type="button"
                onClick={() => setShowAskArth((v) => !v)}
                className="text-xs text-zinc-500 hover:text-zinc-300 px-2 py-1 rounded-sm border border-zinc-700 hover:border-zinc-600 transition-colors focus-visible:outline focus-visible:outline-indigo-500"
                aria-label="Open Ask Arth panel"
              >
                Ask Arth
              </button>
            </div>
          )}
        </div>

        <div className="p-3">
          {/* EC-12: Missing input card — renders when current phase depends on a skipped phase */}
          {isActive && missingInputFrom && currentPhase && (
            <div className="mb-4">
              <MissingInputCard
                runId={run.id}
                phaseId={currentPhase.id}
                phaseName={currentPhase.phase}
                missingFromPhase={missingInputFrom}
              />
            </div>
          )}

          {/* Inline question card — renders BEFORE stream (ATTACK-4 / EC-C) */}
          {openQuestion && (
            <div className="mb-4">
              <AskUserCard
                runId={run.id}
                questionId={openQuestion.id}
                question={openQuestion.question}
                choices={openQuestion.choices}
                defaultChoice={openQuestion.defaultChoice}
              />
            </div>
          )}

          {/* Plan gate — HIGH #6: flagRegistry + presentPhases wired for FlagPicker (US-7) */}
          {planGatePhase && (
            <div className="mb-4">
              <PlanGate
                runId={run.id}
                phaseId={planGatePhase.id}
                planSummary={planGatePhase.summary}
                approved={planGatePhase.gateState === "approved"}
                rejected={planGatePhase.gateState === "rejected"}
                flagRegistry={flagRegistry}
                presentPhases={presentPhases}
              />
            </div>
          )}

          {/* Ship gate */}
          {shipGatePhase && (
            <div className="mb-4">
              <ShipGate
                runId={run.id}
                phaseId={shipGatePhase.id}
                shipSummary={shipSummary}
                bypassPermissions={Boolean(run.options?.["bypass_permissions"])}
                shipGateLocked={shipGateLocked}
                alreadyConfirmed={Boolean(run.shipGateConfirmed)}
                failureMessage={shipFailureMessage}
                qaSkipped={Boolean(run.options?.["qa_skipped"])}
              />
            </div>
          )}

          {/* Red-team gate — HIGH #6: uses redTeamGatePhase for accurate phaseId */}
          {redTeamGatePhase && (
            <div className="mb-4">
              <RedTeamGate
                runId={run.id}
                phaseId={redTeamGatePhase.id}
                findings={redTeamFindings}
              />
            </div>
          )}

          {/* #91: Story stream — terminal-style live story per phase.
               Falls back to NarrationStream for runs with no story events
               (pre-#91 runs, or during the transition window). */}
          {storyEvents.length > 0 || phases.length > 0 ? (
            <StoryStream
              phases={phases}
              events={storyEvents}
              currentPhaseId={run.currentPhaseId}
              runStatus={run.status}
              runId={run.id}
            />
          ) : (
            <NarrationStream
              rows={narrationRows}
              narratorText={narratorText}
              narratorUnavailable={narratorUnavailable}
            />
          )}
        </div>
      </div>

      {/* Ask Arth side panel */}
      {showAskArth && (
        <div className="border border-zinc-800 rounded-sm overflow-hidden" style={{ height: "400px" }}>
          <AskArthPanel
            runId={run.id}
            onAmendProposed={(_diff, _summary) => {
              setAmendInitialContent(planMarkdown ?? "");
              setShowAmendEditor(true);
              // The panel passes the diff; editor pre-fills with current plan
            }}
          />
        </div>
      )}

      {/* Terminal state summary */}
      {isTerminal && (
        <RunSummary
          runId={run.id}
          goal={run.goal}
          status={run.status}
          startedAt={run.startedAt}
          endedAt={run.endedAt}
          costUsd={run.costUsd}
          phases={phaseArtifacts}
          projectId={run.projectId}
        />
      )}

      {/* Amend plan editor (DS-14) */}
      <AmendPlanEditor
        runId={run.id}
        currentPlan={amendInitialContent}
        open={showAmendEditor}
        onClose={() => setShowAmendEditor(false)}
      />
    </div>
  );
}
