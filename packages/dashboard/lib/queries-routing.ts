/**
 * queries-routing — Routing panel data (integration plan Phase 1/3).
 *
 * v1: router decisions + why[] read from the arth-router OTEL spans the
 * engine ingests on :4319 (span names route.decision / route.denied under
 * service.name=arth-router, project-keyed by the F1 slug).
 * v2: governance snapshot (budgets, pool burn-pace, kill-tests) fetched
 * from the router's /usage/summary when ARTH_ROUTER_URL is set. Fail-open.
 */

import "server-only";
import { and, desc, eq, inArray } from "drizzle-orm";
import { spans, traces } from "@arth/engine";
import { getDb } from "@/lib/db";

export interface RouterDecision {
  decisionId: string;
  at: Date | null;
  denied: boolean;
  llm: string | null;
  harness: string | null;
  platform: string | null;
  estimatedCostUsd: number | null;
  confidence: number | null;
  taskType: string | null;
  why: string[];
}

function attrStr(attrs: Record<string, unknown>, key: string): string | null {
  const v = attrs[key];
  return typeof v === "string" && v ? v : null;
}

function attrNum(attrs: Record<string, unknown>, key: string): number | null {
  const v = attrs[key];
  return typeof v === "number" ? v : null;
}

export async function getRouterDecisions(
  projectId: string,
  limit = 15,
): Promise<RouterDecision[]> {
  try {
    const rows = await getDb()
      .select({
        name: spans.name,
        attributes: spans.attributes,
        startNs: spans.startNs,
      })
      .from(spans)
      .innerJoin(traces, eq(spans.traceId, traces.traceId))
      .where(
        and(
          eq(traces.tool, "arth-router"),
          eq(traces.projectId, projectId),
          inArray(spans.name, ["route.decision", "route.denied"]),
        ),
      )
      .orderBy(desc(spans.startNs))
      .limit(limit);

    return rows.map((r) => {
      const attrs = (r.attributes ?? {}) as Record<string, unknown>;
      const whyRaw = attrStr(attrs, "why") ?? "";
      return {
        decisionId: attrStr(attrs, "decision_id") ?? "",
        at: r.startNs != null ? new Date(Number(r.startNs) / 1_000_000) : null,
        denied: r.name === "route.denied",
        llm: attrStr(attrs, "decision.llm"),
        harness: attrStr(attrs, "decision.harness"),
        platform: attrStr(attrs, "decision.platform"),
        estimatedCostUsd: attrNum(attrs, "decision.estimated_cost_usd"),
        confidence: attrNum(attrs, "decision.confidence"),
        taskType: attrStr(attrs, "task_type"),
        why: whyRaw ? whyRaw.split(" | ").filter(Boolean) : [],
      };
    });
  } catch {
    return []; // panel hides itself — routing telemetry is advisory
  }
}

// ─── v2: governance from the router itself ───────────────────────────────────

export interface RouterGovernance {
  pools: Array<{
    id: string;
    kind: string;
    state: string;
    rationale: string;
    balanceUsd: number | null;
    capacityUsd: number | null;
  }>;
  killTests: {
    overrideRate: { value: number | null; threshold: number; breached: boolean };
    estimateBias: { value: number | null; threshold: number; breached: boolean };
  } | null;
  decisions: number;
  denials: number;
  totalActualCostUsd: number;
}

export function routerUrl(): string | null {
  const raw = process.env.ARTH_ROUTER_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : null;
}

export async function getRouterGovernance(): Promise<RouterGovernance | null> {
  const base = routerUrl();
  if (!base) return null;
  try {
    const res = await fetch(`${base}/usage/summary`, {
      signal: AbortSignal.timeout(2500),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    const kt = body.kill_tests as Record<string, Record<string, unknown>> | undefined;
    return {
      pools: Array.isArray(body.pools)
        ? (body.pools as Array<Record<string, unknown>>).map((p) => ({
            id: String(p.id ?? ""),
            kind: String(p.kind ?? ""),
            state: String(p.state ?? ""),
            rationale: String(p.rationale ?? ""),
            balanceUsd: typeof p.balance_usd === "number" ? p.balance_usd : null,
            capacityUsd: typeof p.capacity_usd === "number" ? p.capacity_usd : null,
          }))
        : [],
      killTests: kt
        ? {
            overrideRate: {
              value: (kt.override_rate?.value as number | null) ?? null,
              threshold: Number(kt.override_rate?.threshold ?? 0.5),
              breached: Boolean(kt.override_rate?.breached),
            },
            estimateBias: {
              value: (kt.estimate_bias?.value as number | null) ?? null,
              threshold: Number(kt.estimate_bias?.threshold ?? 0.1),
              breached: Boolean(kt.estimate_bias?.breached),
            },
          }
        : null,
      decisions: Number(body.decisions ?? 0),
      denials: Number(body.denials ?? 0),
      totalActualCostUsd: Number(body.total_actual_cost_usd ?? 0),
    };
  } catch {
    return null; // router away ⇒ governance section hides (F8)
  }
}
