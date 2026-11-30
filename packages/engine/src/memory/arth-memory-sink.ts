/**
 * ArthMemorySink — KnowledgeSink implementation over arth-memory REST
 * (integration plan Phase 2).
 *
 * Mapping (typed items → POST /memory, deterministic
 * source_id = arth-intelligence:{table}:{pk}, F4-idempotent):
 *   - calibrate KG nodes/edges  → Facts (+ Decisions where a choice is stated)
 *   - run findings (sections)   → Facts
 *   - repeated failures         → SOFT Constraints with check_hint
 *   - decision_outcome patterns → Decisions
 * Session-insight prose goes ONLY to POST /ingest (secret-scan/quarantine —
 * hard rule, F5). Every item carries Scope{level: project, scope_key} and a
 * dashboard deep-link in provenance. Failures log and never fail the run.
 */

import type {
  KnowledgeSink,
  KnowledgeSinkInput,
  KnowledgeSinkResult,
  PatternRow,
  SessionInsightRow,
} from "../knowledge/sink.js";
import type {
  CalibrateFindings,
  FindingsDoc,
} from "@arth/shared";
import {
  postIngest,
  postMemoryItem,
  type IngestPayload,
  type MemoryItem,
  type MemoryProvenance,
  type MemoryScope,
} from "./client.js";
import { isMemoryAttached } from "./config.js";

// ─── Deep links ───────────────────────────────────────────────────────────────

/** Public dashboard base for provenance deep-links. */
export function dashboardBase(): string {
  return (process.env.ARTH_DASHBOARD_URL ?? "http://localhost:3000").replace(/\/+$/, "");
}

function projectUrl(projectId: string, suffix = ""): string {
  return `${dashboardBase()}/project/${encodeURIComponent(projectId)}${suffix}`;
}

function provenance(
  table: string,
  pk: string,
  dashboardUrl: string,
  extra: Record<string, unknown> = {},
): MemoryProvenance {
  return { system: "arth-intelligence", dashboard_url: dashboardUrl, table, pk, ...extra };
}

function sourceId(table: string, pk: string): string {
  return `arth-intelligence:${table}:${pk}`;
}

function truncate(s: string, max = 300): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

// ─── Mapping ─────────────────────────────────────────────────────────────────

const REPEATED_FAILURE_MIN_COUNT = 2;

export interface MappedKnowledge {
  items: MemoryItem[];
  prose: IngestPayload[];
}

/** Pure mapping from sink input to wire payloads — unit-testable without IO. */
export function mapKnowledge(input: KnowledgeSinkInput): MappedKnowledge {
  const scope: MemoryScope = { level: "project", scope_key: input.projectId };
  const items: MemoryItem[] = [];
  const prose: IngestPayload[] = [];

  if (input.findings && input.runId) {
    mapFindings(input.findings, input.runId, input.projectId, scope, items);
  }
  for (const p of input.patterns ?? []) {
    mapPattern(p, input.projectId, scope, items);
  }
  for (const ins of input.insights ?? []) {
    // F5: insight prose is quarantine-only — never a typed /memory item.
    prose.push({
      content: `${ins.title}\n\n${ins.description}`,
      source_id: sourceId("session_insights_v1", ins.id),
      scope,
      provenance: provenance("session_insights_v1", ins.id, projectUrl(input.projectId)),
    });
  }
  return { items, prose };
}

function mapFindings(
  doc: FindingsDoc,
  runId: string,
  projectId: string,
  scope: MemoryScope,
  items: MemoryItem[],
): void {
  const runUrl = projectUrl(projectId, `/calibrate?run=${encodeURIComponent(runId)}`);
  const table = "cloud_findings";

  // Run findings → Facts (one per findings section; statement stays typed and
  // short — full section prose lives behind the deep-link, not in /memory).
  for (const section of doc.sections) {
    const firstLine = section.markdown.split("\n").find((l) => l.trim()) ?? "";
    items.push({
      kind: "fact",
      statement: truncate(`${section.title}: ${firstLine}`),
      source_id: sourceId(table, `${runId}:section:${section.id}`),
      scope,
      provenance: provenance(table, runId, `${runUrl}#${section.id}`),
      tags: ["run-finding", doc.kind],
    });
  }

  if (doc.kind !== "cloud-calibrate") return;
  const cal = doc as CalibrateFindings;
  if (!cal.graph) return;

  // KG nodes → Facts; decision-typed nodes state a choice → Decisions.
  for (const node of cal.graph.nodes) {
    const isDecision = node.type === "decision";
    items.push({
      kind: isDecision ? "decision" : "fact",
      statement: truncate(node.section ? `${node.label} (${node.section})` : node.label),
      source_id: sourceId(table, `${runId}:node:${node.id}`),
      scope,
      provenance: provenance(table, runId, runUrl, {
        kg_node: node.id,
        weight: node.weight,
        source: node.source,
      }),
      tags: ["kg-node", node.type, ...node.keywords.slice(0, 5)],
    });
  }
  const label = new Map(cal.graph.nodes.map((n) => [n.id, n.label]));
  for (const edge of cal.graph.edges) {
    items.push({
      kind: "fact",
      statement: truncate(
        `${label.get(edge.source) ?? edge.source} relates to ${label.get(edge.target) ?? edge.target}`,
      ),
      source_id: sourceId(table, `${runId}:edge:${edge.source}->${edge.target}`),
      scope,
      provenance: provenance(table, runId, runUrl, { weight: edge.weight }),
      tags: ["kg-edge"],
    });
  }
}

function mapPattern(
  p: PatternRow,
  projectId: string,
  scope: MemoryScope,
  items: MemoryItem[],
): void {
  const url = projectUrl(projectId);
  if (p.type === "risk_pattern" && p.count >= REPEATED_FAILURE_MIN_COUNT) {
    // Repeated failures → SOFT Constraints with a check_hint.
    items.push({
      kind: "constraint",
      severity: "SOFT",
      statement: truncate(`Repeated failure (${p.count}×): ${p.outcome}`),
      check_hint: p.trigger,
      source_id: sourceId("patterns", p.id),
      scope,
      provenance: provenance("patterns", p.id, url),
      confidence: p.confidence,
      tags: ["risk_pattern"],
    });
  } else if (p.type === "decision_outcome") {
    items.push({
      kind: "decision",
      statement: truncate(`${p.trigger} → ${p.outcome}`),
      source_id: sourceId("patterns", p.id),
      scope,
      provenance: provenance("patterns", p.id, url),
      confidence: p.confidence,
      tags: ["decision_outcome"],
    });
  }
}

// ─── The sink ────────────────────────────────────────────────────────────────

export class ArthMemorySink implements KnowledgeSink {
  readonly name = "arth-memory";

  async persistStructured(input: KnowledgeSinkInput): Promise<KnowledgeSinkResult> {
    if (!isMemoryAttached()) {
      return { published: 0, ingested: 0, failed: 0, skipped: true };
    }
    const { items, prose } = mapKnowledge(input);
    let published = 0;
    let ingested = 0;
    let failed = 0;
    try {
      for (const item of items) {
        (await postMemoryItem(item)) ? published++ : failed++;
      }
      for (const payload of prose) {
        (await postIngest(payload)) ? ingested++ : failed++;
      }
    } catch (err) {
      // Belt and braces: the client is already fail-open, but the run must
      // survive even a bug in the sink itself (F8).
      failed = items.length + prose.length - published - ingested;
      console.error(`[arth-memory-sink] publish failed (run continues):`, err);
    }
    if (failed > 0) {
      console.warn(
        `[arth-memory-sink] ${failed} item(s) not accepted for ${input.projectId} — run unaffected`,
      );
    }
    return { published, ingested, failed, skipped: false };
  }
}
