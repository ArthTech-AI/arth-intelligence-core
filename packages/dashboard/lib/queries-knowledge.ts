/**
 * queries-knowledge — server-side aggregation for the Knowledge lens.
 *
 * Organizes a project's repeated/incremental calibrate + planning runs:
 *   - currentCalibrate = the LATEST calibrate (accumulated) + its parsed findings
 *   - rescans          = calibrate run history (newest first; the delta timeline)
 *   - plansByFeature   = planning runs grouped by feature (iterations per feature)
 *   - activity         = every cloud run, newest first
 *
 * Derived from runs + cloud_findings (keyed by run_id → project_id); no new schema.
 * Isolation: only runs (cloud calibrate/planning) are considered — terminal
 * sessions never appear here, so no UI/terminal leakage.
 */

import "server-only";
import { sql } from "drizzle-orm";
import { cloudKindOf, type FindingsDoc } from "@arth/engine";
import { getRunsForProject, getCloudRunProjects, type RunRow } from "@/lib/queries-runs";
import { getCloudFindings } from "@/lib/queries-findings";
import { utcIso } from "@/lib/db-time";
import { getProjectsForPicker } from "@/lib/queries";
import { getEngineDb } from "@/lib/runs-runtime";

export type CloudKind = "cloud-calibrate" | "cloud-planning";

export interface KnowledgeRunRef {
  runId: string;
  kind: CloudKind;
  goal: string;
  feature: string | null;
  createdAt: string;
  status: string;
}

export interface KnowledgeProjectSummary {
  projectId: string;
  name: string;
  lastCalibratedAt: string | null;
  calibrateCount: number;
  planCount: number;
  /** Top 3 most recent artifact titles (feature name or run goal). */
  recentTitles: string[];
  /** Knowledge graph node count from the latest calibrate findings (null = no calibrate yet). */
  graphNodes: number | null;
  /** Knowledge graph edge count from the latest calibrate findings. */
  graphEdges: number | null;
}

export interface ProjectKnowledge {
  projectId: string;
  name: string;
  currentCalibrate: { run: KnowledgeRunRef; findings: FindingsDoc | null } | null;
  rescans: KnowledgeRunRef[];
  plansByFeature: { feature: string; runs: KnowledgeRunRef[] }[];
  activity: KnowledgeRunRef[];
}

/** Lightweight graph count query — extracts just the two numeric fields from the
 * latest calibrate findings row without deserializing the full doc. */
async function getCalibrateGraphCounts(
  runId: string,
): Promise<{ graphNodes: number | null; graphEdges: number | null }> {
  try {
    const db = getEngineDb();
    const rows = await db.execute<{ graph_nodes: string | null; graph_edges: string | null }>(
      sql`SELECT parsed->'counts'->>'graphNodes'  AS graph_nodes,
                 parsed->'counts'->>'graphEdges'  AS graph_edges
          FROM   cloud_findings
          WHERE  run_id = ${runId}
            AND  parsed->>'kind' = 'cloud-calibrate'
          LIMIT  1`,
    );
    const row = rows[0];
    if (!row) return { graphNodes: null, graphEdges: null };
    return {
      graphNodes: row.graph_nodes != null ? Number(row.graph_nodes) : null,
      graphEdges: row.graph_edges != null ? Number(row.graph_edges) : null,
    };
  } catch {
    return { graphNodes: null, graphEdges: null };
  }
}

function featureOf(options: Record<string, unknown> | undefined): string | null {
  const f = options?.["feature"];
  if (f && typeof f === "object" && "name" in f) {
    const name = (f as { name?: unknown }).name;
    return typeof name === "string" ? name : null;
  }
  return null;
}

function toRef(r: RunRow): KnowledgeRunRef | null {
  const kind = cloudKindOf(r.options ?? null);
  if (kind !== "cloud-calibrate" && kind !== "cloud-planning") return null;
  // Use ISO string so newestFirst sort (lexicographic compare) works correctly (#28).
  const rawCreatedAt = (r as { createdAt?: unknown }).createdAt;
  const createdAt = rawCreatedAt instanceof Date
    ? rawCreatedAt.toISOString()
    : utcIso(String(rawCreatedAt ?? "")) ?? String(rawCreatedAt ?? "");
  return {
    runId: r.id,
    kind,
    goal: r.goal,
    feature: featureOf(r.options),
    createdAt,
    status: r.status,
  };
}

function newestFirst(a: KnowledgeRunRef, b: KnowledgeRunRef): number {
  return b.createdAt.localeCompare(a.createdAt);
}

async function cloudRunsFor(projectId: string): Promise<KnowledgeRunRef[]> {
  const rows = await getRunsForProject(projectId, "all", 200);
  return rows.map(toRef).filter((x): x is KnowledgeRunRef => x !== null).sort(newestFirst);
}

/** Projects that have at least one cloud calibrate/planning run. */
export async function getKnowledgeProjects(): Promise<KnowledgeProjectSummary[]> {
  // Derive from cloud RUNS, not the session picker — the picker path-filters test
  // fixtures (e.g. /tmp/...) and would hide a real cloud run with a test-like path.
  const projects = await getCloudRunProjects();
  const out: KnowledgeProjectSummary[] = [];
  for (const p of projects) {
    const runs = await cloudRunsFor(p.id);
    if (runs.length === 0) continue;
    const calibrates = runs.filter((r) => r.kind === "cloud-calibrate");
    const plans = runs.filter((r) => r.kind === "cloud-planning");

    // Top 3 recent artifact titles (feature/goal label) across ALL run kinds,
    // newest first — already sorted by newestFirst from cloudRunsFor().
    const recentTitles = runs
      .slice(0, 3)
      .map((r) => r.feature ?? r.goal)
      .filter((t) => t && t.trim().length > 0) as string[];

    // Lightweight graph counts from the latest calibrate findings only.
    const latestCalibrateRunId = calibrates[0]?.runId ?? null;
    const { graphNodes, graphEdges } = latestCalibrateRunId
      ? await getCalibrateGraphCounts(latestCalibrateRunId)
      : { graphNodes: null, graphEdges: null };

    out.push({
      projectId: p.id,
      name: p.name ?? p.id,
      lastCalibratedAt: calibrates[0]?.createdAt ?? null,
      calibrateCount: calibrates.length,
      planCount: plans.length,
      recentTitles,
      graphNodes,
      graphEdges,
    });
  }
  return out.sort((a, b) => (b.lastCalibratedAt ?? "").localeCompare(a.lastCalibratedAt ?? ""));
}

/** Full incremental knowledge view for one project. */
export async function getProjectKnowledge(projectId: string): Promise<ProjectKnowledge> {
  const runs = await cloudRunsFor(projectId);
  const projects = await getProjectsForPicker();
  const name = projects.find((p) => p.id === projectId)?.name ?? projectId;

  const calibrates = runs.filter((r) => r.kind === "cloud-calibrate");
  const plans = runs.filter((r) => r.kind === "cloud-planning");

  let currentCalibrate: ProjectKnowledge["currentCalibrate"] = null;
  if (calibrates[0]) {
    const findings = await getCloudFindings(calibrates[0].runId);
    currentCalibrate = { run: calibrates[0], findings };
  }

  const byFeature = new Map<string, KnowledgeRunRef[]>();
  for (const p of plans) {
    const key = p.feature ?? p.goal ?? "feature";
    const arr = byFeature.get(key) ?? [];
    arr.push(p);
    byFeature.set(key, arr);
  }
  const plansByFeature = [...byFeature.entries()]
    .map(([feature, fr]) => ({ feature, runs: fr.sort(newestFirst) }))
    .sort((a, b) => (b.runs[0]?.createdAt ?? "").localeCompare(a.runs[0]?.createdAt ?? ""));

  return {
    projectId,
    name,
    currentCalibrate,
    rescans: calibrates,
    plansByFeature,
    activity: runs,
  };
}
