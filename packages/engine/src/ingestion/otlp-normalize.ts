import { isObserveOnly } from "./observation.js";
/**
 * OTLP span normalization — converts OTLP HTTP JSON wire format into the
 * flat Drizzle row shapes expected by the `traces` and `spans` tables.
 *
 * Handles two input shapes:
 *   1. OTLP wire format: `{ resourceSpans: [...] }` with nested attribute
 *      values like `{ key, value: { stringValue | intValue | boolValue | ... } }`.
 *   2. Hook-internal spans.jsonl: flat `{ name, trace_id, span_id, start_ns,
 *      end_ns, attrs: { key: value } }` per line.
 */

import type { TraceRow, SpanRow } from "../state/schema.js";
import { canonicalSkillName, canonicalProjectId } from "@arth/shared";

// ─── OTLP Wire Types ──────────────────────────────────────────────────────────

export interface OtlpAnyValue {
  stringValue?: string;
  intValue?: number | string;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values: OtlpAnyValue[] };
  kvlistValue?: { values: OtlpKeyValue[] };
}

export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

interface OtlpStatus {
  code?: number; // 0=UNSET, 1=OK, 2=ERROR
  message?: string;
}

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string | number;
  endTimeUnixNano: string | number;
  attributes?: OtlpKeyValue[];
  status?: OtlpStatus;
}

interface OtlpScopeSpans {
  spans?: OtlpSpan[];
}

export interface OtlpResource {
  attributes?: OtlpKeyValue[];
}

interface OtlpResourceSpans {
  resource?: OtlpResource;
  scopeSpans?: OtlpScopeSpans[];
}

export interface OtlpBody {
  resourceSpans?: OtlpResourceSpans[];
}

// ─── OTLP Metrics Wire Types ──────────────────────────────────────────────────
// v1 supports Sum only. Gauge/Histogram/ExponentialHistogram/Summary are typed
// as unknown; data points from those types are rejected with rejectedDataPoints count.

export interface OtlpNumberDataPoint {
  attributes?: OtlpKeyValue[];
  timeUnixNano: string | number;
  startTimeUnixNano?: string | number;
  asDouble?: number;
  asInt?: string | number;
}

export interface OtlpSum {
  dataPoints: OtlpNumberDataPoint[];
  aggregationTemporality?: number;
  isMonotonic?: boolean;
}

export interface OtlpMetric {
  name: string;
  unit?: string;
  description?: string;
  sum?: OtlpSum;
  gauge?: unknown;                 // v1: reject with rejectedDataPoints count
  histogram?: unknown;             // v1: reject with rejectedDataPoints count
  exponentialHistogram?: unknown;  // v1: reject with rejectedDataPoints count
  summary?: unknown;               // v1: reject with rejectedDataPoints count
}

export interface OtlpScopeMetrics {
  scope?: { name?: string; version?: string };
  metrics: OtlpMetric[];
}

export interface OtlpResourceMetrics {
  resource?: OtlpResource;
  scopeMetrics: OtlpScopeMetrics[];
}

export interface OtlpMetricsBody {
  resourceMetrics: OtlpResourceMetrics[];
}

// ─── Hook spans.jsonl Wire Types ──────────────────────────────────────────────

export interface HookSpanLine {
  name: string;
  trace_id: string;
  span_id: string;
  start_ns: number;
  end_ns: number;
  attrs?: Record<string, unknown>;
}

export interface HookRootFile {
  trace_id: string;
  span_id: string;
  session_id?: string | null;
  project_dir?: string | null;
  /** Lowercased owner/repo slug when the hook knows the git remote (#112). */
  git_remote?: string | null;
}

// ─── Normalization Result ────────────────────────────────────────────────────

export interface NormalizeResult {
  /** Map keyed by traceId with the trace aggregate row (for upsert) */
  traces: Map<string, Partial<TraceRow>>;
  /** Flat span list ready for bulk insert */
  spans: Partial<SpanRow>[];
}

// ─── OTLP attribute flattening ────────────────────────────────────────────────

/**
 * Normalize project identity into the canonical project_id used by every
 * other table (`projects.id`, `sessions_v1.project_id`, `runs.project_id`).
 *
 * Canonical key (#112 / integration plan F1): prefer the `project.git_remote`
 * resource attribute (lowercased owner/repo slug, same value arth-memory uses
 * as scope_key) over the cwd basename. So:
 *   git_remote "Acme-Corp/arth"  → "acme-corp/arth"
 *   "/home/dev/arth" (no remote)  → "arth"
 *   "arth"                         → "arth"
 *   "proj_obs_abc123"              → "proj_obs_abc123"   (already canonical)
 *   ""                             → ""                  (unknown; stored as empty)
 *
 * Delegates to `canonicalProjectId` in @arth/shared — the single derivation
 * shared by watcher, cloud runs, and dashboard.
 */
function projectIdFromResource(gitRemote: string | null, cwdOrId: string): string {
  return canonicalProjectId({ gitRemote, cwd: cwdOrId });
}

function flattenOtlpValue(val: OtlpAnyValue): unknown {
  if (val.stringValue !== undefined) return val.stringValue;
  if (val.boolValue !== undefined) return val.boolValue;
  if (val.doubleValue !== undefined) return val.doubleValue;
  if (val.intValue !== undefined) {
    const n = Number(val.intValue);
    return Number.isFinite(n) ? n : String(val.intValue);
  }
  if (val.arrayValue) return val.arrayValue.values.map(flattenOtlpValue);
  if (val.kvlistValue) {
    const obj: Record<string, unknown> = {};
    for (const kv of val.kvlistValue.values) {
      obj[kv.key] = flattenOtlpValue(kv.value);
    }
    return obj;
  }
  return null;
}

export function flattenOtlpAttributes(attrs: OtlpKeyValue[] | undefined): Record<string, unknown> {
  if (!attrs) return {};
  const out: Record<string, unknown> = {};
  for (const kv of attrs) {
    out[kv.key] = flattenOtlpValue(kv.value);
  }
  return out;
}

// Convert OTLP nanos (can be string in JSON) to a JS number safely.
function nanosToNumber(raw: string | number): number {
  if (typeof raw === "number") return raw;
  // OTLP sends uint64 as strings; JS loses precision past 2^53 but we store
  // as bigint in DB — for duration math we work in ms so truncation is fine.
  return Number(raw);
}

function nanoToDate(nanoNum: number): Date {
  return new Date(nanoNum / 1_000_000);
}

function durationMsFromNanos(startNs: number, endNs: number): number {
  return Math.round((endNs - startNs) / 1_000_000);
}

function statusCodeText(code: number | undefined): "OK" | "ERROR" | null {
  if (code === 1) return "OK";
  if (code === 2) return "ERROR";
  return null;
}

// ─── Public: normalise OTLP wire body ─────────────────────────────────────────

export function normalizeOtlpBody(body: OtlpBody): NormalizeResult {
  const tracesMap = new Map<string, Partial<TraceRow>>();
  const spansOut: Partial<SpanRow>[] = [];

  for (const rs of body.resourceSpans ?? []) {
    const resAttrs = flattenOtlpAttributes(rs.resource?.attributes);

    // Pull known resource-level fields.
    //
    // project_id derivation (#112): toolkit spans carry `project.git_remote`
    // (lowercased owner/repo) and `arth.group_id`; the remote slug is the
    // canonical key when present. Spans without it (older toolkits, no git
    // remote) fall back to basename of `project.cwd`/`project.dir` — the key
    // used by projects.id, sessions_v1.project_id, and runs.project_id.
    //
    // Before this normalization, `traces.project_id` held the full path and
    // never joined cleanly against `projects.id`. That left no-toolkit
    // sessions rendering as `#<short-id>` in the Hub. See arth-intelligence
    // issue #112 for the full multi-key-space audit.
    const tool = String(resAttrs["service.name"] ?? "");
    const gitRemoteAttr = resAttrs["project.git_remote"] != null
      ? String(resAttrs["project.git_remote"])
      : null;
    const cwdAttr = String(resAttrs["project.cwd"] ?? resAttrs["project.dir"] ?? "");
    const projectId = projectIdFromResource(gitRemoteAttr, cwdAttr);
    const sessionId = String(resAttrs["session.id"] ?? "");

    for (const ss of rs.scopeSpans ?? []) {
      for (const span of ss.spans ?? []) {
        const startNs = nanosToNumber(span.startTimeUnixNano);
        const endNs = nanosToNumber(span.endTimeUnixNano);
        const spanAttrs = flattenOtlpAttributes(span.attributes);
        // Resource-level observation policy cannot be weakened by an individual span.
        if (isObserveOnly(resAttrs)) spanAttrs["arth.observe_only"] = true;

        // Store status in attributes JSONB (the spans table has no status_code column)
        const statusCode = statusCodeText(span.status?.code);
        if (statusCode) spanAttrs["_status_code"] = statusCode;
        if (span.status?.message) spanAttrs["_status_message"] = span.status.message;

        let spanSkillName = spanAttrs["skill.name"] as string | undefined ?? null;

        // EC-6 / SC-7: Fallback slash-command derivation for UserPromptSubmit spans.
        // When skill.name is absent and the span is a user prompt, parse the leading
        // /<alpha-word> token from the message content.
        // ^/[a-zA-Z][a-zA-Z0-9-_]* is the canonical slash-command regex (EC-6).
        // // and /3 style inputs → freeform (no match).
        if (spanSkillName === null && span.name === "UserPromptSubmit") {
          const content =
            (spanAttrs["message.content"] ?? spanAttrs["content"] ?? spanAttrs["message"] ?? spanAttrs["prompt"]) as string | undefined;
          if (typeof content === "string") {
            const m = content.trimStart().match(/^\/([a-zA-Z][a-zA-Z0-9-_]*)/);
            if (m) {
              const word = m[1];
              const isToolkit = spanAttrs["arth.toolkit"] === true;
              spanSkillName = isToolkit ? `toolkit:${word}` : `claude-builtin:${word}`;
            } else {
              spanSkillName = "freeform";
            }
          }
        }

        // Canonicalise to the single bare name persisted in spans.skill_name and
        // read by every view ("toolkit:qa"/"prime:fix" → "qa"/"fix"; "freeform" → null).
        spanSkillName = canonicalSkillName(spanSkillName);

        const spanAgentName = (spanAttrs["agent.name"] ?? spanAttrs["skill.name"]) as string | undefined ?? null;

        const spanRow: Partial<SpanRow> = {
          spanId: span.spanId,
          traceId: span.traceId,
          parentSpanId: span.parentSpanId ?? null,
          name: span.name,
          startNs: BigInt(Math.trunc(startNs)),
          endNs: BigInt(Math.trunc(endNs)),
          durationMs: durationMsFromNanos(startNs, endNs),
          attributes: spanAttrs,
          // Extract semantic span fields from attributes
          eventType: spanAttrs["event.type"] as string | undefined ?? null,
          agentName: spanAgentName,
          skillName: spanSkillName,
          agentCostTier: spanAttrs["agent.cost_tier"] as string | undefined ?? null,
          taskSubject: spanAttrs["task.subject"] as string | undefined ?? null,
        };
        spansOut.push(spanRow);

        // Build/update trace aggregate
        const traceId = span.traceId;
        const existing = tracesMap.get(traceId);
        const spanStart = nanoToDate(startNs);
        const spanEnd = nanoToDate(endNs);

        if (!existing) {
          const skillCounts = new Map<string, number>();
          if (spanSkillName) skillCounts.set(spanSkillName, 1);
          const agentSet = new Set<string>();
          if (spanAgentName) agentSet.add(spanAgentName);
          tracesMap.set(traceId, {
            traceId,
            tool: tool || null,
            projectId: projectId || null,
            sessionId: sessionId || null,
            startedAt: spanStart,
            endedAt: spanEnd,
            spanCount: 1,
            attributes: resAttrs,
            _skillCounts: skillCounts,
            _agentSet: agentSet,
          } as Partial<TraceRow> & { _skillCounts: Map<string, number>; _agentSet: Set<string> });
        } else {
          const ext = existing as Partial<TraceRow> & { _skillCounts?: Map<string, number>; _agentSet?: Set<string> };
          existing.spanCount = (existing.spanCount ?? 0) + 1;
          if (!existing.startedAt || spanStart < existing.startedAt!) {
            existing.startedAt = spanStart;
          }
          if (!existing.endedAt || spanEnd > existing.endedAt!) {
            existing.endedAt = spanEnd;
          }
          if (spanSkillName) {
            if (!ext._skillCounts) ext._skillCounts = new Map();
            ext._skillCounts.set(spanSkillName, (ext._skillCounts.get(spanSkillName) ?? 0) + 1);
          }
          if (spanAgentName) {
            if (!ext._agentSet) ext._agentSet = new Set();
            ext._agentSet.add(spanAgentName);
          }
        }
      }
    }
  }

  // Finalize each trace: compute durationMs, skillName (most-frequent), agentCount
  for (const t of tracesMap.values()) {
    if (t.startedAt && t.endedAt) {
      t.durationMs = t.endedAt.getTime() - t.startedAt.getTime();
    }
    const ext = t as Partial<TraceRow> & { _skillCounts?: Map<string, number>; _agentSet?: Set<string> };
    if (ext._skillCounts && ext._skillCounts.size > 0) {
      let bestSkill = ""; let bestCount = 0;
      for (const [skill, count] of ext._skillCounts) {
        if (count > bestCount) { bestSkill = skill; bestCount = count; }
      }
      if (bestSkill) t.skillName = bestSkill;
      delete ext._skillCounts;
    }
    if (ext._agentSet) {
      t.agentCount = ext._agentSet.size;
      delete ext._agentSet;
    }
  }

  return { traces: tracesMap, spans: spansOut };
}

// ─── Public: normalise hook spans.jsonl lines ─────────────────────────────────
//
// Each session directory can contain spans with MULTIPLE trace_ids (e.g., spans
// from sub-agents that ran under different root traces). We collect trace
// aggregates for every unique trace_id found in the spans, not just the one
// in the root file.

export function normalizeHookSpans(
  lines: HookSpanLine[],
  root: HookRootFile,
): NormalizeResult {
  const tracesMap = new Map<string, Partial<TraceRow>>();
  const spansOut: Partial<SpanRow>[] = [];

  const sessionId = root.session_id ?? null;
  // Match OTLP path: git-remote slug when known, else cwd basename (#112)
  const projectId = (root.git_remote || root.project_dir)
    ? projectIdFromResource(root.git_remote ?? null, root.project_dir ?? "")
    : null;

  for (const line of lines) {
    const startNs = line.start_ns;
    const endNs = line.end_ns;
    const attrs = line.attrs ?? {};
    const spanTraceId = line.trace_id || root.trace_id;

    if (!spanTraceId || !line.span_id) continue;

    const hookSkillName = canonicalSkillName(attrs["skill.name"] as string | undefined ?? null);
    const hookAgentName = (attrs["agent.name"] ?? attrs["skill.name"]) as string | undefined ?? null;

    const spanRow: Partial<SpanRow> = {
      spanId: line.span_id,
      traceId: spanTraceId,
      name: line.name,
      startNs: BigInt(Math.trunc(startNs)),
      endNs: BigInt(Math.trunc(endNs)),
      durationMs: durationMsFromNanos(startNs, endNs),
      attributes: attrs,
      eventType: attrs["event.type"] as string | undefined ?? null,
      agentName: hookAgentName,
      skillName: hookSkillName,
      agentCostTier: attrs["agent.cost_tier"] as string | undefined ?? null,
      taskSubject: attrs["task.subject"] as string | undefined ?? null,
    };
    spansOut.push(spanRow);

    // Build/update per-trace aggregate for this span's traceId.
    // Only assign sessionId/projectId to the root trace (matching root.trace_id)
    // to avoid unique constraint conflicts on session_id across sub-traces.
    const isRootTrace = spanTraceId === root.trace_id;
    const spanStart = nanoToDate(startNs);
    const spanEnd = nanoToDate(endNs);
    const existing = tracesMap.get(spanTraceId);
    if (!existing) {
      const skillCounts = new Map<string, number>();
      if (hookSkillName) skillCounts.set(hookSkillName, 1);
      const agentSet = new Set<string>();
      if (hookAgentName) agentSet.add(hookAgentName);
      tracesMap.set(spanTraceId, {
        traceId: spanTraceId,
        sessionId: isRootTrace ? sessionId : null,
        projectId,
        startedAt: spanStart,
        endedAt: spanEnd,
        spanCount: 1,
        _skillCounts: skillCounts,
        _agentSet: agentSet,
      } as Partial<TraceRow> & { _skillCounts: Map<string, number>; _agentSet: Set<string> });
    } else {
      const ext = existing as Partial<TraceRow> & { _skillCounts?: Map<string, number>; _agentSet?: Set<string> };
      existing.spanCount = (existing.spanCount ?? 0) + 1;
      if (!existing.startedAt || spanStart < existing.startedAt!) {
        existing.startedAt = spanStart;
      }
      if (!existing.endedAt || spanEnd > existing.endedAt!) {
        existing.endedAt = spanEnd;
      }
      if (hookSkillName) {
        if (!ext._skillCounts) ext._skillCounts = new Map();
        ext._skillCounts.set(hookSkillName, (ext._skillCounts.get(hookSkillName) ?? 0) + 1);
      }
      if (hookAgentName) {
        if (!ext._agentSet) ext._agentSet = new Set();
        ext._agentSet.add(hookAgentName);
      }
    }
  }

  // Finalize each trace: compute durationMs, skillName (most-frequent), agentCount
  for (const t of tracesMap.values()) {
    if (t.startedAt && t.endedAt) {
      t.durationMs = t.endedAt.getTime() - t.startedAt.getTime();
    }
    const ext = t as Partial<TraceRow> & { _skillCounts?: Map<string, number>; _agentSet?: Set<string> };
    if (ext._skillCounts && ext._skillCounts.size > 0) {
      let bestSkill = ""; let bestCount = 0;
      for (const [skill, count] of ext._skillCounts) {
        if (count > bestCount) { bestSkill = skill; bestCount = count; }
      }
      if (bestSkill) t.skillName = bestSkill;
      delete ext._skillCounts;
    }
    if (ext._agentSet) {
      t.agentCount = ext._agentSet.size;
      delete ext._agentSet;
    }
  }

  return { traces: tracesMap, spans: spansOut };
}
