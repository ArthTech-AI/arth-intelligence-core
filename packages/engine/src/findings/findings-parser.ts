/**
 * findings-parser — turn a cloud run's uploaded artifacts (path → content) into
 * a structured FindingsDoc the findings UI renders. Pure.
 *
 * calibrate artifacts:
 *   .claude/project-profile.md            → projectName + H2 sections
 *   .claude/knowledge/shared/*.md         → conventions / patterns / domain / …
 * planning artifacts:
 *   .claude/specs/<feature>.md            → frontmatter (feature, feasibility) + H2 sections
 *   .claude/specs/<feature>-design.html   → self-styled HTML, embedded as-is
 */

import type {
  CalibrateFindings,
  CustomAgent,
  DiscoverySummary,
  FindingsDoc,
  FindingsSection,
  KGCluster,
  KGEdge,
  KGNode,
  KnowledgeGraph,
  KnowledgeStats,
  PlanningFindings,
  TechDebtSummary,
} from "@arth/shared";
import type { CloudRunKind } from "../runs/run-kind.js";

// ── helpers ───────────────────────────────────────────────────────────────────

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Strip a leading `---\n…\n---` frontmatter block; return { frontmatter, body }. */
function splitFrontmatter(md: string): { fm: Record<string, string>; body: string } {
  const m = md.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { fm: {}, body: md };
  const fm: Record<string, string> = {};
  for (const line of (m[1] ?? "").split("\n")) {
    const kv = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (kv && kv[1]) fm[kv[1]] = (kv[2] ?? "").trim();
  }
  return { fm, body: m[2] ?? "" };
}

/** Split markdown body into H2 (`## `) sections. Content before the first H2 is ignored. */
function h2Sections(body: string): FindingsSection[] {
  const out: FindingsSection[] = [];
  const parts = body.split(/\n(?=## )/);
  for (const part of parts) {
    const m = part.match(/^##\s+(.+?)\s*\n([\s\S]*)$/);
    if (!m) continue;
    const title = (m[1] ?? "").trim();
    out.push({ id: slug(title), title, markdown: (m[2] ?? "").trim() });
  }
  return out;
}

function firstProseLine(markdown: string): string | null {
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("|") || line.startsWith("```")) continue;
    return line.replace(/^[-*]\s*/, "");
  }
  return null;
}

/** Find an artifact by suffix match (paths may be absolute or repo-relative). */
function findArtifact(artifacts: Record<string, string>, suffix: string): string | null {
  for (const [path, content] of Object.entries(artifacts)) {
    if (path === suffix || path.endsWith(suffix)) return content;
  }
  return null;
}

/** All artifacts whose path matches a regex, as [path, content] pairs. */
function findArtifactsMatching(
  artifacts: Record<string, string>,
  re: RegExp
): Array<[string, string]> {
  return Object.entries(artifacts).filter(([path]) => re.test(path));
}

// ── custom agents (.claude/agents/*.md) ───────────────────────────────────────

const AGENT_PATH_RE = /(^|\/)\.claude\/agents\/[^/]+\.md$/;

export function parseCustomAgents(artifacts: Record<string, string>): CustomAgent[] {
  const out: CustomAgent[] = [];
  for (const [path, content] of findArtifactsMatching(artifacts, AGENT_PATH_RE)) {
    const { fm } = splitFrontmatter(content);
    const fileName = (path.split("/").pop() ?? "").replace(/\.md$/, "");
    const name = (fm["name"] || fileName).trim();
    if (!name) continue;
    const description = fm["description"]?.replace(/^["']|["']$/g, "").trim() || null;
    out.push({ name, description });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

// ── knowledge graph (adapter #1: graph.jsonl) ─────────────────────────────────
// The toolkit's KG is a JSONL of typed nodes (convention|pattern|domain|decision|
// vocabulary|otel) with keywords + weight; there are NO explicit edges — relations
// are keyword overlap. We normalize to the store-agnostic KnowledgeGraph model:
// cluster-by-type (the hierarchy) + edges derived from shared keywords. When the
// memory/KG backend changes, replace ONLY this adapter.

const GRAPH_PATH_RE = /(^|\/)\.claude\/knowledge\/(graph\/)?graph\.jsonl$/;

const CLUSTER_LABELS: Record<string, string> = {
  convention: "Conventions",
  pattern: "Patterns",
  domain: "Domain",
  decision: "Decisions",
  vocabulary: "Vocabulary",
  otel: "Observability",
};

/** Min shared keywords to draw an edge, and a per-node fan-out cap (keep it readable). */
const EDGE_MIN_SHARED = 2;
const EDGE_MAX_PER_NODE = 6;

function toStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string");
}

export function adaptGraphJsonl(jsonl: string): KnowledgeGraph {
  const nodes: KGNode[] = [];
  for (const raw of jsonl.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // tolerate header/garbage lines
    }
    const id = typeof obj["id"] === "string" ? obj["id"] : null;
    if (!id) continue; // header/meta lines have no id
    const type = typeof obj["type"] === "string" ? obj["type"] : "other";
    const label =
      (typeof obj["heading"] === "string" && obj["heading"]) ||
      (typeof obj["body"] === "string" && obj["body"]) ||
      id;
    // parent_section is the mid-level group, but "Source: …" markers aren't real
    // sections — drop those to null so the hierarchy stays meaningful.
    const rawSection = typeof obj["parent_section"] === "string" ? obj["parent_section"].trim() : "";
    const section = rawSection && !/^source:/i.test(rawSection) ? rawSection : null;
    nodes.push({
      id,
      label: String(label).slice(0, 200),
      type,
      section,
      keywords: toStringArray(obj["keywords"]),
      weight: typeof obj["weight"] === "number" ? obj["weight"] : 1,
      source: typeof obj["source"] === "string" ? obj["source"] : null,
    });
  }

  // Derive edges from shared keywords (the toolkit's implicit relation), capped.
  const edges: KGEdge[] = [];
  const fanout = new Map<string, number>();
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i]!;
    if (a.keywords.length === 0) continue;
    const aKw = new Set(a.keywords);
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j]!;
      let shared = 0;
      for (const k of b.keywords) if (aKw.has(k)) shared++;
      if (shared < EDGE_MIN_SHARED) continue;
      if ((fanout.get(a.id) ?? 0) >= EDGE_MAX_PER_NODE) break;
      if ((fanout.get(b.id) ?? 0) >= EDGE_MAX_PER_NODE) continue;
      edges.push({ source: a.id, target: b.id, weight: shared });
      fanout.set(a.id, (fanout.get(a.id) ?? 0) + 1);
      fanout.set(b.id, (fanout.get(b.id) ?? 0) + 1);
    }
  }

  // Clusters = the type hierarchy (drill down → nodes of that type).
  const counts = new Map<string, number>();
  for (const n of nodes) counts.set(n.type, (counts.get(n.type) ?? 0) + 1);
  const clusters: KGCluster[] = [...counts.entries()]
    .map(([id, count]) => ({ id, label: CLUSTER_LABELS[id] ?? id, count }))
    .sort((a, b) => b.count - a.count);

  return { nodes, edges, clusters };
}

export function parseKnowledgeGraph(artifacts: Record<string, string>): KnowledgeGraph | null {
  const entry = findArtifactsMatching(artifacts, GRAPH_PATH_RE)[0];
  if (!entry) return null;
  const graph = adaptGraphJsonl(entry[1]);
  return graph.nodes.length > 0 ? graph : null;
}

// ── tech debt (tech-debt-baseline.json) ───────────────────────────────────────

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export function parseTechDebt(artifacts: Record<string, string>): TechDebtSummary | null {
  const raw = findArtifact(artifacts, ".claude/knowledge/shared/tech-debt-baseline.json");
  if (!raw) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const f = (obj["findings"] ?? {}) as Record<string, unknown>;
  const d = obj["delta_vs_baseline"] as Record<string, unknown> | undefined;
  return {
    timestamp: typeof obj["timestamp"] === "string" ? obj["timestamp"] : null,
    scope: typeof obj["scope"] === "string" ? obj["scope"] : null,
    dimensions: toStringArray(obj["dimensions_run"]),
    findings: {
      critical: num(f["critical"]),
      important: num(f["important"]),
      suggestion: num(f["suggestion"]),
    },
    delta: d ? { new: num(d["new"]), resolved: num(d["resolved"]) } : null,
  };
}

// ── knowledge stats (meta/stats.md) ───────────────────────────────────────────

export function parseKnowledgeStats(artifacts: Record<string, string>): KnowledgeStats | null {
  const md = findArtifact(artifacts, ".claude/knowledge/meta/stats.md");
  if (!md) return null;
  const grab = (label: string): string | null => {
    const m = md.match(new RegExp(`\\*\\*${label}\\*\\*:\\s*(.+)`, "i"));
    return m?.[1]?.trim() ?? null;
  };
  const total = grab("Total entries");
  const sessions = grab("Sessions since calibration");
  return {
    totalEntries: total ? parseInt(total, 10) || null : null,
    lastCalibration: grab("Last calibration"),
    sessionsSinceCalibration: sessions !== null ? (parseInt(sessions, 10) ?? null) : null,
    nextRescan: grab("Next recommended rescan"),
  };
}

// ── qa-knowledge / insights / external ────────────────────────────────────────

function sectionFromFile(content: string, fallbackTitle: string): FindingsSection {
  const h1 = content.match(/^#\s+(.+?)\s*$/m);
  const title = h1?.[1]?.trim() || fallbackTitle;
  // strip the leading H1 + html comments for a clean body
  const body = content
    .replace(/^#\s+.+$/m, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
  return { id: slug(title), title, markdown: body };
}

function fileTitle(path: string): string {
  return (path.split("/").pop() ?? path)
    .replace(/\.md$/, "")
    .replace(/[-_]/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function parseQaKnowledge(artifacts: Record<string, string>): FindingsSection[] {
  return findArtifactsMatching(artifacts, /(^|\/)\.claude\/qa-knowledge\/[^/]+\.md$/)
    .map(([path, content]) => sectionFromFile(content, fileTitle(path)))
    .filter((s) => s.markdown.length > 0)
    .sort((a, b) => a.title.localeCompare(b.title));
}

const INSIGHT_PATH_RE =
  /(^|\/)\.claude\/knowledge\/(workflows|agents|skills)\/[^/]+\.md$|(^|\/)\.claude\/knowledge\/meta\/change-detection\.md$/;

export function parseInsights(artifacts: Record<string, string>): FindingsSection[] {
  return findArtifactsMatching(artifacts, INSIGHT_PATH_RE)
    .map(([path, content]) => sectionFromFile(content, fileTitle(path)))
    .filter((s) => s.markdown.length > 0)
    .sort((a, b) => a.title.localeCompare(b.title));
}

// ── calibrate ───────────────────────────────────────────────────────────────

export function parseCalibrateFindings(artifacts: Record<string, string>): CalibrateFindings {
  const profile = findArtifact(artifacts, ".claude/project-profile.md") ?? "";
  const { body } = splitFrontmatter(profile);
  const nameMatch = profile.match(/^#\s+Project Profile\s*[—-]\s*(.+?)\s*$/m);
  const sections = h2Sections(body);
  const arch = sections.find((s) => /architecture/i.test(s.title));

  const know = (suffix: string) =>
    findArtifact(artifacts, `.claude/knowledge/shared/${suffix}`) ?? undefined;

  const agents = parseCustomAgents(artifacts);
  const graph = parseKnowledgeGraph(artifacts);
  const techDebt = parseTechDebt(artifacts);
  const stats = parseKnowledgeStats(artifacts);
  const qaKnowledge = parseQaKnowledge(artifacts);
  const insights = parseInsights(artifacts);
  const externalSources = findArtifact(artifacts, ".claude/knowledge/external/sources.md");
  const knowledgeFiles = findArtifactsMatching(
    artifacts,
    /(^|\/)\.claude\/knowledge\/shared\/[^/]+\.md$/
  ).length;
  const techDebtFindings = techDebt
    ? techDebt.findings.critical + techDebt.findings.important + techDebt.findings.suggestion
    : 0;

  return {
    kind: "cloud-calibrate",
    projectName: nameMatch?.[1]?.trim() ?? null,
    summary: arch ? firstProseLine(arch.markdown) : null,
    sections,
    knowledge: {
      conventions: know("conventions.md"),
      patterns: know("patterns.md"),
      domain: know("domain.md"),
      vocabulary: know("vocabulary.md"),
      decisions: know("decisions.md"),
      bestPractices: know("best-practices.md"),
      deployment: know("deployment.md"),
    },
    agents,
    graph,
    techDebt,
    stats,
    qaKnowledge,
    insights,
    externalSources,
    counts: {
      sections: sections.length,
      knowledgeFiles,
      agents: agents.length,
      graphNodes: graph?.nodes.length ?? 0,
      graphEdges: graph?.edges.length ?? 0,
      techDebtFindings,
    },
  };
}

// ── planning ──────────────────────────────────────────────────────────────────

export function parsePlanningFindings(
  artifacts: Record<string, string>,
  featureName?: string
): PlanningFindings {
  // Prefer the named PRD; else the first specs/*.md that isn't a -design sibling.
  let prd: string | null = null;
  let feature = featureName ?? null;
  if (featureName) prd = findArtifact(artifacts, `.claude/specs/${featureName}.md`);
  if (!prd) {
    for (const [path, content] of Object.entries(artifacts)) {
      if (/\.claude\/specs\/.+\.md$/.test(path) && !/-design\.md$/.test(path)) {
        prd = content;
        const m = path.match(/specs\/(.+)\.md$/);
        if (m && !feature) feature = m[1] ?? null;
        break;
      }
    }
  }

  const { fm, body } = splitFrontmatter(prd ?? "");
  if (fm["feature"]) feature = fm["feature"];
  const feas = (fm["feasibility"] ?? "").toUpperCase();
  const feasibility =
    feas === "GREEN" || feas === "YELLOW" || feas === "RED" ? (feas as "GREEN" | "YELLOW" | "RED") : null;

  const designHtml =
    (feature && findArtifact(artifacts, `.claude/specs/${feature}-design.html`)) ||
    findFirstDesignHtml(artifacts);

  return {
    kind: "cloud-planning",
    feature,
    feasibility,
    sections: h2Sections(body),
    designHtml: designHtml ?? null,
  };
}

function findFirstDesignHtml(artifacts: Record<string, string>): string | null {
  for (const [path, content] of Object.entries(artifacts)) {
    if (/-design\.html$/.test(path)) return content;
  }
  return null;
}

// ── entry ───────────────────────────────────────────────────────────────────

export function parseFindings(
  kind: CloudRunKind,
  artifacts: Record<string, string>,
  featureName?: string
): FindingsDoc {
  return kind === "cloud-calibrate"
    ? parseCalibrateFindings(artifacts)
    : parsePlanningFindings(artifacts, featureName);
}
