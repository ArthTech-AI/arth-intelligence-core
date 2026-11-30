/**
 * Arth event bus — typed in-process pub/sub for streaming session updates.
 *
 * M2.1 (#56): wraps eventemitter3 with a typed event surface and a monotonic
 * sequence per session. SSE handlers subscribe to the bus; ingestion paths
 * publish to it after committing the underlying DB writes.
 *
 * In-process is intentional for v1 — single engine process, no horizontal
 * scaling yet. Swap to Redis pub/sub when we add a second engine instance;
 * the public API (publish / subscribe) stays the same.
 *
 * Sequence numbers: monotonically increasing per session_id starting at 1.
 * Clients use them with Last-Event-ID for reconnect (v1 just emits a
 * `resync` event that triggers a client refetch — full delta replay is M2+).
 */

import { EventEmitter } from "eventemitter3";

// ─── Event schema ─────────────────────────────────────────────────────────────

export type ArthEventType =
  | "session.created"
  | "session.updated"
  | "segment.opened"
  | "segment.closed"
  | "span.added";

export interface BaseEvent {
  type: ArthEventType;
  sessionId: string;
  /** Monotonic seq per session — set by publish(). */
  seq: number;
  /** ISO8601 publish timestamp. */
  at: string;
}

export interface SessionCreatedEvent extends BaseEvent {
  type: "session.created";
  projectId: string | null;
  segmentId: string;
}

export interface SessionUpdatedEvent extends BaseEvent {
  type: "session.updated";
  segmentId: string;
  spanCount: number;
  costUsd: number;
}

export interface SegmentOpenedEvent extends BaseEvent {
  type: "segment.opened";
  segmentId: string;
  segmentIdx: number;
  startedAt: string;
  boundaryReason: string;
  projectId: string | null;
}

export interface SegmentClosedEvent extends BaseEvent {
  type: "segment.closed";
  segmentId: string;
  endedAt: string;
  boundaryReason: string;
  durationMs: number;
}

export interface SpanAddedEvent extends BaseEvent {
  type: "span.added";
  segmentId: string | null;
  traceId: string;
  spanId: string;
  spanName: string;
}

export type ArthEvent =
  | SessionCreatedEvent
  | SessionUpdatedEvent
  | SegmentOpenedEvent
  | SegmentClosedEvent
  | SpanAddedEvent;

/**
 * Input shape — caller omits seq + at; publish() assigns them.
 *
 * Distributive conditional preserves the discriminated union (otherwise Omit
 * on a union collapses to its common keys, breaking type narrowing on `type`).
 */
export type ArthEventInput = ArthEvent extends infer E
  ? E extends ArthEvent
    ? Omit<E, "seq" | "at">
    : never
  : never;

// ─── Bus ──────────────────────────────────────────────────────────────────────

const SESSION_CHANNEL = (sessionId: string): string => `session:${sessionId}`;
const ALL_SESSIONS_CHANNEL = "session:*";

export class ArthEventBus {
  private emitter = new EventEmitter();
  private seqBySession = new Map<string, number>();

  /**
   * Publish an event to subscribers. Assigns a monotonic seq per session and
   * stamps `at` with the current ISO timestamp. Returns the resolved event so
   * tests can assert the assigned seq.
   */
  publish(input: ArthEventInput): ArthEvent {
    const nextSeq = (this.seqBySession.get(input.sessionId) ?? 0) + 1;
    this.seqBySession.set(input.sessionId, nextSeq);
    const event: ArthEvent = {
      ...input,
      seq: nextSeq,
      at: new Date().toISOString(),
    } as ArthEvent;
    // Per-session listeners get the event for their session only.
    this.emitter.emit(SESSION_CHANNEL(input.sessionId), event);
    // Wildcard listeners (e.g., the /api/stream/sessions handler) get all events.
    this.emitter.emit(ALL_SESSIONS_CHANNEL, event);
    return event;
  }

  /**
   * Subscribe to events for a single session. Returns an unsubscribe fn.
   * Use this for /api/stream/sessions/:id.
   */
  subscribeSession(sessionId: string, listener: (e: ArthEvent) => void): () => void {
    this.emitter.on(SESSION_CHANNEL(sessionId), listener);
    return () => this.emitter.off(SESSION_CHANNEL(sessionId), listener);
  }

  /**
   * Subscribe to events for all sessions. Returns an unsubscribe fn.
   * Use this for /api/stream/sessions (the list view).
   */
  subscribeAll(listener: (e: ArthEvent) => void): () => void {
    this.emitter.on(ALL_SESSIONS_CHANNEL, listener);
    return () => this.emitter.off(ALL_SESSIONS_CHANNEL, listener);
  }

  /**
   * Current seq for a session — useful for reconnect logic / tests.
   * Returns 0 if no events have been published for this session yet.
   */
  currentSeq(sessionId: string): number {
    return this.seqBySession.get(sessionId) ?? 0;
  }

  /** Listener counts — used by health checks and tests. */
  listenerCount(sessionId?: string): number {
    if (sessionId) return this.emitter.listenerCount(SESSION_CHANNEL(sessionId));
    return this.emitter.listenerCount(ALL_SESSIONS_CHANNEL);
  }

  /** Test helper — drop all state. Do NOT call in production code paths. */
  reset(): void {
    this.emitter.removeAllListeners();
    this.seqBySession.clear();
  }
}

// Process-singleton bus. The /v1/traces and /v1/metrics handlers publish
// to this; the /api/stream/* handlers subscribe to it. Tests can construct
// their own ArthEventBus to avoid cross-test pollution.
let _busSingleton: ArthEventBus | null = null;

export function getEventBus(): ArthEventBus {
  if (!_busSingleton) _busSingleton = new ArthEventBus();
  return _busSingleton;
}

/** Test helper — replace the singleton (or clear it). */
export function setEventBusForTesting(bus: ArthEventBus | null): void {
  _busSingleton = bus;
}
