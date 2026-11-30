/**
 * GET /api/experiments/compare?left=X&right=Y&since=ISO
 *
 * Returns MetricBlock per side + optional workflow attribution.
 *
 * MetricBlock = {
 *   label, cost_usd, tokens_in, tokens_out, calls,
 *   cache_hit_rate, lines_edited, active_time_ms
 * }
 * WorkflowBlock = { slash_commands: [{name, count}], tool_calls, agent_time_ms } | null
 *
 * Response 200: { left: MetricBlock, right: MetricBlock, workflow: {left, right} | null }
 * Response 400: { error: "left and right labels required" }
 */

import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { sevenDaysAgo } from "@/lib/date-helpers";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export interface MetricBlock {
  label: string;
  cost_usd: number;
  tokens_in: number;
  tokens_out: number;
  calls: number;
  cache_hit_rate: number;  // 0-1 float
  lines_edited: number;
  active_time_ms: number;
}

/**
 * FIX-5: WorkflowSide shape matches what WorkflowPanel component expects.
 * Records (not arrays) keyed by name. null per field when data absent.
 */
export interface WorkflowSide {
  slashCommands: Record<string, number> | null;
  toolCalls: Record<string, number> | null;
  agentTime: Record<string, number> | null;
}

/** WorkflowBlock is the top-level workflow container (left + right sides). */
export interface WorkflowBlock {
  left: WorkflowSide | null;
  right: WorkflowSide | null;
}

export interface CompareResponse {
  left: MetricBlock;
  right: MetricBlock;
  workflow: WorkflowBlock | null;
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const left = searchParams.get("left");
  const right = searchParams.get("right");
  const sinceParam = searchParams.get("since");

  if (!left || !right) {
    return NextResponse.json({ error: "left and right labels required" }, { status: 400 });
  }

  let since: Date;
  if (sinceParam) {
    const parsed = new Date(sinceParam);
    since = Number.isNaN(parsed.getTime()) ? sevenDaysAgo() : parsed;
  } else {
    since = sevenDaysAgo();
  }
  // postgres-js doesn't auto-convert Date in sql`` template params — bind
  // the ISO string instead. Same root cause that was fixed in
  // /api/experiments and /api/admin/export earlier.
  const sinceISO = since.toISOString();

  const db = getDb();

  // Fetch metrics for both labels.
  //
  // Tokens, cost, active_time and call-count come from the `metrics` table
  // because CC native OTEL emits them as metric data points keyed by
  // session_id (`claude_code.token.usage`, `claude_code.cost.usage`,
  // `claude_code.active_time.total`). Reading them from `traces` (the
  // previous implementation) always returned 0 / null because the OTLP
  // normaliser doesn't backfill metric values into trace rows.
  //
  // lines_edited still comes from traces — that field is populated by the
  // toolkit's PostToolUse span emitter, not by CC native metrics, so it's
  // only meaningful when the toolkit ran.
  const metricsRows = await db.execute<{
    label: string;
    cost_usd: number | null;
    tokens_in: string | number | null;
    tokens_out: string | number | null;
    calls: number;
    cache_hit_rate: number | null;
    lines_edited: number | null;
    active_time_ms: number | null;
  }>(sql`
    WITH metric_totals AS (
      SELECT
        attributes->>'arth.experiment'                                            AS label,
        SUM(CASE WHEN metric_name = 'claude_code.cost.usage'
                 THEN value_double END)                                           AS cost_usd,
        SUM(CASE WHEN metric_name = 'claude_code.token.usage'
                      AND attributes->>'type' = 'input'
                 THEN COALESCE(value_int::bigint, value_double::bigint) END)      AS tokens_in,
        SUM(CASE WHEN metric_name = 'claude_code.token.usage'
                      AND attributes->>'type' = 'output'
                 THEN COALESCE(value_int::bigint, value_double::bigint) END)      AS tokens_out,
        SUM(CASE WHEN metric_name = 'claude_code.token.usage'
                      AND attributes->>'type' IN ('cacheRead','cache_read','cache')
                 THEN COALESCE(value_int::bigint, value_double::bigint) END)      AS tokens_cache,
        SUM(CASE WHEN metric_name = 'claude_code.active_time.total'
                 THEN COALESCE(value_double, value_int::float) * 1000 END)::bigint AS active_time_ms,
        COUNT(DISTINCT session_id_attr)::int                                      AS calls
      FROM metrics
      WHERE
        attributes ? 'arth.experiment'
        AND attributes->>'arth.experiment' = ANY(ARRAY[${left}, ${right}])
        AND ingested_at >= ${sinceISO}
      GROUP BY attributes->>'arth.experiment'
    ),
    trace_totals AS (
      SELECT
        attributes->>'arth.experiment'                                  AS label,
        COALESCE(SUM(lines_added), 0) + COALESCE(SUM(lines_removed), 0) AS lines_edited
      FROM traces
      WHERE
        attributes ? 'arth.experiment'
        AND attributes->>'arth.experiment' = ANY(ARRAY[${left}, ${right}])
        AND started_at >= ${sinceISO}
      GROUP BY attributes->>'arth.experiment'
    )
    SELECT
      COALESCE(m.label, t.label)                                AS label,
      COALESCE(m.cost_usd, 0)                                   AS cost_usd,
      COALESCE(m.tokens_in, 0)                                  AS tokens_in,
      COALESCE(m.tokens_out, 0)                                 AS tokens_out,
      COALESCE(m.calls, 0)                                      AS calls,
      CASE
        WHEN COALESCE(m.tokens_in, 0) + COALESCE(m.tokens_cache, 0) > 0
        THEN COALESCE(m.tokens_cache, 0)::float
           / (COALESCE(m.tokens_in, 0) + COALESCE(m.tokens_cache, 0))
        ELSE 0
      END                                                       AS cache_hit_rate,
      COALESCE(t.lines_edited, 0)                               AS lines_edited,
      COALESCE(m.active_time_ms, 0)                             AS active_time_ms
    FROM metric_totals m
    FULL OUTER JOIN trace_totals t USING (label)
    WHERE COALESCE(m.label, t.label) IS NOT NULL
  `);

  const rowMap = new Map<string, MetricBlock>();
  for (const r of metricsRows) {
    const lbl = String(r.label ?? "");
    rowMap.set(lbl, {
      label: lbl,
      cost_usd: Number(r.cost_usd ?? 0),
      tokens_in: Number(r.tokens_in ?? 0),
      tokens_out: Number(r.tokens_out ?? 0),
      calls: Number(r.calls ?? 0),
      cache_hit_rate: Number(r.cache_hit_rate ?? 0),
      lines_edited: Number(r.lines_edited ?? 0),
      active_time_ms: Number(r.active_time_ms ?? 0),
    });
  }

  const emptyMetric = (label: string): MetricBlock => ({
    label,
    cost_usd: 0,
    tokens_in: 0,
    tokens_out: 0,
    calls: 0,
    cache_hit_rate: 0,
    lines_edited: 0,
    active_time_ms: 0,
  });

  const leftBlock = rowMap.get(left) ?? emptyMetric(left);
  const rightBlock = rowMap.get(right) ?? emptyMetric(right);

  // ─── Workflow attribution ────────────────────────────────────────────────────
  // FIX-5: Return WorkflowSide shape matching WorkflowPanel component expectations:
  //   { slashCommands: Record<string,number>|null, toolCalls: Record<string,number>|null,
  //     agentTime: Record<string,number>|null }
  // FIX-6: Aggregate in SQL (GROUP BY skill_name, event_type, agent_name) instead of
  // pulling raw rows into Node — prevents OOM on large datasets.
  //
  // Slash commands: non-null skill_name, not "freeform" → keyed by skill_name.
  // Tool calls: event_type = 'tool_use' or 'Tool' → keyed by tool name from attributes.
  // Agent time: sum duration_ms grouped by agent_name.
  const slashRows = await db.execute<{
    label: string;
    skill_name: string;
    cnt: number;
  }>(sql`
    SELECT
      t.attributes->>'arth.experiment'  AS label,
      s.skill_name,
      COUNT(*)::int                      AS cnt
    FROM spans s
    JOIN traces t ON s.trace_id = t.trace_id
    WHERE
      t.attributes ? 'arth.experiment'
      AND t.attributes->>'arth.experiment' = ANY(ARRAY[${left}, ${right}])
      AND t.started_at >= ${sinceISO}
      AND s.skill_name IS NOT NULL
      AND s.skill_name != 'freeform'
    GROUP BY t.attributes->>'arth.experiment', s.skill_name
  `);

  const toolRows = await db.execute<{
    label: string;
    tool_name: string;
    cnt: number;
  }>(sql`
    SELECT
      t.attributes->>'arth.experiment'                              AS label,
      COALESCE(s.attributes->>'tool.name', s.name, 'unknown')       AS tool_name,
      COUNT(*)::int                                                   AS cnt
    FROM spans s
    JOIN traces t ON s.trace_id = t.trace_id
    WHERE
      t.attributes ? 'arth.experiment'
      AND t.attributes->>'arth.experiment' = ANY(ARRAY[${left}, ${right}])
      AND t.started_at >= ${sinceISO}
      AND (s.event_type = 'tool_use' OR s.event_type = 'Tool')
    GROUP BY t.attributes->>'arth.experiment', COALESCE(s.attributes->>'tool.name', s.name, 'unknown')
  `);

  const agentRows = await db.execute<{
    label: string;
    agent_name: string;
    total_ms: number;
  }>(sql`
    SELECT
      t.attributes->>'arth.experiment'  AS label,
      s.agent_name,
      SUM(s.duration_ms)::bigint        AS total_ms
    FROM spans s
    JOIN traces t ON s.trace_id = t.trace_id
    WHERE
      t.attributes ? 'arth.experiment'
      AND t.attributes->>'arth.experiment' = ANY(ARRAY[${left}, ${right}])
      AND t.started_at >= ${sinceISO}
      AND s.agent_name IS NOT NULL
      AND s.duration_ms > 0
    GROUP BY t.attributes->>'arth.experiment', s.agent_name
  `);

  // Build side objects from aggregated SQL results
  type SideAccum = {
    slashCommands: Record<string, number>;
    toolCalls: Record<string, number>;
    agentTime: Record<string, number>;
    hasSlash: boolean;
    hasTool: boolean;
    hasAgent: boolean;
  };

  function emptySideAccum(): SideAccum {
    return {
      slashCommands: {},
      toolCalls: {},
      agentTime: {},
      hasSlash: false,
      hasTool: false,
      hasAgent: false,
    };
  }

  const sides: Record<string, SideAccum> = {
    [left]: emptySideAccum(),
    [right]: emptySideAccum(),
  };

  for (const r of slashRows) {
    const lbl = String(r.label ?? "");
    if (sides[lbl]) {
      sides[lbl].slashCommands[r.skill_name] = Number(r.cnt);
      sides[lbl].hasSlash = true;
    }
  }

  for (const r of toolRows) {
    const lbl = String(r.label ?? "");
    if (sides[lbl]) {
      sides[lbl].toolCalls[r.tool_name] = Number(r.cnt);
      sides[lbl].hasTool = true;
    }
  }

  for (const r of agentRows) {
    const lbl = String(r.label ?? "");
    if (sides[lbl]) {
      sides[lbl].agentTime[r.agent_name] = Number(r.total_ms);
      sides[lbl].hasAgent = true;
    }
  }

  function accumToWorkflowSide(accum: SideAccum): WorkflowSide | null {
    const hasAny = accum.hasSlash || accum.hasTool || accum.hasAgent;
    // EC-8: null per side when no observer-hook data
    if (!hasAny) return null;
    return {
      slashCommands: accum.hasSlash ? accum.slashCommands : null,
      toolCalls: accum.hasTool ? accum.toolCalls : null,
      agentTime: accum.hasAgent ? accum.agentTime : null,
    };
  }

  const leftWorkflow = accumToWorkflowSide(sides[left]);
  const rightWorkflow = accumToWorkflowSide(sides[right]);
  const workflow: WorkflowBlock | null =
    leftWorkflow !== null || rightWorkflow !== null
      ? { left: leftWorkflow, right: rightWorkflow }
      : null;

  const response: CompareResponse = {
    left: leftBlock,
    right: rightBlock,
    workflow,
  };

  return NextResponse.json(response);
}
