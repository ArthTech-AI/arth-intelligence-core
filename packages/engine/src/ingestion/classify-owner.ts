import { isObserveOnly } from "./observation.js";
/**
 * classify-owner.ts — Post-commit enrichment job (CAP Phase 3, M4 / DA#2).
 *
 * Runs AFTER persistNormalized commits its transaction so classifier errors
 * cannot roll back span ingest.  Both ingest paths (OTLP /v1/traces and the
 * JSONL session-watcher) call persistNormalized, so this single hook covers
 * both (DA#2 requirement).
 *
 * Responsibilities:
 *   1. Find spans inserted in this batch that have not yet been classified
 *      (classified_at IS NULL in turn_cost_facts, or no fact row yet).
 *   2. Build one turn_cost_facts row per cost-bearing span using 5-tier
 *      owner resolution:
 *        Tier 1   — span primitive.owner attribute (toolkit-emitted, authoritative)
 *        Tier 2   — registry lookup of skill_name/agent_name (source:portable→TK,
 *                   source:project→UC); stamp registry_version
 *        Tier 3   — static cc-builtins allow-list → CC
 *        Tier 3.5 — active-skill correlation (#132 organic attribution)
 *        Tier 4   — heuristic (user-prompt turn) → UC
 *        Tier 4.5 — genuine model turn w/ cost, no other signal → DC (direct conversation)
 *        else     — '?'
 *   3. Resolve parent_primitive_id via SQL self-join walking spans.parent_span_id
 *      to the nearest ancestor whose tool.name is 'Agent' or 'Task' (DA#1).
 *   4. Upsert-update existing fact rows (ON CONFLICT DO UPDATE — DA#3), not
 *      DO NOTHING, so re-ingest / native_exact arrival updates the row.
 *   5. When a trace has cost_source='native_exact' and the fact rows for that
 *      trace were previously split_static, pro-rate the native total across
 *      those spans proportionally to their static cost share (DA#3 / reconciliation).
 *
 * Dispatch spans (tool_use_dispatch primitive_type) are excluded by type, NOT
 * by zero-cost.  Genuine zero-cost primitives get cost_source='zero' (EC-4).
 *
 * Two cache token columns are required (DA#4): cache_write_tok (cacheWrite rate)
 * and cache_read_tok (cacheRead rate) have different $/M rates in MODEL_COSTS.
 */

import { sql } from "drizzle-orm";
import type { EngineDb } from "../state/db.js";
import {
  canonicalSkillName,
  isCcBuiltin,
  isMcpTool,
  looksLikeCcNativeTool,
  lookupOwnerEntry,
  REGISTRY_VERSION,
} from "@arth/shared";

// ─── Owner bucket type (mirrors OwnerBucket in @arth/shared) ─────────────────

type OwnerBucket = "TK" | "CC" | "3P" | "UC" | "DC" | "?";

// ─── Owner source type (attribution method marker, migration 0011) ────────────

/**
 * Which classification tier resolved this span's owner.
 *
 * 'attr'       — Tier-1: span primitive.owner attribute (toolkit-emitted, authoritative)
 * 'registry'   — Tier-2: registry lookup of skill_name / agent_name
 * 'cc_builtin' — Tier-3: static CC allow-list or PascalCase heuristic
 * 'heuristic'  — Tier-4: user-prompt event-type heuristic
 * 'correlated' — Tier-3.5: active-skill inheritance (#132 organic attribution)
 * 'direct'     — Tier-4.5: genuine model turn with cost but no skill/agent signal (DC bucket)
 *  null        — owner_bucket='?' (unresolved; also used for historical/backfill rows)
 */
type OwnerSource = "attr" | "registry" | "cc_builtin" | "heuristic" | "correlated" | "direct" | "namespace" | null;

// ─── Primitive types (the classifier's output vocabulary) ─────────────────────

/** Span primitive types that should produce a fact row. */
const COST_BEARING_PRIMITIVE_TYPES = new Set([
  "skill",
  "agent",
  "tool",
  "workflow",
  "turn",
  "assistant_turn",
]);

/** Dispatch-type spans — excluded by type per plan (DA#4 / EC-4). */
const DISPATCH_PRIMITIVE_TYPES = new Set([
  "tool_use_dispatch",
]);

// ─── Tier-4 heuristic: user-prompt detection ─────────────────────────────────

/** Span event types that represent a user-facing turn (tier-4 UC heuristic). */
const USER_PROMPT_EVENT_TYPES = new Set([
  "user_prompt",
  "user_turn",
  "user.prompt",
]);

// ─── Model tier resolver ─────────────────────────────────────────────────────

/** Map a raw CC model name to a ModelTier key for MODEL_COSTS. */
function resolveModelTier(model: string | null | undefined): string | null {
  if (!model) return null;
  const m = model.toLowerCase();
  if (m.includes("opus")) return "opus";
  if (m.includes("haiku")) return "haiku";
  if (m.includes("sonnet")) return "sonnet";
  // Non-CC models recorded verbatim (tier resolution stays null for unknown tiers)
  return null;
}

// ─── 4-Tier owner resolution ─────────────────────────────────────────────────

interface ResolvedOwner {
  owner: string | null;
  ownerBucket: OwnerBucket;
  registryVersion: number | null;
  /** Attribution method marker — which tier resolved this span's owner (migration 0011). */
  ownerSource: OwnerSource;
}

/**
 * Resolve owner bucket for a span using the 5-tier cascade.
 *
 * @param primitiveOwnerAttr  Value of the span's primitive.owner attribute (tier 1).
 * @param skillName           spans.skill_name column value.
 * @param agentName           spans.agent_name column value.
 * @param eventType           spans.event_type column value (for tier-4 heuristic).
 * @param spanName            spans.name column value (supplementary name lookup).
 * @param model               spans attribute model value (for tier-4.5 DC detection).
 * @param hasCost             whether span has a cost.usd attribute (for tier-4.5 DC detection).
 */
function resolveOwner(
  primitiveOwnerAttr: string | null | undefined,
  skillName: string | null | undefined,
  agentName: string | null | undefined,
  eventType: string | null | undefined,
  spanName: string | null | undefined,
  model?: string | null,
  hasCost?: boolean,
): ResolvedOwner {
  // Tier 1: span attribute primitive.owner — toolkit-emitted, authoritative.
  if (primitiveOwnerAttr) {
    const bucket = normalizeBucket(primitiveOwnerAttr);
    if (bucket !== "?") {
      return { owner: primitiveOwnerAttr, ownerBucket: bucket, registryVersion: null, ownerSource: "attr" };
    }
  }

  // Tier 2: registry lookup of skill_name / agent_name.
  // DA#8 collision rule: source=project (UC) shadows source=portable (TK) when
  // the same bare name appears in both — lookupOwnerEntry() already handles this
  // because project entries appear later in the array and overwrite the map.
  const candidateNames = [
    skillName,
    agentName,
    spanName,
  ].filter((n): n is string => typeof n === "string" && n.length > 0);

  for (const name of candidateNames) {
    // Strip qualified prefix: "prime:autopilot" → "autopilot"
    const bareName = name.includes(":") ? name.split(":").slice(-1)[0]! : name;

    const entry = lookupOwnerEntry(bareName) ?? lookupOwnerEntry(name);
    if (entry) {
      return {
        owner: entry.owner,
        ownerBucket: entry.owner as OwnerBucket,
        registryVersion: REGISTRY_VERSION,
        ownerSource: "registry",
      };
    }
  }

  // Tier 3: static cc-builtins allow-list + PascalCase heuristic.
  for (const name of candidateNames) {
    const bareName = name.includes(":") ? name.split(":").slice(-1)[0]! : name;

    if (isMcpTool(name)) {
      return { owner: "3P", ownerBucket: "3P", registryVersion: null, ownerSource: "cc_builtin" };
    }
    if (isCcBuiltin(name) || looksLikeCcNativeTool(name)) {
      return { owner: "CC", ownerBucket: "CC", registryVersion: null, ownerSource: "cc_builtin" };
    }
    if (isCcBuiltin(bareName) || looksLikeCcNativeTool(bareName)) {
      return { owner: "CC", ownerBucket: "CC", registryVersion: null, ownerSource: "cc_builtin" };
    }
  }

  // Tier 3.4: plugin-namespaced third-party (#135). A skill/agent invoked with a
  // plugin namespace (contains ':', e.g. "gstack:foo") that resolved to neither the
  // toolkit registry (TK/UC, Tier-2) nor CC/MCP (Tier-3) is an installed third-party
  // marketplace plugin → 3P. Bare unqualified unknown names are NOT caught here: a bare
  // unknown could be an unregistered toolkit skill or a typo, so only an explicit plugin
  // namespace is strong enough evidence of third-party origin. The toolkit's OWN
  // namespaced skills (e.g. "prime:onboard") never reach this tier — their bare name
  // ("onboard") hits the registry at Tier-2 first and resolves to TK.
  for (const name of candidateNames) {
    if (name.includes(":")) {
      return { owner: "3P", ownerBucket: "3P", registryVersion: null, ownerSource: "namespace" };
    }
  }

  // Tier 4: heuristics (user-prompt event type → UC).
  // NOTE: user-prompt spans are NOT cost-bearing, but the heuristic runs here
  // for completeness. The main caller passes model/hasCost to gate Tier-4.5.
  if (eventType && USER_PROMPT_EVENT_TYPES.has(eventType)) {
    return { owner: "UC", ownerBucket: "UC", registryVersion: null, ownerSource: "heuristic" };
  }

  // Tier-4.5: Direct Conversation (DC).
  // A span that has survived Tiers 1/2/3/3.5/4 with '?' AND is a genuine model
  // turn (has a model attribute AND is cost-bearing) → classify as DC.
  // "Naked prompting" by the user driving Claude directly, with no skill/agent
  // signal.  These are the largest, most expected unattributed category and must
  // be split from genuinely-unknown lifecycle/metadata spans ('?').
  //
  // DC requires BOTH conditions:
  //   • model is present (proves it is a real assistant turn, not a lifecycle span)
  //   • hasCost is true (cost.usd present — cost-bearing, not a metadata event)
  //
  // Tier-4 (UC user-prompt heuristic) runs BEFORE this so user-prompt spans
  // (which are not cost-bearing) are never reclassified as DC.
  if (model && hasCost) {
    return { owner: "DC", ownerBucket: "DC", registryVersion: null, ownerSource: "direct" };
  }

  // Fallback — genuinely unknown (lifecycle/metadata spans, no model, no cost).
  // Counted, never dropped.
  return { owner: null, ownerBucket: "?", registryVersion: null, ownerSource: null };
}

/** Normalise a raw primitive.owner value to a valid OwnerBucket or '?'. */
function normalizeBucket(raw: string): OwnerBucket {
  const upper = raw.toUpperCase() as OwnerBucket;
  if (["TK", "CC", "3P", "UC", "DC"].includes(upper)) return upper;
  return "?";
}

// ─── Parent primitive resolution (DA#1) ─────────────────────────────────────

/**
 * For a batch of span IDs, resolve the nearest Agent/Task ancestor via a
 * recursive SQL self-join on spans.parent_span_id.
 *
 * Returns a Map<spanId, ancestorSpanId> for spans that have such an ancestor.
 * Spans whose entire parent chain has no Agent/Task ancestor are absent from
 * the map (parent_primitive_id stays NULL).
 */
async function resolveParentPrimitives(
  db: EngineDb,
  spanIds: string[],
): Promise<Map<string, string>> {
  if (spanIds.length === 0) return new Map();

  // Build a Postgres-safe quoted literal list for the IN clause.
  // We iterate with sql.join to stay parameterized.
  const idLiterals = spanIds.map((id) => sql`${id}`);
  const inList = sql.join(idLiterals, sql`, `);

  // Recursive CTE: walk parent_span_id links upward until we reach a span
  // whose name attribute is 'Agent' or 'Task' (the tool.name values for
  // Agent/Task dispatches in Claude Code JSONL; the OTLP span name).
  // We stop at the FIRST (nearest) such ancestor.
  //
  // Columns propagated through the CTE:
  //   - origin_span_id: the leaf span we started from
  //   - current_span_id: the span we're examining at this step
  //   - depth: iteration guard (≤20 keeps worst-case bounded)
  const result = await db.execute<{ origin_span_id: string; ancestor_span_id: string }>(sql`
    WITH RECURSIVE ancestor_walk AS (
      -- Base case: start from each target span
      SELECT
        s.span_id         AS origin_span_id,
        s.parent_span_id  AS current_span_id,
        1                 AS depth
      FROM spans s
      WHERE s.span_id IN (${inList})
        AND s.parent_span_id IS NOT NULL

      UNION ALL

      -- Recursive case: step to the parent
      -- Stop condition: current span is an Agent or Task (by name OR by
      -- attributes->>'tool.name', to cover the OTLP path where span.name is
      -- a generic string but tool identity lives in attributes — DA#1 fix).
      SELECT
        aw.origin_span_id,
        p.parent_span_id  AS current_span_id,
        aw.depth + 1      AS depth
      FROM ancestor_walk aw
      JOIN spans p ON p.span_id = aw.current_span_id
      WHERE aw.current_span_id IS NOT NULL
        AND aw.depth < 20
        AND NOT (
          p.name IN ('Agent', 'Task')
          OR p.attributes->>'tool.name' IN ('Agent', 'Task')
        )
    ),
    -- Find the nearest Agent/Task ancestor for each origin span.
    -- Matches on name (JSONL path) OR attributes->>'tool.name' (OTLP path).
    nearest AS (
      SELECT DISTINCT ON (aw.origin_span_id)
        aw.origin_span_id,
        s.span_id AS ancestor_span_id
      FROM ancestor_walk aw
      JOIN spans s ON s.span_id = aw.current_span_id
      WHERE s.name IN ('Agent', 'Task')
         OR s.attributes->>'tool.name' IN ('Agent', 'Task')
      ORDER BY aw.origin_span_id, aw.depth ASC
    )
    SELECT * FROM nearest
  `);

  const rows: Array<{ origin_span_id: string; ancestor_span_id: string }> =
    (result as unknown as { rows?: Array<{ origin_span_id: string; ancestor_span_id: string }> }).rows ??
    (result as unknown as Array<{ origin_span_id: string; ancestor_span_id: string }>);

  const map = new Map<string, string>();
  for (const row of rows) {
    map.set(row.origin_span_id, row.ancestor_span_id);
  }
  return map;
}

// ─── Pro-rate native total across fact rows (DA#3 / reconciliation) ──────────

/**
 * When a trace transitions to cost_source='native_exact', pro-rate the native
 * total across that trace's turn_cost_facts rows proportionally to their
 * current split_static cost share.
 *
 * This prevents permanent reconciliation drift caused by JSONL-synthesized
 * per-span costs being slightly off from the authoritative native total.
 *
 * Only updates rows where cost_source='split_static' — rows already stamped
 * 'native_exact' or 'zero' are left unchanged.
 */
async function proRateNativeTotal(db: EngineDb, traceId: string): Promise<void> {
  await db.execute(sql`
    WITH split_total AS (
      SELECT SUM(cost_usd) AS total
      FROM turn_cost_facts
      WHERE trace_id = ${traceId}
        AND cost_source = 'split_static'
        AND cost_usd IS NOT NULL
        AND cost_usd > 0
    ),
    native_total AS (
      SELECT cost_usd AS total
      FROM traces
      WHERE trace_id = ${traceId}
        AND cost_source = 'native_exact'
        AND cost_usd IS NOT NULL
        AND cost_usd > 0
    )
    UPDATE turn_cost_facts tcf
    SET
      cost_usd    = CASE
                      WHEN st.total > 0
                        THEN (tcf.cost_usd / st.total) * nt.total
                      ELSE tcf.cost_usd
                    END,
      cost_source = 'native_exact'
    FROM split_total st, native_total nt
    WHERE tcf.trace_id = ${traceId}
      AND tcf.cost_source = 'split_static'
      AND tcf.cost_usd IS NOT NULL
      AND tcf.cost_usd > 0
  `);
}

// ─── Tier-3.5: active-skill correlation (#132) ───────────────────────────────

/**
 * One entry in a per-session owner timeline — derived from an owner-bearing
 * lifecycle span (user.prompt, tool.use, session.response etc.) that carries
 * skill_name / agent_name / primitive.owner but NO cost.
 */
interface OwnerTimelineEntry {
  startNs: bigint;
  owner: string | null;
  ownerBucket: OwnerBucket;
  registryVersion: number | null;
  ownerSource: OwnerSource;
  qualifiedName: string | null;
  namespace: string | null;
}

/** Shape of a row returned by the owner-bearing sibling query. */
interface OwnerBearingRow {
  session_id: string;
  start_ns: bigint | string | null;
  skill_name: string | null;
  agent_name: string | null;
  name: string;
  event_type: string | null;
  owner_attr: string | null;
  qualified_name: string | null;
  namespace: string | null;
}

/**
 * Build a per-session timeline of owner-bearing lifecycle spans.
 *
 * Queries for spans in the given sessions that have skill_name, agent_name,
 * or primitive.owner — these are the lifecycle spans emitted by the toolkit
 * hook. Returns a Map<session_id, Array<OwnerTimelineEntry>> sorted ascending
 * by startNs so binary-search / linear scan finds the nearest-preceding entry.
 *
 * Batched once for all sessions — NOT per-span.
 */
async function buildSessionOwnerTimeline(
  db: EngineDb,
  sessionIds: string[],
): Promise<Map<string, OwnerTimelineEntry[]>> {
  if (sessionIds.length === 0) return new Map();

  const idLiterals = sessionIds.map((id) => sql`${id}`);
  const inList = sql.join(idLiterals, sql`, `);

  const result = await db.execute<Record<string, unknown>>(sql`
    SELECT
      t.session_id,
      s.start_ns,
      s.skill_name,
      s.agent_name,
      s.name,
      s.event_type,
      s.attributes->>'primitive.owner'      AS owner_attr,
      COALESCE(
        s.attributes->>'primitive.qualified_name',
        s.skill_name,
        s.agent_name
      )                                      AS qualified_name,
      s.attributes->>'primitive.namespace'   AS namespace
    FROM spans s
    JOIN traces t ON t.trace_id = s.trace_id
    WHERE t.session_id IN (${inList})
      AND (
        s.skill_name IS NOT NULL
        OR s.agent_name IS NOT NULL
        OR s.attributes ? 'primitive.owner'
      )
    ORDER BY t.session_id, s.start_ns
  `);

  const rawRows: Record<string, unknown>[] =
    (result as unknown as { rows?: Record<string, unknown>[] }).rows ??
    (result as unknown as Record<string, unknown>[]);

  const timeline = new Map<string, OwnerTimelineEntry[]>();

  for (const row of rawRows as unknown as OwnerBearingRow[]) {
    const sessionId = row.session_id;
    if (!sessionId) continue;

    // Resolve start_ns — postgres driver may return bigint as string
    let startNs: bigint;
    if (row.start_ns === null || row.start_ns === undefined) continue; // skip spans with no timestamp
    if (typeof row.start_ns === "bigint") {
      startNs = row.start_ns;
    } else {
      const s = String(row.start_ns).trim();
      if (!/^\d+$/.test(s)) continue;
      startNs = BigInt(s);
    }

    const { owner, ownerBucket, registryVersion, ownerSource } = resolveOwner(
      row.owner_attr,
      row.skill_name,
      row.agent_name,
      row.event_type,
      row.name,
      // Timeline spans are lifecycle spans (no model/cost signal needed for DC tier)
    );

    const entry: OwnerTimelineEntry = {
      startNs,
      owner,
      ownerBucket,
      registryVersion,
      ownerSource,
      qualifiedName: row.qualified_name ?? null,
      namespace: row.namespace ?? null,
    };

    const entries = timeline.get(sessionId);
    if (entries) {
      entries.push(entry);
    } else {
      timeline.set(sessionId, [entry]);
    }
  }

  // Sort each session's entries ascending by startNs (ORDER BY in SQL ensures
  // this for the DB, but re-sort in JS to be safe after Map iteration).
  for (const [, entries] of timeline) {
    entries.sort((a, b) => (a.startNs < b.startNs ? -1 : a.startNs > b.startNs ? 1 : 0));
  }

  return timeline;
}

/**
 * Given a sorted timeline of owner entries for a session and a cost-bearing
 * span's start_ns, find the nearest-preceding entry (active skill at that
 * instant). Returns null if no entry precedes the span (i.e. no entry has
 * startNs <= spanStartNs) — the timeline is empty or all entries follow the span.
 *
 * NOTE: There is intentionally NO fallback to the nearest-following entry.
 * Pre-skill turns (conversation that happened BEFORE any skill ran) must NOT
 * inherit the later skill's bucket — that would overstate toolkit cost.
 * Correlation is nearest-PRECEDING only (#132 honesty invariant).
 */
function findActiveOwner(
  entries: OwnerTimelineEntry[],
  spanStartNs: bigint,
): OwnerTimelineEntry | null {
  if (entries.length === 0) return null;

  // Linear scan — find the last entry whose startNs <= spanStartNs
  let best: OwnerTimelineEntry | null = null;
  for (const entry of entries) {
    if (entry.startNs <= spanStartNs) {
      best = entry;
    } else {
      break; // entries are sorted ascending; no point continuing
    }
  }

  // Return null when no preceding entry exists (all entries follow the span).
  // The caller leaves the span as DC/'?' — never assigns the following skill.
  return best;
}

// ─── Main enrichment function ─────────────────────────────────────────────────

/** Shape of a span row returned by the unclassified-spans query. */
interface UnclassifiedSpan {
  span_id: string;
  trace_id: string;
  parent_span_id: string | null;
  name: string;
  event_type: string | null;
  agent_name: string | null;
  skill_name: string | null;
  agent_cost_tier: string | null;
  start_ns: bigint | null;
  attributes: Record<string, unknown> | null;
  session_id: string | null;
  project_id: string | null;
  cost_source: string | null;
}

/**
 * Post-commit enrichment: classify the given newly-inserted span IDs and
 * upsert their turn_cost_facts rows.
 *
 * Called from persistNormalized immediately after the write transaction commits.
 * Must be called with the COMMITTED span IDs (those returned from the
 * `.returning({ spanId: spans.spanId })` insert, not the full input batch).
 *
 * @param db         Live EngineDb (outside any transaction — facts writes run
 *                   independently so ingest cannot be rolled back by a
 *                   classifier error).
 * @param spanIds    Span IDs that were inserted in this batch.
 */
export async function classifySpanCosts(
  db: EngineDb,
  spanIds: string[],
): Promise<void> {
  if (spanIds.length === 0) return;

  // TEST HOOK (issue #229): optional artificial latency, unset in production.
  // classifySpanCosts is fired without awaiting from persistNormalized; this
  // delay lets the deflake regression test simulate a slow CI box and prove
  // that reconciliation still converges (via flushPendingCostClassifications).
  const testDelayMs = Number(process.env["ARTH_TEST_CLASSIFY_DELAY_MS"] ?? 0);
  if (testDelayMs > 0) await new Promise((r) => setTimeout(r, testDelayMs));

  // ── Step 1: Fetch the full span rows for classification ───────────────────
  // We need attributes JSONB, agentName, skillName, eventType, etc.
  // Only fetch spans not already classified (classified_at IS NULL in facts).
  // We use the fact table's classified_at to gate re-work.
  const idLiterals = spanIds.map((id) => sql`${id}`);
  const inList = sql.join(idLiterals, sql`, `);

  const spanResult = await db.execute<Record<string, unknown>>(sql`
    SELECT
      s.span_id,
      s.trace_id,
      s.parent_span_id,
      s.name,
      s.event_type,
      s.agent_name,
      s.skill_name,
      s.agent_cost_tier,
      s.start_ns,
      s.attributes,
      t.session_id,
      t.project_id,
      t.cost_source
    FROM spans s
    JOIN traces t ON t.trace_id = s.trace_id
    WHERE s.span_id IN (${inList})
      AND NOT EXISTS (
        SELECT 1 FROM turn_cost_facts tcf
        WHERE tcf.span_id = s.span_id
          AND tcf.classified_at IS NOT NULL
      )
  `);

  const rawRows: Record<string, unknown>[] =
    (spanResult as unknown as { rows?: Record<string, unknown>[] }).rows ??
    (spanResult as unknown as Record<string, unknown>[]);
  const unclassifiedSpans: UnclassifiedSpan[] = rawRows.map((r) => r as unknown as UnclassifiedSpan);

  if (unclassifiedSpans.length === 0) return;

  // ── Step 2: Filter to cost-bearing spans only ─────────────────────────────
  // Dispatch spans excluded by primitive_type (tool_use_dispatch), not by cost.
  // Genuine zero-cost primitives persist with cost_source='zero' (EC-4).
  const costBearingSpans = unclassifiedSpans.filter((s) => {
    const attrs = s.attributes ?? {};
    if (isObserveOnly(attrs)) return false;
    const primitiveType = (attrs["primitive.type"] as string | undefined) ??
      (s.event_type ?? null);

    // Exclude dispatch spans by type
    if (primitiveType && DISPATCH_PRIMITIVE_TYPES.has(primitiveType)) return false;

    // The span must have a cost.usd attribute OR be a known cost-bearing type.
    // Spans with no cost and no cost-bearing type are lifecycle/metadata spans.
    const hasCost = typeof attrs["cost.usd"] === "number" && !Number.isNaN(attrs["cost.usd"] as number);
    const isCostBearingType = primitiveType ? COST_BEARING_PRIMITIVE_TYPES.has(primitiveType) : false;
    const hasModel = typeof attrs["model"] === "string" && (attrs["model"] as string).length > 0;

    return hasCost || isCostBearingType || hasModel;
  });

  if (costBearingSpans.length === 0) return;

  // ── Step 3: Resolve parent_primitive_id for each span (DA#1) ─────────────
  const targetSpanIds = costBearingSpans.map((s) => s.span_id);
  const parentMap = await resolveParentPrimitives(db, targetSpanIds);

  // ── Step 3.5: Build per-session owner timeline (Tier-3.5, #132) ──────────
  // Collect distinct session_ids from cost-bearing spans (null sessions skipped
  // at correlation time — no timeline entry will exist for them).
  const sessionIdsForTimeline = [...new Set(
    costBearingSpans
      .map((s) => s.session_id)
      .filter((id): id is string => id !== null && id !== undefined),
  )];
  const ownerTimeline = await buildSessionOwnerTimeline(db, sessionIdsForTimeline);

  // ── Step 4: Upsert fact rows ───────────────────────────────────────────────
  // classified_at / created_at use SQL now() (DB-side, transaction-consistent).
  // Binding a JS Date through Drizzle's sql template + postgres.js driver throws
  // "string argument must be ... Received an instance of Date".

  // Orphan-span skill inheritance: cost-bearing model turns (AssistantMessage,
  // UserAnswer) and dynamically-spawned sub-agent spans carry no skill.name of
  // their own. When the owner cascade correlates them to an active TK/UC skill,
  // we propagate that skill into spans.skill_name (NULL-only) so DAG / Story /
  // Trace / Span all render the active skill instead of scattering into /naked.
  // Collected here, applied after the fact upserts (post-commit, near-real-time).
  const spanSkillBackfills: Array<{ spanId: string; skill: string }> = [];

  for (const span of costBearingSpans) {
    const attrs = span.attributes ?? {};

    // Extract per-turn model + tokens from span attributes (written by jsonl-mapper.ts)
    const model = (attrs["model"] as string | undefined) ?? null;
    const modelTier = resolveModelTier(model);

    const inputTok = extractBigIntAttr(attrs, "input_tokens");
    const outputTok = extractBigIntAttr(attrs, "output_tokens");
    const cacheWriteTok = extractBigIntAttr(attrs, "cache_creation_input_tokens");
    const cacheReadTok = extractBigIntAttr(attrs, "cache_read_input_tokens");

    const rawCostUsd = attrs["cost.usd"];
    const costUsd = typeof rawCostUsd === "number" && Number.isFinite(rawCostUsd)
      ? rawCostUsd
      : null;

    // Determine cost_source
    let costSource: string;
    if (span.cost_source === "native_exact") {
      // Trace already has native_exact → this span's cost will be pro-rated later
      costSource = "native_exact";
    } else if (costUsd !== null && costUsd === 0) {
      costSource = "zero"; // genuine zero-cost primitive (EC-4)
    } else if (costUsd !== null && costUsd > 0) {
      costSource = "split_static"; // JSONL-synthesized per-turn cost
    } else if (attrs["cost.status"] === "unpriced") {
      // jsonl-mapper: the model has no registered rate (never a guessed tier price).
      costSource = "unpriced";
    } else {
      costSource = "expected_but_missing";
    }

    // Extract primitive classification attrs
    const primitiveType = (attrs["primitive.type"] as string | undefined) ??
      (span.event_type ?? null);
    const primitiveQualifiedName = (attrs["primitive.qualified_name"] as string | undefined) ??
      (span.skill_name ?? span.agent_name ?? span.name ?? null);
    const primitiveNamespace = (attrs["primitive.namespace"] as string | undefined) ?? null;

    // Owner resolution (5-tier)
    const primitiveOwnerAttr = attrs["primitive.owner"] as string | undefined;
    // Pass model + hasCost so Tier-4.5 (DC) can detect genuine naked-prompting turns.
    // F2: use > 0 (not >= 0) — a zero-cost turn is recorded with cost_source='zero'
    // and must stay '?' (it already gets its own cost_source marker). A zero-cost
    // turn must never be promoted to DC, which would claim $0 of "direct conversation
    // spend" and misrepresent the honesty semantics of the DC bucket.
    const hasCostForDc = costUsd !== null && costUsd > 0;
    let { owner, ownerBucket, registryVersion, ownerSource } = resolveOwner(
      primitiveOwnerAttr,
      span.skill_name,
      span.agent_name,
      span.event_type,
      span.name,
      model,
      hasCostForDc,
    );

    // Tier-3.5: active-skill correlation (#132)
    // If the 5-tier cascade left this span as '?' or 'DC' AND it has no explicit
    // primitive.owner attribute (we must not override real attribution),
    // attempt to correlate it to the active skill at this span's timestamp.
    //
    // 'DC' (direct conversation) is also eligible for correlation: a naked turn
    // that DOES have a preceding active skill should be attributed to that skill
    // (Tier-3.5 wins over Tier-4.5). Only when Tier-3.5 finds no active skill
    // does the span remain DC (the naked-prompting case).
    if (
      (ownerBucket === "?" || ownerBucket === "DC") &&
      !primitiveOwnerAttr &&
      span.session_id !== null &&
      span.session_id !== undefined &&
      span.start_ns !== null &&
      span.start_ns !== undefined
    ) {
      const sessionEntries = ownerTimeline.get(span.session_id);
      if (sessionEntries && sessionEntries.length > 0) {
        // Ensure start_ns is a BigInt (postgres driver may return as string).
        // F4: if start_ns is null or non-numeric, skip correlation entirely —
        // never forge BigInt(0) (epoch) which would corrupt nearest-preceding logic.
        let spanStartNs: bigint | null = null;
        if (typeof span.start_ns === "bigint") {
          spanStartNs = span.start_ns;
        } else {
          const s = String(span.start_ns).trim();
          if (/^\d+$/.test(s)) spanStartNs = BigInt(s);
          // else: leave null — invalid start_ns, skip correlation below
        }

        if (spanStartNs !== null) {
          const activeEntry = findActiveOwner(sessionEntries, spanStartNs);
          // F3: only propagate real skill-owner buckets (TK/CC/3P/UC).
          // Exclude '?' (unresolved) AND 'DC' — a DC-bucketed timeline entry is a
          // Direct-Conversation turn, not a skill, so inheriting it as 'correlated'
          // would be incoherent ("inherited a skill" but the timeline entry is DC).
          const REAL_SKILL_BUCKETS = new Set<OwnerBucket>(["TK", "CC", "3P", "UC"]);
          if (activeEntry !== null && REAL_SKILL_BUCKETS.has(activeEntry.ownerBucket)) {
            owner = activeEntry.owner;
            ownerBucket = activeEntry.ownerBucket;
            registryVersion = activeEntry.registryVersion;
            // Tier-3.5 correlation — mark as 'correlated' so the dashboard can distinguish
            // this from directly-owned cost (UX honesty, migration 0011).
            ownerSource = "correlated";
            // qualified_name / namespace are inherited via resolvedPrimitiveQualifiedName
            // and resolvedPrimitiveNamespace computed below.
          }
          // else: spanStartNs is valid but no preceding real-skill owner found;
          // span keeps its DC/'?' classification.
        }
        // else: invalid/missing start_ns — cannot do temporal correlation; leave as DC/'?'.
      }
    }

    // Resolve inherited qualified name: if span has none, inherit from correlated skill
    const resolvedPrimitiveQualifiedName: string | null = primitiveQualifiedName ??
      (() => {
        if (
          ownerBucket !== "?" &&
          !primitiveOwnerAttr &&
          span.session_id !== null &&
          span.session_id !== undefined
        ) {
          const sessionEntries = ownerTimeline.get(span.session_id);
          if (sessionEntries && sessionEntries.length > 0 && span.start_ns !== null && span.start_ns !== undefined) {
            // F4: skip inheritance when start_ns is invalid; never use BigInt(0).
            let spanStartNs: bigint | null = null;
            if (typeof span.start_ns === "bigint") {
              spanStartNs = span.start_ns;
            } else {
              const s = String(span.start_ns).trim();
              if (/^\d+$/.test(s)) spanStartNs = BigInt(s);
            }
            if (spanStartNs !== null) {
              const activeEntry = findActiveOwner(sessionEntries, spanStartNs);
              return activeEntry?.qualifiedName ?? null;
            }
          }
        }
        return null;
      })();

    const resolvedPrimitiveNamespace: string | null = primitiveNamespace ??
      (() => {
        if (
          ownerBucket !== "?" &&
          !primitiveOwnerAttr &&
          span.session_id !== null &&
          span.session_id !== undefined
        ) {
          const sessionEntries = ownerTimeline.get(span.session_id);
          if (sessionEntries && sessionEntries.length > 0 && span.start_ns !== null && span.start_ns !== undefined) {
            // F4: skip inheritance when start_ns is invalid; never use BigInt(0).
            let spanStartNs: bigint | null = null;
            if (typeof span.start_ns === "bigint") {
              spanStartNs = span.start_ns;
            } else {
              const s = String(span.start_ns).trim();
              if (/^\d+$/.test(s)) spanStartNs = BigInt(s);
            }
            if (spanStartNs !== null) {
              const activeEntry = findActiveOwner(sessionEntries, spanStartNs);
              return activeEntry?.namespace ?? null;
            }
          }
        }
        return null;
      })();

    const parentPrimitiveId = parentMap.get(span.span_id) ?? null;

    // Queue skill inheritance for orphan spans (NULL own skill_name) that the
    // cascade resolved to a real TK/UC skill. canonicalSkillName strips any
    // namespace/derivation prefix so the column stays single-format.
    const inheritedSkill = canonicalSkillName(resolvedPrimitiveQualifiedName);
    if (
      inheritedSkill &&
      (ownerBucket === "TK" || ownerBucket === "UC") &&
      (span.skill_name === null || span.skill_name === undefined || span.skill_name === "")
    ) {
      spanSkillBackfills.push({ spanId: span.span_id, skill: inheritedSkill });
    }

    // Upsert-update (DA#3): ON CONFLICT (span_id) DO UPDATE so re-ingest
    // updates the row if cost changes (e.g. native_exact arrives after split_static).
    await db.execute(sql`
      INSERT INTO turn_cost_facts (
        span_id,
        trace_id,
        session_id,
        project_id,
        primitive_type,
        primitive_qualified_name,
        primitive_namespace,
        parent_primitive_id,
        owner,
        owner_bucket,
        owner_source,
        registry_version,
        model,
        model_tier,
        input_tok,
        output_tok,
        cache_write_tok,
        cache_read_tok,
        cost_usd,
        cost_source,
        start_unix_ns,
        classified_at,
        created_at
      ) VALUES (
        ${span.span_id},
        ${span.trace_id},
        ${span.session_id},
        ${span.project_id},
        ${primitiveType},
        ${resolvedPrimitiveQualifiedName},
        ${resolvedPrimitiveNamespace},
        ${parentPrimitiveId},
        ${owner},
        ${ownerBucket},
        ${ownerSource},
        ${registryVersion},
        ${model},
        ${modelTier},
        ${inputTok !== null ? inputTok.toString() : null}::bigint,
        ${outputTok !== null ? outputTok.toString() : null}::bigint,
        ${cacheWriteTok !== null ? cacheWriteTok.toString() : null}::bigint,
        ${cacheReadTok !== null ? cacheReadTok.toString() : null}::bigint,
        ${costUsd},
        ${costSource},
        ${span.start_ns !== null ? span.start_ns.toString() : null}::bigint,
        now(),
        now()
      )
      ON CONFLICT (span_id) DO UPDATE SET
        owner               = EXCLUDED.owner,
        owner_bucket        = EXCLUDED.owner_bucket,
        owner_source        = EXCLUDED.owner_source,
        registry_version    = COALESCE(EXCLUDED.registry_version, turn_cost_facts.registry_version),
        model               = COALESCE(EXCLUDED.model, turn_cost_facts.model),
        model_tier          = COALESCE(EXCLUDED.model_tier, turn_cost_facts.model_tier),
        input_tok           = COALESCE(EXCLUDED.input_tok, turn_cost_facts.input_tok),
        output_tok          = COALESCE(EXCLUDED.output_tok, turn_cost_facts.output_tok),
        cache_write_tok     = COALESCE(EXCLUDED.cache_write_tok, turn_cost_facts.cache_write_tok),
        cache_read_tok      = COALESCE(EXCLUDED.cache_read_tok, turn_cost_facts.cache_read_tok),
        cost_usd            = EXCLUDED.cost_usd,
        cost_source         = EXCLUDED.cost_source,
        parent_primitive_id = COALESCE(EXCLUDED.parent_primitive_id, turn_cost_facts.parent_primitive_id),
        classified_at       = now()
    `);
  }

  // ── Step 4.5: Apply orphan-span skill inheritance (NULL-only) ──────────────
  // Never overwrites a span's own skill — WHERE skill_name IS NULL guards that.
  for (const { spanId, skill } of spanSkillBackfills) {
    await db.execute(sql`
      UPDATE spans SET skill_name = ${skill}
      WHERE span_id = ${spanId} AND skill_name IS NULL
    `);
  }

  // ── Step 5: Pro-rate native total for traces that now have native_exact ────
  // Collect unique trace IDs that have native_exact and run the pro-rate update.
  // We check the trace table directly to avoid false-positives from the span's
  // cost_source field (which reflects what the trace had at query time).
  const traceIdsWithNativeExact = new Set<string>();
  for (const span of costBearingSpans) {
    if (span.cost_source === "native_exact") {
      traceIdsWithNativeExact.add(span.trace_id);
    }
  }

  for (const traceId of traceIdsWithNativeExact) {
    try {
      await proRateNativeTotal(db, traceId);
    } catch (err) {
      // Pro-rate errors are non-fatal — fact rows remain at split_static cost.
      // The reconciliation delta badge will surface the discrepancy.
      console.error(
        `[classify-owner] pro-rate failed for trace ${traceId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

// ─── Helper: extract bigint from attrs (stored as intValue string in OTLP) ────

/**
 * Extract a BigInt token count from a span attributes JSONB object.
 * OTLP intValues arrive as numeric strings; direct numbers are also accepted.
 * Returns null when the field is absent or non-numeric.
 */
function extractBigIntAttr(
  attrs: Record<string, unknown>,
  key: string,
): bigint | null {
  const v = attrs[key];
  if (v == null) return null;
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isInteger(v) && Number.isFinite(v)) {
    return BigInt(Math.trunc(v));
  }
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (/^\d+$/.test(trimmed)) return BigInt(trimmed);
  }
  return null;
}
