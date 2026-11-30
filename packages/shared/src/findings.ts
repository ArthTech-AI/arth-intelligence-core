/**
 * Findings document types: the structured result of parsing a run's uploaded
 * artifacts (calibrate / planning). Pure types, shared by the engine parser and
 * the dashboard findings view. The parser itself lives in the engine.
 */

export interface FindingsSection {
  /** slug id for anchors. */
  id: string;
  title: string;
  /** section body markdown (heading excluded). */
  markdown: string;
}

/** A project-specific agent calibrate created (`.claude/agents/*.md`). */
export interface CustomAgent {
  /** agent name (frontmatter `name:` or the filename). */
  name: string;
  /** frontmatter `description:` if present. */
  description: string | null;
}

/**
 * Store-agnostic knowledge-graph model. The UI + storage consume THIS, never a
 * backend's raw shape — so swapping the KG/memory backend = swap the adapter only
 * (`adaptGraphJsonl` is adapter #1; see docs/internal/knowledge-model-and-outputs-ui.md).
 */
export interface KGNode {
  id: string;
  label: string;
  /** cluster key — convention|pattern|domain|decision|vocabulary|otel|… */
  type: string;
  /** mid-level grouping (real KG `parent_section`: Security, Architecture, …). */
  section: string | null;
  keywords: string[];
  weight: number;
  source: string | null;
}
export interface KGEdge {
  source: string;
  target: string;
  /** relationship strength (derived: shared-keyword count for graph.jsonl). */
  weight: number;
}
export interface KGCluster {
  /** cluster id = node type. */
  id: string;
  label: string;
  count: number;
}
export interface KnowledgeGraph {
  nodes: KGNode[];
  edges: KGEdge[];
  /** top level of the hierarchy: type clusters (drill down → nodes). */
  clusters: KGCluster[];
}

/** Structured tech-debt summary (from tech-debt-baseline.json). */
export interface TechDebtSummary {
  timestamp: string | null;
  scope: string | null;
  dimensions: string[];
  findings: { critical: number; important: number; suggestion: number };
  delta: { new: number; resolved: number } | null;
}

/** Knowledge-base health (from meta/stats.md). */
export interface KnowledgeStats {
  totalEntries: number | null;
  lastCalibration: string | null;
  sessionsSinceCalibration: number | null;
  nextRescan: string | null;
}

/** Headline counts for the "what we learned" hero — quantifies discovery breadth. */
export interface DiscoverySummary {
  sections: number;
  knowledgeFiles: number;
  agents: number;
  graphNodes: number;
  graphEdges: number;
  techDebtFindings: number;
}

export interface CalibrateFindings {
  kind: "cloud-calibrate";
  projectName: string | null;
  /** First non-empty line under the Architecture section, as a one-liner. */
  summary: string | null;
  sections: FindingsSection[];
  knowledge: Partial<
    Record<"conventions" | "patterns" | "domain" | "vocabulary" | "decisions" | "bestPractices" | "deployment", string>
  >;
  /** Project-specific agents calibrate created. */
  agents: CustomAgent[];
  /** Normalized knowledge graph (null when no graph artifact was uploaded). */
  graph: KnowledgeGraph | null;
  /** Structured tech-debt summary (null when no baseline uploaded). */
  techDebt: TechDebtSummary | null;
  /** Knowledge-base health/staleness (null when no stats uploaded). */
  stats: KnowledgeStats | null;
  /** QA insights (qa-knowledge/*.md): bug patterns, coverage gaps, challenger log. */
  qaKnowledge: FindingsSection[];
  /** Other learnings (workflows/, knowledge/agents/, knowledge/skills/). */
  insights: FindingsSection[];
  /** external/sources.md (pointers to knowledge outside the repo). */
  externalSources: string | null;
  /** Headline discovery counts for the hero summary. */
  counts: DiscoverySummary;
}

export interface PlanningFindings {
  kind: "cloud-planning";
  feature: string | null;
  feasibility: "GREEN" | "YELLOW" | "RED" | null;
  sections: FindingsSection[];
  /** Self-contained styled HTML design spec — embed directly. */
  designHtml: string | null;
}

export type FindingsDoc = CalibrateFindings | PlanningFindings;
