/**
 * arth-memory REST client — the only place engine code talks to arth-memory.
 *
 * Every method is fail-open (F8): network errors, non-2xx responses, and
 * malformed JSON all resolve to null/false and log at debug level. The
 * engine must behave identically whether arth-memory is up, down, or absent.
 */

import { memoryJwtSecret, memoryUrl } from "./config.js";
import { mintArthJwt } from "./jwt.js";

// ─── Wire shapes (arth-memory REST) ──────────────────────────────────────────

export interface MemoryScope {
  level: "project";
  /** Lowercased owner/repo git-remote slug (F1). */
  scope_key: string;
}

export interface MemoryProvenance {
  system: "arth-intelligence";
  /** Dashboard deep-link back to the row that produced this item. */
  dashboard_url: string;
  table: string;
  pk: string;
  [extra: string]: unknown;
}

export interface MemoryItem {
  kind: "fact" | "decision" | "constraint";
  statement: string;
  /** Deterministic upsert key: arth-intelligence:{table}:{pk} (F4). */
  source_id: string;
  scope: MemoryScope;
  provenance: MemoryProvenance;
  severity?: "HARD" | "SOFT";
  check_hint?: string;
  confidence?: number;
  tags?: string[];
}

export interface IngestPayload {
  /** Free prose — goes ONLY through /ingest (secret-scan/quarantine, F5). */
  content: string;
  source_id: string;
  scope: MemoryScope;
  provenance: MemoryProvenance;
}

export interface ConstraintCheckRequest {
  task: string;
  scope_key: string;
}

export interface ConstraintViolation {
  severity: "HARD" | "SOFT";
  statement: string;
  citation?: string;
  check_hint?: string;
  [extra: string]: unknown;
}

// ─── Client ──────────────────────────────────────────────────────────────────

const TIMEOUT_MS = 3000;

function authHeaders(scopeKeys: string[]): Record<string, string> {
  const secret = memoryJwtSecret();
  if (!secret) return { "content-type": "application/json" };
  const token = mintArthJwt({
    sub: "svc:arth-intelligence",
    role: "writer",
    scopeKeys,
    ttlSeconds: 300,
    secret,
  });
  return { "content-type": "application/json", authorization: `Bearer ${token}` };
}

async function request<T>(
  method: string,
  path: string,
  scopeKeys: string[],
  body?: unknown,
): Promise<T | null> {
  const base = memoryUrl();
  if (!base) return null;
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: authHeaders(scopeKeys),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const text = await res.text();
    return text ? (JSON.parse(text) as T) : ({} as T);
  } catch {
    return null; // fail-open — memory being down must never fail the caller
  }
}

/** Upsert one typed item. Returns true when accepted. */
export async function postMemoryItem(item: MemoryItem): Promise<boolean> {
  const res = await request<unknown>("POST", "/memory", [item.scope.scope_key], item);
  return res !== null;
}

/** Send session-insight prose to the ingest quarantine (F5 — never /memory). */
export async function postIngest(payload: IngestPayload): Promise<boolean> {
  const res = await request<unknown>(
    "POST", "/ingest", [payload.scope.scope_key], payload,
  );
  return res !== null;
}

/** Compiled context for the dashboard "why" panels. */
export async function getMemoryContext(
  task: string,
  scopeKey: string,
): Promise<Record<string, unknown> | null> {
  const qs = `task=${encodeURIComponent(task)}&scope_key=${encodeURIComponent(scopeKey)}`;
  return request<Record<string, unknown>>("GET", `/memory/context?${qs}`, [scopeKey]);
}

/**
 * Constraint check for run gating (Phase 3). Null means "memory unavailable"
 * — callers must treat that as no violations (fail-open).
 */
export async function checkConstraints(
  req: ConstraintCheckRequest,
): Promise<ConstraintViolation[] | null> {
  const res = await request<{ violations?: ConstraintViolation[] }>(
    "POST", "/memory/constraint-check", [req.scope_key], req,
  );
  if (res === null) return null;
  return Array.isArray(res.violations) ? res.violations : [];
}
