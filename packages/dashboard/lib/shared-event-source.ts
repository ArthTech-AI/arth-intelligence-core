/**
 * shared-event-source.ts — one EventSource per browser, not one per component
 * or one per tab (#252).
 *
 * Chrome caps HTTP/1.1 connections at 6 per host. Before this module, every
 * `useSessionStream` / `useAllSessionsStream` call opened its own EventSource
 * to `/api/stream/sessions[/…]`. A couple of dashboard tabs (Hub +
 * session detail + DAG canvas + Experiments, each with a live SSE hook) ate
 * every one of those slots, so a plain navigation `fetch` queued behind them
 * — clicks appeared to hang for 10s+.
 *
 * This module collapses every subscriber, in every tab, down to a single
 * upstream connection per stream URL:
 *
 *   - Leader election: tabs race for an origin-wide Web Locks API lock
 *     (`navigator.locks.request`). The tab that wins holds the real
 *     EventSource and re-broadcasts every message over a `BroadcastChannel`.
 *     Losing tabs just listen on the channel — no EventSource of their own.
 *     When the leader tab's last subscriber goes away, it releases the lock
 *     and the next waiting tab is granted it, opening a fresh connection.
 *   - Fallback — Web Locks or BroadcastChannel unavailable (older Safari,
 *     some SSR/test environments): cross-tab coordination is impossible
 *     without *both* APIs, so this tab just becomes the leader on its own.
 *     That's never worse than the old per-component behavior; same-tab
 *     dedup (below) still holds.
 *   - Within one tab: every hook instance (however many components call
 *     `useSessionStream` / `useAllSessionsStream`) shares one subscription,
 *     ref-counted against a registry keyed by stream URL. The `localListeners`
 *     set IS the "local in-memory emitter" — events always reach same-tab
 *     subscribers this way, whether or not a BroadcastChannel exists.
 *
 * Per-session filtering happens one layer up in use-session-stream.ts: every
 * ArthEvent already carries `sessionId` (see packages/engine/src/api/
 * sse-bus.ts), so `useSessionStream(id)` filters the shared wildcard stream
 * instead of connecting to `/api/stream/sessions/:id`. That per-session route
 * still exists server-side for compatibility, just unused by this path.
 */

const LOCK_NAME = "arth-sse-sessions";
const CHANNEL_NAME = "arth-sse-sessions";

const MAX_BACKOFF_MS = 30_000;
const FALLBACK_AFTER_FAILURES = 3;

// Any named ArthEvent type — span.added, segment.opened, segment.closed,
// session.created, session.updated. Resync is a router-refresh hint too.
const ARTH_EVENT_TYPES = [
  "span.added",
  "segment.opened",
  "segment.closed",
  "session.created",
  "session.updated",
  "resync",
];

export type SharedStatus = "connecting" | "open" | "fallback";

/** A parsed ArthEvent (or resync payload) re-broadcast to local subscribers. */
export interface SharedArthEvent {
  type: string;
  sessionId?: string;
  [key: string]: unknown;
}

type ChannelMessage =
  | { kind: "event"; event: SharedArthEvent }
  | { kind: "status"; status: SharedStatus };

interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

interface LockManagerLike {
  request(
    name: string,
    options: { mode: "exclusive"; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<void>;
}

export interface SharedStreamListener {
  onEvent: (event: SharedArthEvent) => void;
  onStatus: (status: SharedStatus) => void;
}

export interface SubscribeSharedStreamOpts extends SharedStreamListener {
  /** Stream URL — the dedup key. Default production value: /api/stream/sessions. */
  url: string;
  /** Override EventSource constructor (tests inject a mock). */
  eventSourceCtor?: typeof EventSource;
  /** Override BroadcastChannel constructor (tests; also feature-detection). */
  broadcastChannelCtor?: typeof BroadcastChannel;
  /** Override navigator.locks (tests; also feature-detection). */
  locks?: LockManagerLike;
}

interface Entry {
  url: string;
  refCount: number;
  localListeners: Set<SharedStreamListener>;
  status: SharedStatus;
  isLeader: boolean;
  es: EventSource | null;
  channel: BroadcastChannelLike | null;
  consecutiveFailures: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  releaseLock: (() => void) | null;
  abortController: AbortController | null;
  visibilityHandler: (() => void) | null;
  torn: boolean;
  eventSourceCtor?: typeof EventSource;
}

// Module-scoped registry keyed by URL — in production there is effectively
// one entry (/api/stream/sessions); tests use distinct URLs to isolate cases.
const registry = new Map<string, Entry>();

/**
 * Subscribe to the shared stream at `opts.url`. Returns an unsubscribe fn.
 * First subscriber in this tab starts the connection (or joins the leader
 * election); last subscriber tears it down and releases the lock.
 */
export function subscribeSharedStream(opts: SubscribeSharedStreamOpts): () => void {
  const { url, onEvent, onStatus } = opts;

  let entry = registry.get(url);
  if (!entry) {
    entry = {
      url,
      refCount: 0,
      localListeners: new Set(),
      status: "connecting",
      isLeader: false,
      es: null,
      channel: null,
      consecutiveFailures: 0,
      reconnectTimer: null,
      releaseLock: null,
      abortController: null,
      visibilityHandler: null,
      torn: false,
      eventSourceCtor: opts.eventSourceCtor,
    };
    registry.set(url, entry);
  }

  const listener: SharedStreamListener = { onEvent, onStatus };
  entry.localListeners.add(listener);
  entry.refCount++;
  // Late joiners need the current status immediately, not just future changes.
  onStatus(entry.status);

  if (entry.refCount === 1) {
    startEntry(entry, opts);
  }

  return () => {
    const e = entry!;
    e.localListeners.delete(listener);
    e.refCount--;
    if (e.refCount <= 0) {
      teardownEntry(e);
      if (registry.get(url) === e) registry.delete(url);
    }
  };
}

// ─── Entry lifecycle ──────────────────────────────────────────────────────────

function startEntry(entry: Entry, opts: SubscribeSharedStreamOpts): void {
  const locks: LockManagerLike | undefined =
    opts.locks ??
    (typeof navigator !== "undefined"
      ? (navigator as unknown as { locks?: LockManagerLike }).locks
      : undefined);
  const BC: typeof BroadcastChannel | undefined =
    opts.broadcastChannelCtor ??
    (typeof BroadcastChannel !== "undefined" ? BroadcastChannel : undefined);

  const hasLocks = !!locks && typeof locks.request === "function";
  // Cross-tab coordination needs *both* APIs — a leader elected via Locks
  // with no BroadcastChannel to relay events would leave losing tabs stuck
  // with no data forever. Judgment call: treat the pair as one fallback unit.
  const canCoordinateCrossTab = hasLocks && !!BC;

  if (!canCoordinateCrossTab) {
    becomeLeader(entry);
    return;
  }

  entry.channel = new BC!(CHANNEL_NAME) as unknown as BroadcastChannelLike;
  attachChannelListener(entry);

  entry.abortController = typeof AbortController !== "undefined" ? new AbortController() : null;
  const lockOpts = entry.abortController
    ? ({ mode: "exclusive" as const, signal: entry.abortController.signal })
    : ({ mode: "exclusive" as const });

  locks!
    .request(LOCK_NAME, lockOpts, () => {
      return new Promise<void>((resolve) => {
        entry.releaseLock = resolve;
        becomeLeader(entry);
      });
    })
    .catch(() => {
      // Request was aborted (teardown before grant) or the Locks API failed
      // unexpectedly. If we still have subscribers and never became leader,
      // self-heal into leader so this tab isn't left with a dead stream.
      if (!entry.torn && !entry.isLeader && entry.refCount > 0 && !entry.es) {
        becomeLeader(entry);
      }
    });
}

function becomeLeader(entry: Entry): void {
  if (entry.torn) return;
  entry.isLeader = true;
  connect(entry);
  attachVisibilityPause(entry);
}

function teardownEntry(entry: Entry): void {
  entry.torn = true;
  if (entry.reconnectTimer) {
    clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
  }
  if (entry.visibilityHandler && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", entry.visibilityHandler);
    entry.visibilityHandler = null;
  }
  if (entry.es) {
    entry.es.close();
    entry.es = null;
  }
  if (entry.abortController) {
    entry.abortController.abort();
    entry.abortController = null;
  }
  if (entry.releaseLock) {
    // Resolves the promise our lock callback returned, releasing the Web
    // Lock so the next waiting tab (if any) is granted it and takes over.
    const release = entry.releaseLock;
    entry.releaseLock = null;
    release();
  }
  if (entry.channel) {
    entry.channel.close();
    entry.channel = null;
  }
}

// ─── Leader connection ────────────────────────────────────────────────────────

function connect(entry: Entry): void {
  if (entry.torn) return;
  setStatus(entry, "connecting");

  const ESCtor: typeof EventSource | null =
    entry.eventSourceCtor ?? (typeof EventSource !== "undefined" ? EventSource : null);

  if (!ESCtor) {
    // No EventSource (SSR/test without injection) — caller falls back to polling.
    setStatus(entry, "fallback");
    return;
  }

  const es = new ESCtor(entry.url);
  entry.es = es;

  es.addEventListener("open", () => {
    if (entry.torn) return;
    entry.consecutiveFailures = 0;
    setStatus(entry, "open");
  });

  for (const t of ARTH_EVENT_TYPES) {
    es.addEventListener(t, ((ev: { data?: unknown }) => {
      if (entry.torn) return;
      deliverEvent(entry, parseEvent(t, ev));
    }) as EventListener);
  }

  es.addEventListener("error", () => {
    if (entry.torn) return;
    es.close();
    entry.es = null;
    entry.consecutiveFailures++;
    if (entry.consecutiveFailures >= FALLBACK_AFTER_FAILURES) {
      setStatus(entry, "fallback");
      return; // give up; callers poll
    }
    const backoff = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (entry.consecutiveFailures - 1));
    entry.reconnectTimer = setTimeout(() => connect(entry), backoff);
  });
}

function parseEvent(type: string, raw: { data?: unknown }): SharedArthEvent {
  let parsed: Record<string, unknown> = {};
  if (typeof raw?.data === "string") {
    try {
      parsed = JSON.parse(raw.data) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  } else if (raw?.data && typeof raw.data === "object") {
    parsed = raw.data as Record<string, unknown>;
  }
  return { ...parsed, type } as SharedArthEvent;
}

function deliverEvent(entry: Entry, event: SharedArthEvent): void {
  for (const l of entry.localListeners) l.onEvent(event);
  entry.channel?.postMessage({ kind: "event", event } satisfies ChannelMessage);
}

function setStatus(entry: Entry, status: SharedStatus): void {
  entry.status = status;
  for (const l of entry.localListeners) l.onStatus(status);
  entry.channel?.postMessage({ kind: "status", status } satisfies ChannelMessage);
}

// ─── Follower (BroadcastChannel relay) ────────────────────────────────────────

function attachChannelListener(entry: Entry): void {
  if (!entry.channel) return;
  entry.channel.onmessage = (ev: { data: unknown }) => {
    // Leader ignores incoming channel traffic — it's the source of truth and
    // never re-broadcasts its own messages back to itself (real
    // BroadcastChannel semantics don't loop back to the sender either).
    if (entry.isLeader || entry.torn) return;
    const msg = ev.data as ChannelMessage;
    if (msg.kind === "event") {
      for (const l of entry.localListeners) l.onEvent(msg.event);
    } else if (msg.kind === "status") {
      entry.status = msg.status;
      for (const l of entry.localListeners) l.onStatus(msg.status);
    }
  };
}

// ─── Visibility pause (leader-owned) ──────────────────────────────────────────

function attachVisibilityPause(entry: Entry): void {
  if (typeof document === "undefined") return;
  const handler = () => {
    if (entry.torn || !entry.isLeader) return;
    if (document.visibilityState === "hidden") {
      // Pause: drop the connection; reconnect on visibility return.
      if (entry.es) {
        entry.es.close();
        entry.es = null;
      }
      if (entry.reconnectTimer) {
        clearTimeout(entry.reconnectTimer);
        entry.reconnectTimer = null;
      }
    } else if (!entry.es) {
      entry.consecutiveFailures = 0;
      connect(entry);
    }
  };
  document.addEventListener("visibilitychange", handler);
  entry.visibilityHandler = handler;
}
