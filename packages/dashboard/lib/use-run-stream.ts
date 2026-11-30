/**
 * use-run-stream.ts — SSE hook for the orchestrate-tab run stream.
 *
 * Subscribes to /api/stream/runs/:runId — a Next.js Route Handler served
 * IN-PROCESS by the dashboard (same process as RunRunner + RunEventBus).
 * This is the canonical consumer path: same process = same getRunEventBus()
 * singleton = events published by the runner reach clients without any
 * cross-process transport.
 *
 * See: packages/dashboard/app/api/stream/runs/[runId]/route.ts
 *
 * Handles:
 *   - Typed RunEvent delivery via EventSource
 *   - ATTACK-4 reconnect contract (DS-3):
 *       On `resync` event: (1) fetch GET /api/runs/:id for full state,
 *       (2) render openQuestions BEFORE resuming stream,
 *       (3) reconnect with Last-Event-Id header for dedup.
 *   - Auto-scroll on run.question.opened / run.gate.requested (DS-3)
 *   - Page-open behavior: when run is awaiting_user/awaiting_gate, scroll
 *     to and visually pulse the blocking element.
 *   - Exponential backoff reconnect (cap 30s), visibility-aware pause.
 *
 * NEXT_PUBLIC_ENGINE_URL: optional override for explicit deployments where
 * the engine SSE handler (port 4319) is the desired target instead. Empty
 * string (default) means same-origin → dashboard in-process handler.
 *
 * Returns: { events, runState, isConnected, reconnect }
 */

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { engineAuthHeaders } from "./engine-auth";

// ─── Engine base URL ──────────────────────────────────────────────────────────

function engineBase(): string {
  // SSE endpoint is now served in-process by the Next.js dashboard.
  // Default: empty string = same-origin → /api/stream/runs/:id on the dashboard host.
  // NEXT_PUBLIC_ENGINE_URL overrides for deployments that route to the standalone
  // engine SSE handler (port 4319) instead.
  if (typeof window !== "undefined") {
    const override = (window as unknown as Record<string, unknown>)["__ARTH_ENGINE_URL__"];
    if (typeof override === "string") return override;
  }
  return process.env["NEXT_PUBLIC_ENGINE_URL"] ?? "";
}

// ─── Types ────────────────────────────────────────────────────────────────────

export type RunStreamStatus = "idle" | "connecting" | "open" | "fallback";

export interface RunEvent {
  type: string;
  runId: string;
  seq: number;
  at: string;
  [key: string]: unknown;
}

export interface RunState {
  run: Record<string, unknown> | null;
  phases: Record<string, unknown>[];
  openQuestions: Record<string, unknown>[];
  lastNarration: Record<string, unknown> | null;
}

interface UseRunStreamOpts {
  /**
   * Run ID to subscribe to. Pass null to disable the stream.
   */
  runId: string | null;
  /**
   * Called once per event batch (rAF-batched).
   * Receives the latest RunEvent that triggered the flush.
   */
  onEvent?: (event: RunEvent) => void;
  /**
   * Override the SSE URL builder (tests).
   * Default: {engineBase}/api/stream/runs/:runId
   */
  streamUrl?: (runId: string) => string;
  /**
   * Override the REST state URL builder (tests).
   * Default: /api/runs/:runId (Next.js proxy)
   */
  stateUrl?: (runId: string) => string;
  /**
   * Override EventSource constructor (tests inject a mock).
   */
  eventSourceCtor?: typeof EventSource;
}

interface UseRunStreamResult {
  /** All events received since mount (bounded to last 500). */
  events: RunEvent[];
  /** Latest fetched full run state (updated on resync). */
  runState: RunState | null;
  /** Whether the SSE connection is currently open. */
  isConnected: boolean;
  /** Manual reconnect trigger. */
  reconnect: () => void;
}

const MAX_EVENTS = 500;
const MAX_BACKOFF_MS = 30_000;
const FALLBACK_AFTER_FAILURES = 3;

// Events that trigger auto-scroll and visual pulse (DS-3)
const BLOCKING_EVENT_TYPES = new Set([
  "run.question.opened",
  "run.gate.requested",
]);

// Awaiting states that trigger page-open scroll (DS-3)
const AWAITING_STATUSES = new Set(["awaiting_user", "awaiting_gate"]);

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useRunStream(opts: UseRunStreamOpts): UseRunStreamResult {
  const { runId, onEvent, streamUrl, stateUrl, eventSourceCtor } = opts;

  const [events, setEvents] = useState<RunEvent[]>([]);
  const [runState, setRunState] = useState<RunState | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [reconnectToken, setReconnectToken] = useState(0);

  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  const lastEventIdRef = useRef<string | null>(null);
  const consecutiveFailuresRef = useRef(0);
  const abortedRef = useRef(false);
  const esRef = useRef<EventSource | null>(null);

  const reconnect = useCallback(() => {
    setReconnectToken((t) => t + 1);
  }, []);

  // ─── Full state fetch (on resync) ─────────────────────────────────────────
  // stateUrl and setRunState are captured via refs to avoid adding them
  // to the effect deps array (which would cause spurious reconnects).

  const stateUrlRef = useRef(stateUrl);
  stateUrlRef.current = stateUrl;

  const streamUrlRef = useRef(streamUrl);
  streamUrlRef.current = streamUrl;

  const fetchRunState = useCallback(async (id: string): Promise<void> => {
    const urlFn = stateUrlRef.current;
    const url = urlFn ? urlFn(id) : `/api/runs/${encodeURIComponent(id)}`;
    try {
      const res = await fetch(url, { headers: engineAuthHeaders() });
      if (!res.ok) return;
      const data = (await res.json()) as RunState & {
        run?: Record<string, unknown>;
        openQuestions?: Record<string, unknown>[];
        phases?: Record<string, unknown>[];
        lastNarration?: Record<string, unknown> | null;
      };
      setRunState({
        run: data.run ?? null,
        phases: data.phases ?? [],
        openQuestions: data.openQuestions ?? [],
        lastNarration: data.lastNarration ?? null,
      });

      // DS-3: if run is awaiting user/gate on page open, scroll to the
      // blocking element. A MutationObserver on the element (or a
      // data attribute) in the UI component handles the actual scroll.
      // Here we dispatch a custom DOM event so components can respond.
      if (typeof window !== "undefined" && data.run?.status) {
        const status = data.run.status as string;
        if (AWAITING_STATUSES.has(status)) {
          window.dispatchEvent(new CustomEvent("arth:run:awaiting", { detail: { runId: id, status } }));
        }
      }
    } catch {
      // non-fatal — stream continues
    }
  // fetchRunState reads stateUrl via ref — no external deps needed
  }, []);

  // ─── SSE connection ────────────────────────────────────────────────────────

  useEffect(() => {
    if (!runId) {
      setIsConnected(false);
      return;
    }

    const sid: string = runId;
    abortedRef.current = false;
    consecutiveFailuresRef.current = 0;

    const ESCtor: typeof EventSource =
      eventSourceCtor ??
      (typeof EventSource !== "undefined" ? EventSource : (null as unknown as typeof EventSource));

    if (!ESCtor) {
      setIsConnected(false);
      return;
    }

    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingFrame: number | null = null;
    const pendingEvents: RunEvent[] = [];

    // CRITICAL #1 (ATTACK-4): event buffer for resync window.
    // While a resync is in flight (fetchRunState pending), incoming SSE events
    // are held in this queue rather than being dispatched immediately. After the
    // REST fetch resolves, the queue is drained in arrival order. This ensures
    // openQuestions (from the REST response) are rendered BEFORE any subsequent
    // stream events are processed.
    let pendingResync = false;
    const resyncEventQueue: Array<{ raw: MessageEvent; type: string }> = [];

    // Apply live openQuestions deltas so the interactive question card appears the
    // moment a question opens (and disappears when answered) — without waiting for a
    // resync. run.question.opened/answered carry the full payload, so we can mutate
    // runState.openQuestions directly. (Previously these events only landed in
    // events[]; runState.openQuestions was set ONLY by fetchRunState, so a question
    // opened mid-run never surfaced the card.)
    function applyQuestionDeltas(batch: RunEvent[]) {
      if (!batch.some((e) => e.type === "run.question.opened" || e.type === "run.question.answered")) return;
      setRunState((prev) => {
        const base: RunState = prev ?? { run: null, phases: [], openQuestions: [], lastNarration: null };
        let oq = base.openQuestions;
        let changed = false;
        for (const ev of batch) {
          const qid = (ev["questionId"] ?? ev["id"]) as string | undefined;
          if (!qid) continue;
          if (ev.type === "run.question.opened") {
            if (!oq.some((q) => (q["questionId"] ?? q["id"]) === qid)) {
              oq = [...oq, { questionId: qid, question: ev["question"], choices: ev["choices"] ?? null, defaultChoice: ev["defaultChoice"] ?? null, multiSelect: ev["multiSelect"] ?? null }];
              changed = true;
            }
          } else if (ev.type === "run.question.answered") {
            const next = oq.filter((q) => (q["questionId"] ?? q["id"]) !== qid);
            if (next.length !== oq.length) { oq = next; changed = true; }
          }
        }
        return changed ? { ...base, openQuestions: oq } : (prev ?? base);
      });
    }

    function flushEvents() {
      pendingFrame = null;
      if (pendingEvents.length === 0) return;
      const batch = [...pendingEvents];
      pendingEvents.length = 0;
      // Update React state first so component state is consistent when onEvent callbacks run.
      setEvents((prev) => {
        const next = [...prev, ...batch];
        return next.length > MAX_EVENTS ? next.slice(next.length - MAX_EVENTS) : next;
      });
      applyQuestionDeltas(batch); // instant feedback (card appears/clears immediately)
      // …then reconcile with the authoritative state: the local delta can drift across
      // SEQUENTIAL questions (e.g. answer Q1 → Q2 opens, esp. when questions fire early
      // while the run is still queued). GET /api/runs/:id excludes answered questions, so
      // it's the source of truth for which card to show. This advances Q1 → Q2 reliably.
      //
      // Also refetch on phase transitions: run.phase.started/ended update the phases list
      // in the DB (new phase row inserted or status updated). Without a refetch, fast-
      // executing phases (e.g. mock SDK) complete before the next resync and the phase
      // items never appear in the UI. The batch dedup (.some()) ensures at most one fetch
      // per animation frame even when multiple phase events arrive simultaneously.
      if (batch.some((e) =>
        e.type === "run.question.opened" ||
        e.type === "run.question.answered" ||
        e.type === "run.phase.started" ||
        e.type === "run.phase.ended"
      )) {
        void fetchRunState(sid);
      }
      // HIGH #4: dispatch EVERY event in the batch (not just the last).
      // Callers that filter on event.type (e.g. run.gate.requested) must receive
      // each event — dropping all but the last silently swallows events.
      for (const event of batch) {
        try {
          onEventRef.current?.(event);
        } catch {
          // swallow
        }
      }
    }

    function scheduleEvent(event: RunEvent) {
      pendingEvents.push(event);
      if (pendingFrame !== null) return;
      if (typeof requestAnimationFrame !== "undefined") {
        pendingFrame = requestAnimationFrame(flushEvents) as unknown as number;
      } else {
        pendingFrame = setTimeout(flushEvents, 0) as unknown as number;
      }
    }

    function handleRunEvent(raw: MessageEvent, type: string): void {
      // CRITICAL #1: if a resync is in flight, buffer this event instead of
      // dispatching it. The resync handler drains the buffer after fetchRunState
      // resolves, ensuring openQuestions are set before events are processed.
      if (pendingResync) {
        resyncEventQueue.push({ raw, type });
        return;
      }

      let event: RunEvent;
      try {
        event = { ...JSON.parse(raw.data as string) as Record<string, unknown>, type } as RunEvent;
      } catch {
        return;
      }

      // Track Last-Event-Id for reconnect dedup
      if (raw.lastEventId) {
        lastEventIdRef.current = raw.lastEventId;
      }

      // DS-3: auto-scroll on blocking events
      if (BLOCKING_EVENT_TYPES.has(type) && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("arth:run:blocking-event", { detail: event }));
      }

      scheduleEvent(event);
    }

    function connect() {
      if (abortedRef.current) return;

      const streamUrlFn = streamUrlRef.current;
      const base = streamUrlFn ? streamUrlFn(sid) : `${engineBase()}/api/stream/runs/${encodeURIComponent(sid)}`;
      // Append Last-Event-Id as a query parameter since EventSource doesn't
      // support custom headers. Server uses this for dedup.
      const url = lastEventIdRef.current
        ? `${base}?lastEventId=${encodeURIComponent(lastEventIdRef.current)}`
        : base;

      const es = new ESCtor(url);
      esRef.current = es;

      es.addEventListener("open", () => {
        if (abortedRef.current) return;
        consecutiveFailuresRef.current = 0;
        setIsConnected(true);
      });

      // CRITICAL #1 (ATTACK-4) reconnect contract: on `resync`, buffer all
      // incoming events while the REST refetch is in flight. Only after
      // fetchRunState resolves (openQuestions rendered) do we drain the buffer.
      es.addEventListener("resync", (raw) => {
        // Set the buffer flag BEFORE any async work so that events arriving
        // synchronously during microtask execution are also buffered.
        pendingResync = true;

        // resync itself is also an event for the feed — dispatch it before the fetch
        // so consumers know a resync is happening. We dispatch it directly (not
        // through handleRunEvent) to avoid it being re-buffered.
        let resyncEvent: RunEvent;
        try {
          resyncEvent = {
            ...JSON.parse((raw as MessageEvent).data as string) as Record<string, unknown>,
            type: "resync",
          } as RunEvent;
          scheduleEvent(resyncEvent);
        } catch {
          // swallow parse failure — resync event may have no data
        }

        // IIFE: await REST fetch, then drain buffered events in arrival order.
        void (async () => {
          try {
            await fetchRunState(sid);
          } finally {
            // Always drain, even if fetch failed, so stream events aren't lost.
            pendingResync = false;
            const queued = resyncEventQueue.splice(0);
            for (const { raw: qRaw, type: qType } of queued) {
              handleRunEvent(qRaw, qType);
            }
          }
        })();
      });

      // Wire all known RunEvent types
      const RUN_EVENT_TYPES = [
        "run.phase.started",
        "run.phase.ended",
        "run.narration",
        "run.question.opened",
        "run.question.answered",
        "run.gate.requested",
        "run.tool.event",
        "run.terminal",
        "run.plan.amended",
        // #91: live story events
        "run.assistant.text",
        "run.assistant.tool_use",
        "run.assistant.tool_result",
        "run.agent.spawned",
        "run.phase.report",
      ];
      for (const t of RUN_EVENT_TYPES) {
        es.addEventListener(t, (raw) => handleRunEvent(raw as MessageEvent, t));
      }

      // Project summary events (from wildcard stream) — handled if attached there
      es.addEventListener("run.summary.updated", (raw) => handleRunEvent(raw as MessageEvent, "run.summary.updated"));

      es.addEventListener("error", () => {
        if (abortedRef.current) return;
        es.close();
        esRef.current = null;
        setIsConnected(false);
        consecutiveFailuresRef.current++;
        if (consecutiveFailuresRef.current >= FALLBACK_AFTER_FAILURES) {
          // Give up — caller can trigger manual reconnect
          return;
        }
        const backoff = Math.min(
          MAX_BACKOFF_MS,
          1000 * 2 ** (consecutiveFailuresRef.current - 1)
        );
        reconnectTimer = setTimeout(connect, backoff);
      });
    }

    function handleVisibility() {
      if (document.visibilityState === "hidden") {
        esRef.current?.close();
        esRef.current = null;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        setIsConnected(false);
      } else if (!esRef.current && !abortedRef.current) {
        consecutiveFailuresRef.current = 0;
        connect();
      }
    }

    // Fetch initial state on mount before opening SSE (DS-3 page-open behavior)
    void fetchRunState(sid);

    document.addEventListener("visibilitychange", handleVisibility);
    connect();

    return () => {
      abortedRef.current = true;
      document.removeEventListener("visibilitychange", handleVisibility);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pendingFrame !== null) {
        if (typeof cancelAnimationFrame !== "undefined") {
          cancelAnimationFrame(pendingFrame as unknown as number);
        } else {
          clearTimeout(pendingFrame as unknown as number);
        }
      }
      esRef.current?.close();
      esRef.current = null;
      setIsConnected(false);
    };
  // streamUrl/stateUrl are read via refs and excluded from deps to avoid spurious reconnects.
  }, [runId, eventSourceCtor, reconnectToken, fetchRunState]);

  return { events, runState, isConnected, reconnect };
}

// ─── Project wildcard variant ─────────────────────────────────────────────────

interface UseProjectRunsStreamOpts {
  projectId: string | null;
  onEvent?: (event: RunEvent) => void;
  eventSourceCtor?: typeof EventSource;
}

/**
 * Subscribe to /api/stream/projects/:projectId/runs/stream (in-process dashboard handler).
 * Receives run.summary.updated events for the run-list view.
 * See: packages/dashboard/app/api/stream/projects/[projectId]/runs/stream/route.ts
 */
export function useProjectRunsStream(opts: UseProjectRunsStreamOpts): RunStreamStatus {
  const { projectId, onEvent, eventSourceCtor } = opts;
  const [status, setStatus] = useState<RunStreamStatus>("idle");
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    if (!projectId) {
      setStatus("idle");
      return;
    }

    const ESCtor =
      eventSourceCtor ??
      (typeof EventSource !== "undefined" ? EventSource : (null as unknown as typeof EventSource));

    if (!ESCtor) {
      setStatus("fallback");
      return;
    }

    let aborted = false;
    let es: EventSource | null = null;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    function connect() {
      if (aborted) return;
      setStatus("connecting");
      const url = `${engineBase()}/api/stream/projects/${encodeURIComponent(projectId!)}/runs/stream`;
      es = new ESCtor(url);

      es.addEventListener("open", () => {
        if (aborted) return;
        failures = 0;
        setStatus("open");
      });

      es.addEventListener("run.summary.updated", (raw) => {
        if (aborted) return;
        try {
          const event = JSON.parse((raw as MessageEvent).data as string) as RunEvent;
          onEventRef.current?.(event);
        } catch {
          // swallow
        }
      });

      es.addEventListener("error", () => {
        if (aborted) return;
        es?.close();
        es = null;
        failures++;
        if (failures >= FALLBACK_AFTER_FAILURES) {
          setStatus("fallback");
          return;
        }
        const backoff = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (failures - 1));
        timer = setTimeout(connect, backoff);
      });
    }

    connect();

    return () => {
      aborted = true;
      if (timer) clearTimeout(timer);
      es?.close();
      setStatus("idle");
    };
  }, [projectId, eventSourceCtor]);

  return status;
}
