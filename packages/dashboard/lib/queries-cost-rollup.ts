/**
 * queries-cost-rollup.ts
 *
 * Phase 3.5 — self-cost GROUP BY query over turn_cost_facts.
 * Answers both paying questions:
 *   "toolkit vs CC" -> GROUP BY owner_bucket
 *   "which model burns budget" -> GROUP BY model_tier
 *
 * Phase 4 additions:
 *   - rollupCost() — generic parameterized GROUP BY across all dimensions
 *   - computeReconciliation() — EC-7 delta badge + DA#7 unpriced + DA#5 mixed-registry
 *   - Cross-session rollup helpers (project-level, cross-session owner summary)
 *   - Session->project drill convenience wrappers
 *
 * Grain: self-cost only (not inclusive/recursive). The recursive CTE for
 * inclusive rollup (EC-2, outermost owner) is built in Phase 5 adjacent to
 * the drill UI (PM decision, plan line 59).
 *
 * All GROUP BYs are index-backed via tcf_* indexes (EC-10).
 * The query is safe to call with an empty table — it returns [] gracefully.
 */
import "server-only";

import { sql } from "drizzle-orm";
import { traces, turnCostFacts } from "./traces-schema";
import { getDb } from "./db";
import type { EngineDb } from "./db";
import { repricedFactCostSql, repricedFactSourceSql } from "./reprice-facts";

// ─── Public types ─────────────────────────────────────────────────────────────

/** Owner bucket values — mirrors engine classifier output. */
export type OwnerBucket = "TK" | "CC" | "3P" | "UC" | "DC" | "?";

/**
 * A single cell in the owner x model cross-tab.
 * One row per (owner_bucket, model_tier) pair observed in the session.
 */
export interface OwnerModelCell {
  ownerBucket: OwnerBucket;
  /** opus | sonnet | haiku | codex-1 | gemini-* | custom | null */
  modelTier: string | null;
  /** Total cost in USD for this (owner, model) cell. */
  costUsd: number | null;
  /**
   * Correlated-only cost within this cell (owner_source='correlated', migration 0011).
   * NULL when the column is absent (pre-migration rows) or no correlated rows exist.
   */
  correlatedCostUsd: number | null;
  inputTok: number;
  outputTok: number;
  /** DA#4: cache_creation rate (cacheWrite) */
  cacheWriteTok: number;
  /** DA#4: cache_read rate (cacheRead) */
  cacheReadTok: number;
  factCount: number;
}

/** Row-level totals for a single owner bucket (sum across all model tiers). */
export interface OwnerTotalRow {
  ownerBucket: OwnerBucket;
  costUsd: number | null;
  /**
   * Subset of costUsd that was attributed via Tier-3.5 active-skill correlation (#132).
   * Non-null only after migration 0011. Use this to render "TK $X ($Y via active skill)"
   * and distinguish correlated attribution from directly-owned cost (UX honesty).
   * NULL means the column is absent from the DB (pre-migration rows).
   */
  correlatedCostUsd: number | null;
  inputTok: number;
  outputTok: number;
  cacheWriteTok: number;
  cacheReadTok: number;
  factCount: number;
}

/** Full result shape returned by getSessionOwnerCostRollup. */
export interface SessionOwnerCostRollup {
  cells: OwnerModelCell[];
  ownerTotals: OwnerTotalRow[];
  modelTotals: Array<{ modelTier: string | null; costUsd: number | null; factCount: number }>;
  grandTotalCostUsd: number | null;
  grandTotalFactCount: number;
  /** True when COUNT(DISTINCT registry_version) > 1 — DA#5 mixed-registry warning. */
  mixedRegistry: boolean;
  /** Distinct registry versions (for EC-8 staleness badge). */
  registryVersions: number[];
  /** True when any row has owner_bucket = '?' and classified_at IS NOT NULL. */
  hasUnattributed: boolean;
}

/**
 * Derive the owner×model cost cross-tab from the (already native-first) DAG nodes,
 * so the Cost Attribution panel can NEVER disagree with the DAG. Each node carries
 * authoritative cost (queries-agent-dag's native-first override), a per-model split,
 * and owner-from-kind. This replaces the turn_cost_facts-based rollup in the UI,
 * which over-counts (token estimate) and mis-owns (model spans → TK). When the dag
 * itself fell back to the estimate (no native cost), this mirrors that — the two
 * views stay consistent either way.
 */
export function deriveOwnerRollupFromDag(
  nodes: ReadonlyArray<{
    ownerBucket: string | null;
    costUsd: number | null;
    perModelCost: ReadonlyArray<{ modelTier: string | null; costUsd: number }> | null;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
  }>,
): SessionOwnerCostRollup {
  const cells = new Map<string, OwnerModelCell>();
  const owners = new Map<string, OwnerTotalRow>();
  const models = new Map<string | null, { costUsd: number; factCount: number }>();
  let grand = 0;
  let grandFacts = 0;
  const round = (v: number) => Math.round(v * 10_000) / 10_000;

  for (const n of nodes) {
    if (n.costUsd == null || n.costUsd <= 0) continue;
    const owner = (n.ownerBucket ?? "?") as OwnerBucket;
    const perModel = n.perModelCost && n.perModelCost.length > 0
      ? n.perModelCost
      : [{ modelTier: null, costUsd: n.costUsd }];
    for (const pm of perModel) {
      const key = `${owner}|${pm.modelTier ?? ""}`;
      const cell = cells.get(key) ?? {
        ownerBucket: owner, modelTier: pm.modelTier, costUsd: 0,
        correlatedCostUsd: null, inputTok: 0, outputTok: 0,
        cacheWriteTok: 0, cacheReadTok: 0, factCount: 0,
      };
      cell.costUsd = (cell.costUsd ?? 0) + pm.costUsd;
      cell.factCount += 1;
      cells.set(key, cell);
      const m = models.get(pm.modelTier) ?? { costUsd: 0, factCount: 0 };
      m.costUsd += pm.costUsd; m.factCount += 1;
      models.set(pm.modelTier, m);
      grand += pm.costUsd; grandFacts += 1;
    }
    const ot = owners.get(owner) ?? {
      ownerBucket: owner, costUsd: 0, correlatedCostUsd: null,
      inputTok: 0, outputTok: 0, cacheWriteTok: 0, cacheReadTok: 0, factCount: 0,
    };
    ot.costUsd = (ot.costUsd ?? 0) + n.costUsd;
    ot.inputTok += n.inputTokens ?? 0;
    ot.outputTok += n.outputTokens ?? 0;
    ot.cacheReadTok += n.cacheReadTokens ?? 0;
    ot.cacheWriteTok += n.cacheWriteTokens ?? 0;
    ot.factCount += 1;
    owners.set(owner, ot);
  }

  return {
    cells: [...cells.values()].map((c) => ({ ...c, costUsd: c.costUsd == null ? null : round(c.costUsd) })),
    ownerTotals: [...owners.values()].map((o) => ({ ...o, costUsd: o.costUsd == null ? null : round(o.costUsd) })),
    modelTotals: [...models.entries()].map(([modelTier, v]) => ({ modelTier, costUsd: round(v.costUsd), factCount: v.factCount })),
    grandTotalCostUsd: grand > 0 ? round(grand) : null,
    grandTotalFactCount: grandFacts,
    mixedRegistry: false,
    registryVersions: [],
    hasUnattributed: owners.has("?"),
  };
}

// ─── Raw row shapes from Drizzle queries ──────────────────────────────────────

interface CellRaw {
  ownerBucket: string | null;
  modelTier: string | null;
  costUsd: number | null;
  /** postgres-js serialises bigint SUM as a string */
  inputTok: string | null;
  outputTok: string | null;
  cacheWriteTok: string | null;
  cacheReadTok: string | null;
  factCount: number;
  /** Correlated-only cost (owner_source='correlated', migration 0011). NULL on pre-migration rows. */
  correlatedCostUsd: number | null;
}

interface RegistryRaw {
  registryVersion: number | null;
}

interface UnattributedRaw {
  hasUnattributed: boolean;
}

// ─── Query ────────────────────────────────────────────────────────────────────

/**
 * Fetch the owner x model self-cost rollup for a single session.
 * Runs three parallel GROUP BYs, all index-backed via tcf_session_owner_model_idx.
 * Returns null when the table is empty or inaccessible (graceful degradation).
 *
 * @param sessionId  Session ID to query.
 * @param dbOverride Optional DB connection override (useful for tests).
 */
export async function getSessionOwnerCostRollup(
  sessionId: string,
  dbOverride?: EngineDb,
): Promise<SessionOwnerCostRollup | null> {
  try {
    const db = dbOverride ?? getDb();

    // (1) Cell query: GROUP BY owner_bucket, model_tier
    // correlatedCostUsd: SUM where owner_source='correlated' (migration 0011).
    // FILTER clause is standard SQL and supported by PostgreSQL 9.4+.
    // Returns NULL for cells with no correlated rows (FILTER eliminates all rows → SUM returns NULL).
    const cellQuery = db
      .select({
        ownerBucket: turnCostFacts.ownerBucket,
        modelTier: turnCostFacts.modelTier,
        // Re-priced on read by exact model id (reprice-facts.ts); stored cost_usd is not rewritten.
        costUsd: sql<number | null>`SUM(${repricedFactCostSql()})`,
        correlatedCostUsd: sql<number | null>`SUM(${repricedFactCostSql()}) FILTER (WHERE ${turnCostFacts.ownerSource} = 'correlated')`,
        inputTok: sql<string>`SUM(COALESCE(${turnCostFacts.inputTok}, 0))`,
        outputTok: sql<string>`SUM(COALESCE(${turnCostFacts.outputTok}, 0))`,
        cacheWriteTok: sql<string>`SUM(COALESCE(${turnCostFacts.cacheWriteTok}, 0))`,
        cacheReadTok: sql<string>`SUM(COALESCE(${turnCostFacts.cacheReadTok}, 0))`,
        factCount: sql<number>`COUNT(*)::int`,
      })
      .from(turnCostFacts)
      .where(
        sql`${turnCostFacts.sessionId} = ${sessionId}
          AND ${turnCostFacts.classifiedAt} IS NOT NULL`,
      )
      .groupBy(turnCostFacts.ownerBucket, turnCostFacts.modelTier);

    // (2) Registry metadata: distinct versions for EC-8 + DA#5
    const registryMetaQuery = db
      .select({
        registryVersion: turnCostFacts.registryVersion,
      })
      .from(turnCostFacts)
      .where(
        sql`${turnCostFacts.sessionId} = ${sessionId}
          AND ${turnCostFacts.classifiedAt} IS NOT NULL`,
      )
      .groupBy(turnCostFacts.registryVersion);

    // (3) Unattributed check: any owner_bucket = '?'
    const unattributedQuery = db
      .select({
        hasUnattributed: sql<boolean>`EXISTS (
          SELECT 1 FROM turn_cost_facts
          WHERE session_id = ${sessionId}
            AND classified_at IS NOT NULL
            AND owner_bucket = '?'
        )`,
      })
      .from(turnCostFacts)
      .limit(1);

    const [rawCells, rawRegistry, rawUnattributed] = await Promise.all([
      cellQuery,
      registryMetaQuery,
      unattributedQuery,
    ]);

    // Cast to concrete types (Drizzle infers any[] when .groupBy is used without
    // primary table columns selected alongside sql<> aggregates)
    const cellRows = rawCells as unknown as CellRaw[];
    const registryRows = rawRegistry as unknown as RegistryRaw[];
    const unattributedRows = rawUnattributed as unknown as UnattributedRaw[];

    // Empty table or no classified rows yet — degrade gracefully.
    // Note: correlatedCostUsd lives in OwnerTotalRow (per-bucket), not at the top level.
    if (cellRows.length === 0) {
      return {
        cells: [],
        ownerTotals: [],
        modelTotals: [],
        grandTotalCostUsd: null,
        grandTotalFactCount: 0,
        mixedRegistry: false,
        registryVersions: [],
        hasUnattributed: false,
      };
    }

    // Materialise cells

    const cells: OwnerModelCell[] = cellRows.map((r) => {
      const costUsd = r.costUsd;
      // correlatedCostUsd: NULL when no correlated rows in this cell (SUM FILTER returns NULL).
      // Keep as null — caller checks null vs 0 to distinguish "none correlated" from "zero correlated".
      // F5: clamp correlatedCostUsd to never exceed costUsd for this cell — prevents the UI
      // showing "$X via active skill" next to a total that is smaller than X.
      let correlatedCostUsd = r.correlatedCostUsd ?? null;
      if (correlatedCostUsd !== null && costUsd !== null && correlatedCostUsd > costUsd) {
        correlatedCostUsd = costUsd;
      }
      return {
        ownerBucket: (r.ownerBucket ?? "?") as OwnerBucket,
        modelTier: r.modelTier,
        costUsd,
        correlatedCostUsd,
        // postgres-js returns bigint SUM as strings; Number() is safe up to ~9e15
        inputTok: Number(r.inputTok ?? 0),
        outputTok: Number(r.outputTok ?? 0),
        cacheWriteTok: Number(r.cacheWriteTok ?? 0),
        cacheReadTok: Number(r.cacheReadTok ?? 0),
        factCount: r.factCount,
      };
    });

    // Row totals (owner_bucket axis)

    const ownerTotalMap = new Map<string, OwnerTotalRow>();
    for (const cell of cells) {
      const existing = ownerTotalMap.get(cell.ownerBucket);
      if (!existing) {
        ownerTotalMap.set(cell.ownerBucket, {
          ownerBucket: cell.ownerBucket,
          costUsd: cell.costUsd,
          // correlatedCostUsd: accumulate only when non-null; null means "no correlated rows"
          correlatedCostUsd: cell.correlatedCostUsd,
          inputTok: cell.inputTok,
          outputTok: cell.outputTok,
          cacheWriteTok: cell.cacheWriteTok,
          cacheReadTok: cell.cacheReadTok,
          factCount: cell.factCount,
        });
      } else {
        existing.costUsd = (existing.costUsd ?? 0) + (cell.costUsd ?? 0);
        // Treat null as 0 when accumulating; keep null only when no model tier in this bucket had correlated cost.
        if (cell.correlatedCostUsd !== null) {
          existing.correlatedCostUsd = (existing.correlatedCostUsd ?? 0) + cell.correlatedCostUsd;
        }
        // F5: after accumulation, clamp row-level correlatedCostUsd to never exceed costUsd.
        if (existing.correlatedCostUsd !== null && existing.costUsd !== null && existing.correlatedCostUsd > existing.costUsd) {
          existing.correlatedCostUsd = existing.costUsd;
        }
        existing.inputTok += cell.inputTok;
        existing.outputTok += cell.outputTok;
        existing.cacheWriteTok += cell.cacheWriteTok;
        existing.cacheReadTok += cell.cacheReadTok;
        existing.factCount += cell.factCount;
      }
    }
    // Owner display order: TK -> CC -> 3P -> UC -> DC -> ?
    const OWNER_ORDER: OwnerBucket[] = ["TK", "CC", "3P", "UC", "DC", "?"];
    const ownerTotals: OwnerTotalRow[] = Array.from(ownerTotalMap.values()).sort(
      (a, b) =>
        OWNER_ORDER.indexOf(a.ownerBucket) - OWNER_ORDER.indexOf(b.ownerBucket) ||
        a.ownerBucket.localeCompare(b.ownerBucket),
    );

    // Column totals (model_tier axis)

    const modelTotalMap = new Map<string | null, { costUsd: number | null; factCount: number }>();
    for (const cell of cells) {
      const key = cell.modelTier;
      const existing = modelTotalMap.get(key);
      if (!existing) {
        modelTotalMap.set(key, { costUsd: cell.costUsd, factCount: cell.factCount });
      } else {
        existing.costUsd = (existing.costUsd ?? 0) + (cell.costUsd ?? 0);
        existing.factCount += cell.factCount;
      }
    }
    const MODEL_ORDER = ["opus", "sonnet", "haiku"];
    const modelTotals = Array.from(modelTotalMap.entries())
      .map(([modelTier, v]) => ({ modelTier, ...v }))
      .sort((a, b): number => {
        if (a.modelTier === null && b.modelTier !== null) return 1;
        if (b.modelTier === null && a.modelTier !== null) return -1;
        const ai = MODEL_ORDER.indexOf(a.modelTier ?? "");
        const bi = MODEL_ORDER.indexOf(b.modelTier ?? "");
        if (ai !== -1 && bi !== -1) return ai - bi;
        if (ai !== -1) return -1;
        if (bi !== -1) return 1;
        return (a.modelTier ?? "").localeCompare(b.modelTier ?? "");
      });

    // Grand total

    let grandTotalCostUsd: number | null = null;
    let grandTotalFactCount = 0;
    for (const cell of cells) {
      grandTotalCostUsd = (grandTotalCostUsd ?? 0) + (cell.costUsd ?? 0);
      grandTotalFactCount += cell.factCount;
    }

    // Registry metadata

    const registryVersions: number[] = registryRows
      .map((r) => r.registryVersion)
      .filter((v): v is number => v !== null)
      .sort((a, b) => a - b);
    const mixedRegistry = registryVersions.length > 1;

    // Unattributed flag

    const hasUnattributed = Boolean(unattributedRows[0]?.hasUnattributed);

    return {
      cells,
      ownerTotals,
      modelTotals,
      grandTotalCostUsd,
      grandTotalFactCount,
      mixedRegistry,
      registryVersions,
      hasUnattributed,
    };
  } catch {
    // DB error — degrade gracefully, never crash the session page
    return null;
  }
}

// ─── Per-skill cost from native cost metrics (accurate metric→skill correlation) ─
//
// turn_cost_facts is empty for sessions whose cost is emitted only at the metric
// level (claude_code.cost.usage) and never as per-span cost. This attributes every
// REAL cost datapoint to the skill that was active at its timestamp (nearest-
// preceding skill span). EXACT: the rows sum to the session's true native total —
// no estimation, no fabrication. Fixes "No attributed turns yet" for these sessions.

export interface SkillCostRow {
  skill: string;          // skill_name, or '(no skill)' for pre-skill / naked turns
  model: string | null;   // raw model name from the cost metric
  datapoints: number;     // real cost datapoints attributed
  costUsd: number;
}

export interface SkillCostAttribution {
  rows: SkillCostRow[];
  totalUsd: number;
}

export async function getSessionSkillCost(
  sessionId: string,
  dbOverride?: EngineDb,
): Promise<SkillCostAttribution> {
  try {
    const db = dbOverride ?? getDb();
    const result = await db.execute(sql`
      WITH cost_points AS (
        SELECT time_unix_nano AS ts, model, COALESCE(value_double, value_int) AS cost
        FROM metrics
        WHERE session_id_attr = ${sessionId}
          AND metric_name = 'claude_code.cost.usage'
          AND COALESCE(value_double, value_int) > 0
      )
      SELECT
        COALESCE((
          SELECT s.skill_name FROM spans s JOIN traces t ON t.trace_id = s.trace_id
          WHERE t.session_id = ${sessionId}
            AND s.skill_name IS NOT NULL
            -- Exclude lifecycle/bookkeeping names that classify-owner stamps onto
            -- synthesized spans (assistant.message turns, user prompts) — they're
            -- not skills; correlate cost to the REAL active skill instead.
            AND s.skill_name NOT IN ('assistant.message','user.prompt','user.answer',
                                     'session.start','session.response','session.end')
            AND s.start_ns <= cp.ts
          ORDER BY s.start_ns DESC, s.span_id DESC LIMIT 1
        ), '(no skill)') AS skill,
        cp.model AS model,
        COUNT(*)::int AS datapoints,
        SUM(cp.cost)::float8 AS cost_usd
      FROM cost_points cp
      GROUP BY 1, 2
      ORDER BY cost_usd DESC
    `);

    const raw = (((result as { rows?: unknown[] }).rows ?? (result as unknown[])) as Array<{
      skill: string; model: string | null; datapoints: number | string; cost_usd: number | string;
    }>);
    const rows: SkillCostRow[] = raw.map((r) => ({
      skill: r.skill,
      model: r.model,
      datapoints: Number(r.datapoints),
      costUsd: Number(r.cost_usd),
    }));
    return { rows, totalUsd: rows.reduce((s, r) => s + r.costUsd, 0) };
  } catch {
    return { rows: [], totalUsd: 0 };
  }
}

// ─── Phase 4: parameterized rollupCost ───────────────────────────────────────

/**
 * Which dimensions the rollup should GROUP BY.
 * Any non-empty subset; all dimension keys are backed by tcf_* indexes.
 */
export type RollupDimension =
  | "owner_bucket"
  | "model_tier"
  | "model"
  | "primitive_type"
  | "primitive_qualified_name"
  | "session_id"
  | "project_id";

/**
 * Optional equality filters applied as WHERE clauses before aggregation.
 * All filters are AND-combined. Omit a key to leave it unrestricted.
 * Array values produce an IN list.
 */
export interface RollupFilters {
  sessionId?: string | string[];
  projectId?: string | string[];
  ownerBucket?: string | string[];
  modelTier?: string | string[];
  primitiveType?: string | string[];
  primitiveQualifiedName?: string | string[];
}

/**
 * Cost attribution mode.
 *
 * "self" — each primitive's own cost only (direct spend).
 *
 * "inclusive" (EC-2) — a primitive's own cost PLUS all descendant costs,
 * propagated up via the parent_primitive_id ancestry chain in turn_cost_facts.
 * The recursive CTE walks parent_primitive_id upward; the ROOT's owner_bucket
 * wins for every descendant row (outermost owner attribution).
 * Note: parent_primitive_id is only populated for sessions ingested after
 * Phase 3 classify-owner.ts landed; older rows behave like "self" mode.
 */
export type RollupMode = "self" | "inclusive";

export interface RollupParams {
  /** Dimensions to GROUP BY (any combination). Empty = grand total. */
  groupBy: RollupDimension[];
  /** Optional equality filters (AND-combined). */
  filters?: RollupFilters;
  /** @default "self" */
  mode?: RollupMode;
  /** Override the DB connection (useful for tests). */
  db?: EngineDb;
}

export interface RollupRow {
  ownerBucket: string | null;
  modelTier: string | null;
  model: string | null;
  primitiveType: string | null;
  primitiveQualifiedName: string | null;
  sessionId: string | null;
  projectId: string | null;
  rowCount: number;
  costUsd: number;
  inputTok: bigint;
  outputTok: bigint;
  cacheWriteTok: bigint;
  cacheReadTok: bigint;
}

// ─── Reconciliation types ─────────────────────────────────────────────────────

export type ReconciliationStatus =
  | "ok" // |delta| <= 1% or $0.01 absolute
  | "amber" // beyond tolerance
  | "no_native" // traces.cost_usd unavailable
  | "no_facts" // fact table has no rows for this scope
  | "unpriced"; // a fact's exact model id has no rate-card entry

export interface UnpricedModelDetail {
  /** Exact model id with no registered rate (packages/shared/src/model-rates.ts RATE_CARD). */
  model: string;
  rowCount: number;
}

export interface ReconciliationResult {
  status: ReconciliationStatus;
  /** Native reference total from traces.cost_usd SUM (null when not available). */
  nativeTotalUsd: number | null;
  /** SUM of turn_cost_facts.cost_usd for the scoped rows. */
  factSumUsd: number;
  /** Fractional delta: (nativeTotal - factSum) / nativeTotal; null when no native. */
  deltaPct: number | null;
  /** Absolute delta in USD; null when no native. */
  deltaUsd: number | null;
  /** DA#5: true when COUNT(DISTINCT registry_version) > 1 for the scoped rows. */
  mixedRegistry: boolean;
  /** DA#7: exact model ids observed in facts with no rate-card entry. */
  unpricedModels: UnpricedModelDetail[];
  /** EC-8: maximum registry_version seen in the scoped rows (for staleness badge). */
  maxRegistryVersion: number | null;
}

// ─── Internal SQL helpers ─────────────────────────────────────────────────────

function makeFilterParts(
  filters: RollupFilters | undefined,
): ReturnType<typeof sql>[] {
  if (!filters) return [];
  const parts: ReturnType<typeof sql>[] = [];

  const addFilter = (
    colExpr: ReturnType<typeof sql>,
    value: string | string[] | undefined,
  ) => {
    if (!value) return;
    if (Array.isArray(value)) {
      if (value.length === 0) return;
      if (value.length === 1) {
        parts.push(sql`${colExpr} = ${value[0]}`);
      } else {
        const placeholders = value.map((v) => sql`${v}`);
        parts.push(sql`${colExpr} IN (${sql.join(placeholders, sql`, `)})`);
      }
    } else {
      parts.push(sql`${colExpr} = ${value}`);
    }
  };

  addFilter(sql`${turnCostFacts.sessionId}`, filters.sessionId);
  addFilter(sql`${turnCostFacts.projectId}`, filters.projectId);
  addFilter(sql`${turnCostFacts.ownerBucket}`, filters.ownerBucket);
  addFilter(sql`${turnCostFacts.modelTier}`, filters.modelTier);
  addFilter(sql`${turnCostFacts.primitiveType}`, filters.primitiveType);
  addFilter(
    sql`${turnCostFacts.primitiveQualifiedName}`,
    filters.primitiveQualifiedName,
  );

  return parts;
}

function dimensionSql(dim: RollupDimension): ReturnType<typeof sql> {
  switch (dim) {
    case "owner_bucket":
      return sql`${turnCostFacts.ownerBucket}`;
    case "model_tier":
      return sql`${turnCostFacts.modelTier}`;
    case "model":
      return sql`${turnCostFacts.model}`;
    case "primitive_type":
      return sql`${turnCostFacts.primitiveType}`;
    case "primitive_qualified_name":
      return sql`${turnCostFacts.primitiveQualifiedName}`;
    case "session_id":
      return sql`${turnCostFacts.sessionId}`;
    case "project_id":
      return sql`${turnCostFacts.projectId}`;
  }
}

// ─── rollupCost ───────────────────────────────────────────────────────────────

/**
 * Parameterized GROUP BY rollup over `turn_cost_facts` (self-cost, Phase 4).
 *
 * Dimensions: any combination of owner_bucket, model_tier, model,
 * primitive_type, primitive_qualified_name, session_id, project_id.
 * All aggregation pushed to Postgres — no client-side recompute (EC-10).
 *
 * Cross-session rollup: omit session_id from both groupBy and filters.
 * Session->project drill: include project_id in groupBy, filter by sessionId.
 *
 * @example
 * // owner x model cross-tab for a single session
 * await rollupCost({ groupBy: ["owner_bucket", "model_tier"], filters: { sessionId: "sess-abc" } });
 *
 * @example
 * // cross-session owner summary for a project
 * await rollupCost({ groupBy: ["owner_bucket"], filters: { projectId: "/my/project" } });
 */
export async function rollupCost(params: RollupParams): Promise<RollupRow[]> {
  const db = params.db ?? getDb();
  const { groupBy, filters, mode = "self" } = params;
  const dimSet = new Set(groupBy);

  const filterParts = makeFilterParts(filters);
  const whereClause =
    filterParts.length > 0 ? sql`WHERE ${sql.join(filterParts, sql` AND `)}` : sql``;

  const groupByExprs = groupBy.map(dimensionSql);
  const groupByClause =
    groupByExprs.length > 0 ? sql`GROUP BY ${sql.join(groupByExprs, sql`, `)}` : sql``;

  // ─── Inclusive mode: recursive CTE (EC-2 outermost owner) ────────────────
  // Walk parent_primitive_id upward from every leaf fact row to find the ROOT
  // ancestor and propagate its owner_bucket down to all descendants.
  // Rows without a parent_primitive_id are their own root (self-root, self-owned).
  // Note: parent_primitive_id is populated only for Phase-3+ classified rows.
  // For older rows the CTE behaves identically to "self" mode.
  if (mode === "inclusive") {
    // In inclusive mode, dimensions that reference per-row columns (model, model_tier,
    // primitive_type, primitive_qualified_name) are resolved from the LEAF row so that
    // each primitive's own identity is preserved in the output; only owner_bucket is
    // replaced with the root ancestor's bucket.
    const ownerBucketSel = dimSet.has("owner_bucket")
      ? sql`f.root_owner_bucket`
      : sql`NULL::text`;
    const modelTierSel = dimSet.has("model_tier")
      ? sql`f.model_tier`
      : sql`NULL::text`;
    const modelSel = dimSet.has("model")
      ? sql`f.model`
      : sql`NULL::text`;
    const primTypeSel = dimSet.has("primitive_type")
      ? sql`f.primitive_type`
      : sql`NULL::text`;
    const primQnSel = dimSet.has("primitive_qualified_name")
      ? sql`f.primitive_qualified_name`
      : sql`NULL::text`;
    const sessionIdSel = dimSet.has("session_id")
      ? sql`f.session_id`
      : sql`NULL::text`;
    const projectIdSel = dimSet.has("project_id")
      ? sql`f.project_id`
      : sql`NULL::text`;

    // Dimension GROUP BY in inclusive mode references the f.* aliases
    const inclusiveDimSql = (dim: RollupDimension): ReturnType<typeof sql> => {
      switch (dim) {
        case "owner_bucket":       return sql`f.root_owner_bucket`;
        case "model_tier":         return sql`f.model_tier`;
        case "model":              return sql`f.model`;
        case "primitive_type":     return sql`f.primitive_type`;
        case "primitive_qualified_name": return sql`f.primitive_qualified_name`;
        case "session_id":         return sql`f.session_id`;
        case "project_id":         return sql`f.project_id`;
      }
    };
    const inclusiveGroupByExprs = groupBy.map(inclusiveDimSql);
    const inclusiveGroupByClause =
      inclusiveGroupByExprs.length > 0
        ? sql`GROUP BY ${sql.join(inclusiveGroupByExprs, sql`, `)}`
        : sql``;

    // CTE: resolve root owner_bucket by walking parent_primitive_id chain.
    // "self-root" rows (parent_primitive_id IS NULL) use their own owner_bucket.
    //
    // Cycle/depth guard: a `depth` column is carried through the recursive arm and
    // the recursive join is bounded at depth < 20 (matches engine resolveParentPrimitives).
    // This prevents unbounded recursion on cyclic or self-referencing parent_primitive_id
    // data (A→B→A or A→A). A cycle can only arise from bad data; 20 levels covers all
    // realistic agent nesting depths.
    //
    // Scoping rule: whereClause is applied ONLY to the base case (leaf selection).
    // The recursive ancestor-walk JOIN follows parent_primitive_id unconditionally so
    // that a leaf whose root ancestor is outside the filter scope is still attributed
    // correctly. Only the base case rows (leaves) are scoped; ancestor rows are not.
    const query = sql`
      WITH RECURSIVE ancestry AS (
        -- Base case: every SCOPED leaf fact row is its own provisional root.
        -- whereClause (session_id / project_id filter) applied HERE ONLY.
        SELECT
          ${turnCostFacts.spanId}                                    AS span_id,
          ${turnCostFacts.parentPrimitiveId}                         AS parent_primitive_id,
          ${turnCostFacts.ownerBucket}                               AS root_owner_bucket,
          1                                                          AS depth
        FROM ${turnCostFacts}
        ${whereClause}

        UNION ALL

        -- Recursive step: walk up to parent; parent's owner_bucket overrides.
        -- No scope filter here — ancestor rows may live outside the leaf's scope.
        -- Depth cap (< 20) matches engine resolveParentPrimitives and prevents
        -- runaway recursion on cyclic parent_primitive_id references.
        SELECT
          child.span_id,
          parent.${turnCostFacts.parentPrimitiveId},
          parent.${turnCostFacts.ownerBucket},
          child.depth + 1
        FROM ancestry child
        JOIN ${turnCostFacts} parent
          ON parent.${turnCostFacts.spanId} = child.parent_primitive_id
        WHERE child.parent_primitive_id IS NOT NULL
          AND child.depth < 20
      ),
      roots AS (
        -- For each leaf span pick the row with the highest ancestor (NULL parent = root)
        SELECT DISTINCT ON (span_id) span_id, root_owner_bucket
        FROM ancestry
        ORDER BY span_id, (parent_primitive_id IS NULL) DESC
      ),
      f AS (
        -- Re-join roots back to the full fact row to get all leaf columns.
        -- No whereClause here: the "roots" CTE already contains only the scoped leaf
        -- span_ids (from the base case), so the JOIN implicitly scopes the result.
        -- Re-applying whereClause would incorrectly drop leaves whose root ancestor
        -- has a span_id outside the filter scope.
        SELECT
          tcf.${turnCostFacts.spanId}                                AS span_id,
          tcf.${turnCostFacts.traceId}                               AS trace_id,
          tcf.${turnCostFacts.sessionId}                             AS session_id,
          tcf.${turnCostFacts.projectId}                             AS project_id,
          tcf.${turnCostFacts.modelTier}                             AS model_tier,
          tcf.${turnCostFacts.model}                                 AS model,
          tcf.${turnCostFacts.primitiveType}                         AS primitive_type,
          tcf.${turnCostFacts.primitiveQualifiedName}                AS primitive_qualified_name,
          ${repricedFactCostSql("tcf")}                             AS cost_usd,
          tcf.${turnCostFacts.inputTok}                              AS input_tok,
          tcf.${turnCostFacts.outputTok}                             AS output_tok,
          tcf.${turnCostFacts.cacheWriteTok}                         AS cache_write_tok,
          tcf.${turnCostFacts.cacheReadTok}                          AS cache_read_tok,
          r.root_owner_bucket
        FROM ${turnCostFacts} tcf
        JOIN roots r ON r.span_id = tcf.${turnCostFacts.spanId}
      )
      SELECT
        ${ownerBucketSel}                                            AS owner_bucket,
        ${modelTierSel}                                              AS model_tier,
        ${modelSel}                                                  AS model,
        ${primTypeSel}                                               AS primitive_type,
        ${primQnSel}                                                 AS primitive_qualified_name,
        ${sessionIdSel}                                              AS session_id,
        ${projectIdSel}                                              AS project_id,
        COUNT(*)::text                                               AS row_count,
        COALESCE(SUM(f.cost_usd), 0)::text                          AS cost_usd,
        COALESCE(SUM(f.input_tok), 0)::text                         AS input_tok,
        COALESCE(SUM(f.output_tok), 0)::text                        AS output_tok,
        COALESCE(SUM(f.cache_write_tok), 0)::text                   AS cache_write_tok,
        COALESCE(SUM(f.cache_read_tok), 0)::text                    AS cache_read_tok
      FROM f
      ${inclusiveGroupByClause}
      ORDER BY cost_usd DESC
    `;

    try {
      const res = await db.execute(query);
      const raw = (res as { rows?: unknown[] }).rows ?? (res as unknown[]);
      return (raw as Array<Record<string, string | null>>).map((r) => ({
        ownerBucket: r["owner_bucket"] ?? null,
        modelTier: r["model_tier"] ?? null,
        model: r["model"] ?? null,
        primitiveType: r["primitive_type"] ?? null,
        primitiveQualifiedName: r["primitive_qualified_name"] ?? null,
        sessionId: r["session_id"] ?? null,
        projectId: r["project_id"] ?? null,
        rowCount: parseInt(r["row_count"] ?? "0", 10),
        costUsd: parseFloat(r["cost_usd"] ?? "0"),
        inputTok: BigInt(r["input_tok"] ?? "0"),
        outputTok: BigInt(r["output_tok"] ?? "0"),
        cacheWriteTok: BigInt(r["cache_write_tok"] ?? "0"),
        cacheReadTok: BigInt(r["cache_read_tok"] ?? "0"),
      }));
    } catch (err) {
      // DB error in inclusive-mode CTE — degrade gracefully, never crash the caller.
      // Surface a console warning so the failure is observable without throwing.
      console.warn(
        "[rollupCost:inclusive] query failed, returning empty result:",
        err instanceof Error ? err.message : err,
      );
      return [];
    }
  }

  // ─── Self mode (default) ──────────────────────────────────────────────────

  const ownerBucketSel = dimSet.has("owner_bucket")
    ? sql`${turnCostFacts.ownerBucket}`
    : sql`NULL::text`;
  const modelTierSel = dimSet.has("model_tier")
    ? sql`${turnCostFacts.modelTier}`
    : sql`NULL::text`;
  const modelSel = dimSet.has("model")
    ? sql`${turnCostFacts.model}`
    : sql`NULL::text`;
  const primTypeSel = dimSet.has("primitive_type")
    ? sql`${turnCostFacts.primitiveType}`
    : sql`NULL::text`;
  const primQnSel = dimSet.has("primitive_qualified_name")
    ? sql`${turnCostFacts.primitiveQualifiedName}`
    : sql`NULL::text`;
  const sessionIdSel = dimSet.has("session_id")
    ? sql`${turnCostFacts.sessionId}`
    : sql`NULL::text`;
  const projectIdSel = dimSet.has("project_id")
    ? sql`${turnCostFacts.projectId}`
    : sql`NULL::text`;

  const query = sql`
    SELECT
      ${ownerBucketSel}                                          AS owner_bucket,
      ${modelTierSel}                                            AS model_tier,
      ${modelSel}                                                AS model,
      ${primTypeSel}                                             AS primitive_type,
      ${primQnSel}                                               AS primitive_qualified_name,
      ${sessionIdSel}                                            AS session_id,
      ${projectIdSel}                                            AS project_id,
      COUNT(*)::text                                             AS row_count,
      COALESCE(SUM(${repricedFactCostSql()}), 0)::text          AS cost_usd,
      COALESCE(SUM(${turnCostFacts.inputTok}), 0)::text         AS input_tok,
      COALESCE(SUM(${turnCostFacts.outputTok}), 0)::text        AS output_tok,
      COALESCE(SUM(${turnCostFacts.cacheWriteTok}), 0)::text    AS cache_write_tok,
      COALESCE(SUM(${turnCostFacts.cacheReadTok}), 0)::text     AS cache_read_tok
    FROM ${turnCostFacts}
    ${whereClause}
    ${groupByClause}
    ORDER BY cost_usd DESC
  `;

  const res = await db.execute(query);
  const raw = (res as { rows?: unknown[] }).rows ?? (res as unknown[]);

  return (raw as Array<Record<string, string | null>>).map((r) => ({
    ownerBucket: r["owner_bucket"] ?? null,
    modelTier: r["model_tier"] ?? null,
    model: r["model"] ?? null,
    primitiveType: r["primitive_type"] ?? null,
    primitiveQualifiedName: r["primitive_qualified_name"] ?? null,
    sessionId: r["session_id"] ?? null,
    projectId: r["project_id"] ?? null,
    rowCount: parseInt(r["row_count"] ?? "0", 10),
    costUsd: parseFloat(r["cost_usd"] ?? "0"),
    inputTok: BigInt(r["input_tok"] ?? "0"),
    outputTok: BigInt(r["output_tok"] ?? "0"),
    cacheWriteTok: BigInt(r["cache_write_tok"] ?? "0"),
    cacheReadTok: BigInt(r["cache_read_tok"] ?? "0"),
  }));
}

// ─── computeReconciliation ────────────────────────────────────────────────────

/**
 * Reconcile fact-table SUM against the native trace reference total (EC-7).
 *
 * delta = |traces.cost_usd SUM - facts.cost_usd SUM| / traces.cost_usd SUM
 *   <= 1% or <= $0.01 absolute  ->  "ok"
 *   beyond                      ->  "amber"
 *
 * DA#7: if any fact's exact model id has no rate-card entry (re-priced on read) ->
 *   "unpriced" status + list of offending model ids. Signal: "register the id in RATE_CARD".
 *
 * DA#5: mixedRegistry = true when COUNT(DISTINCT registry_version) > 1.
 *
 * EC-8: maxRegistryVersion exposed for the `registry vN synced <ts>` badge.
 *
 * Scope: sessionId for a single session, projectId for cross-session scope,
 * or traceIds for an explicit trace list.
 */
export async function computeReconciliation(opts: {
  sessionId?: string;
  projectId?: string;
  traceIds?: string[];
  db?: EngineDb;
}): Promise<ReconciliationResult> {
  const db = opts.db ?? getDb();

  // Fact WHERE parts
  const factParts: ReturnType<typeof sql>[] = [];
  if (opts.sessionId) {
    factParts.push(sql`${turnCostFacts.sessionId} = ${opts.sessionId}`);
  }
  if (opts.projectId) {
    factParts.push(sql`${turnCostFacts.projectId} = ${opts.projectId}`);
  }
  if (opts.traceIds && opts.traceIds.length > 0) {
    const list = sql.join(
      opts.traceIds.map((id) => sql`${id}`),
      sql`, `,
    );
    factParts.push(sql`${turnCostFacts.traceId} IN (${list})`);
  }
  // A1 — mirror the traces-side filter: exclude rows that have no reliable cost.
  // Without this the fact SUM includes 'expected_but_missing' rows while the
  // native SUM from traces does not → false reconciliation deltas.
  factParts.push(
    sql`${turnCostFacts.costSource} NOT IN ('not_configured', 'expected_but_missing')`,
  );
  const factWhere =
    factParts.length > 0 ? sql`WHERE ${sql.join(factParts, sql` AND `)}` : sql``;

  // Fact aggregates
  const factAgg = await db.execute(sql`
    SELECT
      COALESCE(SUM(${repricedFactCostSql()}), 0)::text               AS fact_sum,
      COUNT(*)::text                                                  AS row_count,
      COUNT(DISTINCT ${turnCostFacts.registryVersion})::text          AS distinct_registry_versions,
      MAX(${turnCostFacts.registryVersion})::text                     AS max_registry_version
    FROM ${turnCostFacts}
    ${factWhere}
  `);
  type FactAggRow = {
    fact_sum: string | null;
    row_count: string;
    distinct_registry_versions: string;
    max_registry_version: string | null;
  };
  const factRow = (
    (factAgg as { rows?: unknown[] }).rows ?? (factAgg as unknown[])
  )[0] as FactAggRow | undefined;

  const factSumUsd = parseFloat(factRow?.fact_sum ?? "0");
  const factRowCount = parseInt(factRow?.row_count ?? "0", 10);
  const distinctRegistryVersions = parseInt(
    factRow?.distinct_registry_versions ?? "0",
    10,
  );
  const maxRegistryVersion =
    factRow?.max_registry_version != null
      ? parseInt(factRow.max_registry_version, 10)
      : null;

  if (factRowCount === 0) {
    return {
      status: "no_facts",
      nativeTotalUsd: null,
      factSumUsd: 0,
      deltaPct: null,
      deltaUsd: null,
      mixedRegistry: false,
      unpricedModels: [],
      maxRegistryVersion: null,
    };
  }

  const mixedRegistry = distinctRegistryVersions > 1;

  // DA#7: unpriced model detection — facts whose exact model id has no rate-card
  // entry when re-priced on read (reprice-facts.ts), grouped by model id.
  const unpricedWhere = sql`WHERE ${sql.join(
    [...factParts, sql`${repricedFactSourceSql()} = 'unpriced'`],
    sql` AND `,
  )}`;
  const unpricedAgg = await db.execute(sql`
    SELECT
      COALESCE(${turnCostFacts.model}, '(no model)') AS model,
      COUNT(*)::text                                 AS cnt
    FROM ${turnCostFacts}
    ${unpricedWhere}
    GROUP BY 1
  `);
  const unpricedRaw = (unpricedAgg as { rows?: unknown[] }).rows ?? (unpricedAgg as unknown[]);
  const unpricedModels: UnpricedModelDetail[] = (
    unpricedRaw as Array<{ model: string; cnt: string }>
  ).map((r) => ({ model: r.model, rowCount: parseInt(r.cnt, 10) }));

  if (unpricedModels.length > 0) {
    return {
      status: "unpriced",
      nativeTotalUsd: null,
      factSumUsd,
      deltaPct: null,
      deltaUsd: null,
      mixedRegistry,
      unpricedModels,
      maxRegistryVersion,
    };
  }

  // Native total from traces.cost_usd (exclude not-configured traces)
  const traceParts: ReturnType<typeof sql>[] = [];
  if (opts.sessionId) {
    traceParts.push(sql`${traces.sessionId} = ${opts.sessionId}`);
  }
  if (opts.projectId) {
    traceParts.push(sql`${traces.projectId} = ${opts.projectId}`);
  }
  if (opts.traceIds && opts.traceIds.length > 0) {
    const list = sql.join(
      opts.traceIds.map((id) => sql`${id}`),
      sql`, `,
    );
    traceParts.push(sql`${traces.traceId} IN (${list})`);
  }
  traceParts.push(
    sql`${traces.costSource} NOT IN ('not_configured', 'expected_but_missing') AND ${traces.costSource} IS NOT NULL`,
  );
  const traceWhere = sql`WHERE ${sql.join(traceParts, sql` AND `)}`;

  const traceAgg = await db.execute(sql`
    SELECT
      COALESCE(SUM(${traces.costUsd}), 0)::text AS native_sum,
      COUNT(*)::text                             AS trace_count
    FROM ${traces}
    ${traceWhere}
  `);
  type TraceAggRow = { native_sum: string | null; trace_count: string };
  const traceRow = (
    (traceAgg as { rows?: unknown[] }).rows ?? (traceAgg as unknown[])
  )[0] as TraceAggRow | undefined;

  const traceCount = parseInt(traceRow?.trace_count ?? "0", 10);
  if (traceCount === 0) {
    return {
      status: "no_native",
      nativeTotalUsd: null,
      factSumUsd,
      deltaPct: null,
      deltaUsd: null,
      mixedRegistry,
      unpricedModels: [],
      maxRegistryVersion,
    };
  }

  const nativeTotalUsd = parseFloat(traceRow?.native_sum ?? "0");
  const deltaUsd = Math.abs(nativeTotalUsd - factSumUsd);
  const deltaPct =
    nativeTotalUsd > 0 ? (nativeTotalUsd - factSumUsd) / nativeTotalUsd : 0;
  // Tolerance: <= 1% fractional OR <= $0.01 absolute -> "ok"
  const withinTolerance = Math.abs(deltaPct) <= 0.01 || deltaUsd <= 0.01;

  return {
    status: withinTolerance ? "ok" : "amber",
    nativeTotalUsd,
    factSumUsd,
    deltaPct,
    deltaUsd,
    mixedRegistry,
    unpricedModels: [],
    maxRegistryVersion,
  };
}

// ─── Phase 4 convenience wrappers ─────────────────────────────────────────────

/**
 * Cross-session owner rollup for a project — "toolkit vs CC across all sessions".
 * No sessionId in groupBy or filters (cross-session scope).
 */
export async function getProjectOwnerRollup(
  projectId: string,
  db?: EngineDb,
): Promise<RollupRow[]> {
  return rollupCost({ groupBy: ["owner_bucket"], filters: { projectId }, db });
}

/**
 * Session->project drill: which sessions in a project drove the most cost,
 * broken down by owner_bucket? Caller drills into a sessionId for the cross-tab.
 */
export async function getProjectSessionOwnerDrill(
  projectId: string,
  db?: EngineDb,
): Promise<RollupRow[]> {
  return rollupCost({
    groupBy: ["session_id", "owner_bucket"],
    filters: { projectId },
    db,
  });
}

/**
 * Primitive-level breakdown within a session — which specific skills/agents
 * drove the most cost? Groups by (primitive_type x qualified_name x owner x model_tier).
 */
export async function getSessionPrimitiveBreakdown(
  sessionId: string,
  db?: EngineDb,
): Promise<RollupRow[]> {
  return rollupCost({
    groupBy: ["primitive_type", "primitive_qualified_name", "owner_bucket", "model_tier"],
    filters: { sessionId },
    db,
  });
}

/**
 * Cross-session model-tier rollup — which model tier is burning budget across
 * all sessions in a project?
 */
export async function getProjectModelRollup(
  projectId: string,
  db?: EngineDb,
): Promise<RollupRow[]> {
  return rollupCost({ groupBy: ["model_tier"], filters: { projectId }, db });
}

// ─── hasNativeCost helper ─────────────────────────────────────────────────────

/**
 * Returns true when the session has at least one turn_cost_fact with a real
 * native cost source — i.e. not 'expected_but_missing' or 'not_configured'.
 *
 * Used to distinguish genuine $0.00 cost from sessions where telemetry is
 * absent: those render "no cost data" rather than "$0.00".
 *
 * True $0.00 cost with confirmed native data stays "$0.00".
 */
export async function getSessionHasNativeCost(
  sessionId: string,
  db?: EngineDb,
): Promise<boolean> {
  const _db = db ?? getDb();
  const result = await _db.execute(sql`
    SELECT EXISTS (
      SELECT 1
      FROM ${turnCostFacts}
      WHERE ${turnCostFacts.sessionId} = ${sessionId}
        AND ${turnCostFacts.costSource} IS NOT NULL
        AND ${repricedFactSourceSql()} NOT IN ('not_configured', 'expected_but_missing', 'unpriced')
    ) AS has_native
  `);
  type Row = { has_native: boolean };
  const row = (((result as { rows?: unknown[] }).rows ?? (result as unknown[])) as Row[])[0];
  return row?.has_native === true;
}

// ─── Unpriced models (session) ────────────────────────────────────────────────

/**
 * Exact model ids in this session whose turns have no registered rate when
 * re-priced on read. Drives the "unpriced model" badge, which replaces the
 * misleading "native OTEL off" hint for those turns.
 */
export async function getSessionUnpricedModels(sessionId: string, db?: EngineDb): Promise<string[]> {
  const _db = db ?? getDb();
  const result = await _db.execute(sql`
    SELECT DISTINCT COALESCE(${turnCostFacts.model}, '(no model)') AS model
    FROM ${turnCostFacts}
    WHERE ${turnCostFacts.sessionId} = ${sessionId}
      AND ${repricedFactSourceSql()} = 'unpriced'
    ORDER BY 1
  `);
  type Row = { model: string };
  return (((result as { rows?: unknown[] }).rows ?? (result as unknown[])) as Row[]).map((r) => r.model);
}

