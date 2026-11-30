/**
 * Tests for the cloud findings parser (pure).
 * See docs/cloud-calibrate-agentcore-architecture.md.
 */
import { describe, it, expect } from "vitest";
import {
  parseFindings,
  parseCalibrateFindings,
  parsePlanningFindings,
  parseCustomAgents,
  parseKnowledgeGraph,
  adaptGraphJsonl,
  parseTechDebt,
  parseKnowledgeStats,
  parseQaKnowledge,
  parseInsights,
} from "../findings/findings-parser.js";

const PROFILE = `# Project Profile — arth

## Architecture
Turborepo monorepo, ESM throughout. The engine ingests OTLP.

### Key Directories
| Dir | Purpose |
|-----|---------|
| packages/engine | core |

## Coding Conventions
Use \`unknown\` not \`any\`.

## Domain Model
Sessions, traces, spans.
`;

const CONVENTIONS = `## Source: /calibrate deep scan
- No console.log in prod.`;

describe("parseCalibrateFindings", () => {
  const artifacts = {
    ".claude/project-profile.md": PROFILE,
    ".claude/knowledge/shared/conventions.md": CONVENTIONS,
  };
  it("extracts project name, summary, sections, and knowledge", () => {
    const f = parseCalibrateFindings(artifacts);
    expect(f.kind).toBe("cloud-calibrate");
    expect(f.projectName).toBe("arth");
    expect(f.summary).toBe("Turborepo monorepo, ESM throughout. The engine ingests OTLP.");
    expect(f.sections.map((s) => s.title)).toEqual([
      "Architecture",
      "Coding Conventions",
      "Domain Model",
    ]);
    expect(f.sections[0]!.id).toBe("architecture");
    expect(f.knowledge.conventions).toContain("No console.log");
  });
  it("works through the parseFindings entry point", () => {
    const f = parseFindings("cloud-calibrate", artifacts);
    expect(f.kind).toBe("cloud-calibrate");
  });
  it("tolerates missing artifacts", () => {
    const f = parseCalibrateFindings({});
    expect(f.projectName).toBeNull();
    expect(f.sections).toEqual([]);
    expect(f.agents).toEqual([]);
    expect(f.graph).toBeNull();
    expect(f.techDebt).toBeNull();
    expect(f.stats).toBeNull();
    expect(f.qaKnowledge).toEqual([]);
    expect(f.insights).toEqual([]);
    expect(f.externalSources).toBeNull();
    expect(f.counts).toEqual({
      sections: 0, knowledgeFiles: 0, agents: 0, graphNodes: 0, graphEdges: 0, techDebtFindings: 0,
    });
  });
});

describe("parseTechDebt", () => {
  const TD = JSON.stringify({
    timestamp: "2026-06-13",
    scope: "backend/app frontend/src",
    dimensions_run: ["dry", "dead_code", "smells"],
    findings: { critical: 6, important: 17, suggestion: 11 },
    delta_vs_baseline: { new: 34, resolved: 0 },
  });
  it("parses structured tech-debt baseline", () => {
    const td = parseTechDebt({ ".claude/knowledge/shared/tech-debt-baseline.json": TD })!;
    expect(td.findings).toEqual({ critical: 6, important: 17, suggestion: 11 });
    expect(td.dimensions).toEqual(["dry", "dead_code", "smells"]);
    expect(td.delta).toEqual({ new: 34, resolved: 0 });
    expect(td.scope).toBe("backend/app frontend/src");
  });
  it("returns null when absent or malformed", () => {
    expect(parseTechDebt({})).toBeNull();
    expect(parseTechDebt({ ".claude/knowledge/shared/tech-debt-baseline.json": "{not json" })).toBeNull();
  });
});

describe("parseKnowledgeStats", () => {
  const STATS = `# Knowledge Base Stats

**Total entries**: 80
**Last calibration**: 2026-06-10 (full scan)
**Sessions since calibration**: 0
**Next recommended rescan**: 2026-07-10 (1 month)
`;
  it("extracts totals + staleness from stats.md", () => {
    const s = parseKnowledgeStats({ ".claude/knowledge/meta/stats.md": STATS })!;
    expect(s.totalEntries).toBe(80);
    expect(s.lastCalibration).toBe("2026-06-10 (full scan)");
    expect(s.sessionsSinceCalibration).toBe(0);
    expect(s.nextRescan).toBe("2026-07-10 (1 month)");
  });
  it("returns null when absent", () => {
    expect(parseKnowledgeStats({})).toBeNull();
  });
});

describe("parseQaKnowledge + parseInsights", () => {
  it("reads qa-knowledge/*.md as sections (h1 title, body)", () => {
    const qa = parseQaKnowledge({
      ".claude/qa-knowledge/bug-patterns.md": "# QA Bug Patterns\n\n- pattern A\n",
      ".claude/qa-knowledge/coverage-gaps.md": "# Known Coverage Gaps\n\n- gap B\n",
    });
    expect(qa.map((s) => s.title)).toEqual(["Known Coverage Gaps", "QA Bug Patterns"]);
    expect(qa[1]!.markdown).toContain("pattern A");
  });
  it("reads workflows/agents/skills knowledge as insights", () => {
    const ins = parseInsights({
      ".claude/knowledge/workflows/effective.md": "# Effective Workflows\n\n- w1\n",
      ".claude/knowledge/agents/tech-debt.md": "# Agent Tech Debt\n\n- a1\n",
      ".claude/knowledge/shared/conventions.md": "# not an insight",
    });
    expect(ins.map((s) => s.title).sort()).toEqual(["Agent Tech Debt", "Effective Workflows"]);
  });
});

describe("parseCustomAgents", () => {
  it("extracts name + description from .claude/agents/*.md frontmatter, sorted", () => {
    const agents = parseCustomAgents({
      ".claude/agents/zeta-agent.md": `---\nname: zeta-agent\ndescription: "Does Z things"\n---\nbody`,
      ".claude/agents/alpha-agent.md": `---\nname: alpha-agent\ndescription: Does A things\n---`,
      ".claude/agents/no-fm.md": `just a body, name from filename`,
      ".claude/project-profile.md": "not an agent",
    });
    expect(agents.map((a) => a.name)).toEqual(["alpha-agent", "no-fm", "zeta-agent"]);
    expect(agents.find((a) => a.name === "zeta-agent")?.description).toBe("Does Z things");
    expect(agents.find((a) => a.name === "no-fm")?.description).toBeNull();
  });
  it("returns [] when there are no agents", () => {
    expect(parseCustomAgents({ ".claude/project-profile.md": "x" })).toEqual([]);
  });
});

describe("knowledge graph adapter (graph.jsonl)", () => {
  const JSONL = [
    `{"version":1,"type":"header"}`, // header line — no id, skipped
    `{"id":"conv-001","type":"convention","heading":"Use unknown not any","keywords":["typescript","types","strict"],"weight":1.2,"source":"profile"}`,
    `{"id":"pat-001","type":"pattern","heading":"Async repos","keywords":["typescript","types","async"],"weight":1.0}`,
    `{"id":"dom-001","type":"domain","heading":"Sessions","keywords":["session","trace"],"weight":1.0}`,
    `garbage line that is not json`,
  ].join("\n");

  it("normalizes nodes, clusters by type, derives keyword-overlap edges", () => {
    const g = adaptGraphJsonl(JSONL);
    expect(g.nodes.map((n) => n.id).sort()).toEqual(["conv-001", "dom-001", "pat-001"]);
    // conv-001 & pat-001 share typescript+types (2) → an edge; dom-001 shares <2 → none
    expect(g.edges).toHaveLength(1);
    expect(g.edges[0]).toMatchObject({ weight: 2 });
    const ids = [g.edges[0]!.source, g.edges[0]!.target].sort();
    expect(ids).toEqual(["conv-001", "pat-001"]);
    // clusters = type hierarchy, with human labels
    expect(g.clusters.map((c) => c.id).sort()).toEqual(["convention", "domain", "pattern"]);
    expect(g.clusters.find((c) => c.id === "convention")?.label).toBe("Conventions");
  });

  it("parseKnowledgeGraph finds graph.jsonl by path and returns null when absent", () => {
    expect(parseKnowledgeGraph({ ".claude/knowledge/graph.jsonl": JSONL })?.nodes).toHaveLength(3);
    expect(parseKnowledgeGraph({ ".claude/knowledge/graph/graph.jsonl": JSONL })?.nodes).toHaveLength(3);
    expect(parseKnowledgeGraph({ ".claude/project-profile.md": "x" })).toBeNull();
  });

  it("calibrate findings cover ALL outputs (graph, agents, tech-debt, stats, qa, insights, external, counts)", () => {
    const f = parseCalibrateFindings({
      ".claude/project-profile.md": PROFILE,
      ".claude/knowledge/shared/conventions.md": CONVENTIONS,
      ".claude/knowledge/shared/best-practices.md": "## BP\n- do X",
      ".claude/knowledge/graph/graph.jsonl": `{"_schema":1,"_node_count":2}\n${JSONL}`,
      ".claude/agents/acme-backend.md": `---\nname: acme-backend\ndescription: Backend\n---`,
      ".claude/knowledge/shared/tech-debt-baseline.json": JSON.stringify({ findings: { critical: 2, important: 3, suggestion: 5 } }),
      ".claude/knowledge/meta/stats.md": "**Total entries**: 42\n**Last calibration**: 2026-06-10",
      ".claude/qa-knowledge/bug-patterns.md": "# Bug Patterns\n- p",
      ".claude/knowledge/workflows/effective.md": "# Effective\n- w",
      ".claude/knowledge/external/sources.md": "# External\n- Notion",
    });
    expect(f.agents.map((a) => a.name)).toEqual(["acme-backend"]);
    expect(f.graph?.nodes).toHaveLength(3);
    expect(f.techDebt?.findings).toEqual({ critical: 2, important: 3, suggestion: 5 });
    expect(f.stats?.totalEntries).toBe(42);
    expect(f.qaKnowledge.map((s) => s.title)).toContain("Bug Patterns");
    expect(f.insights.map((s) => s.title)).toContain("Effective");
    expect(f.externalSources).toContain("Notion");
    expect(f.counts.techDebtFindings).toBe(10);
    expect(f.counts.graphNodes).toBe(3);
    expect(f.counts.agents).toBe(1);
    expect(f.knowledge.bestPractices).toContain("do X");
  });
});

const PRD = `---
feature: oauth-login
generated: 2026-06-15
feasibility: GREEN
design_spec: .claude/specs/oauth-login-design.html
---

# PRD: oauth-login

## User Stories
US-1 [P0] As a user...

## Edge Cases
EC-1 token expiry.
`;

describe("parsePlanningFindings", () => {
  const artifacts = {
    ".claude/specs/oauth-login.md": PRD,
    ".claude/specs/oauth-login-design.html": "<html><body>design</body></html>",
  };
  it("extracts feature, feasibility, sections, and design html", () => {
    const f = parsePlanningFindings(artifacts, "oauth-login");
    expect(f.kind).toBe("cloud-planning");
    expect(f.feature).toBe("oauth-login");
    expect(f.feasibility).toBe("GREEN");
    expect(f.sections.map((s) => s.title)).toEqual(["User Stories", "Edge Cases"]);
    expect(f.designHtml).toContain("design");
  });
  it("auto-discovers the PRD when no feature name is given", () => {
    const f = parsePlanningFindings(artifacts);
    expect(f.feature).toBe("oauth-login");
  });
  it("returns null feasibility when absent", () => {
    const f = parsePlanningFindings({ ".claude/specs/x.md": "## A\nbody" }, "x");
    expect(f.feasibility).toBeNull();
    expect(f.designHtml).toBeNull();
  });
});
