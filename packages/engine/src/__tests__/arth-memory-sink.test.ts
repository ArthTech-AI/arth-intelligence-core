/**
 * ArthMemorySink (Phase 2) — mapping rules, deterministic source_ids (F4),
 * prose quarantine (F5), and fail-open behaviour (F8).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mapKnowledge, ArthMemorySink } from "../memory/arth-memory-sink.js";
import { memorySandboxEnv } from "../memory/sandbox-env.js";
import { constraintGate } from "../memory/constraint-gate.js";
import { probeMemory, resetMemoryAttachment } from "../memory/config.js";
import { verifyArthJwt } from "../memory/jwt.js";
import type { KnowledgeSinkInput, PatternRow, SessionInsightRow } from "../knowledge/sink.js";
import type { CalibrateFindings } from "@arth/shared";

const SCOPE = "acme-corp/widget";

function findings(): CalibrateFindings {
  return {
    kind: "cloud-calibrate",
    projectName: "arth",
    summary: "monorepo",
    sections: [
      { id: "architecture", title: "Architecture", markdown: "Hono engine + Next dashboard.\nMore." },
    ],
    knowledge: {},
    agents: [],
    graph: {
      nodes: [
        { id: "n1", label: "Drizzle owns the schema", type: "convention", section: "Architecture", keywords: ["drizzle"], weight: 3, source: null },
        { id: "n2", label: "Chose Postgres over SQLite", type: "decision", section: null, keywords: [], weight: 2, source: null },
      ],
      edges: [{ source: "n1", target: "n2", weight: 1 }],
      clusters: [],
    },
    techDebt: null,
    stats: null,
    qaKnowledge: [],
    insights: [],
    externalSources: null,
    counts: {
      sections: 1, knowledgeFiles: 0, agents: 0,
      graphNodes: 2, graphEdges: 1, techDebtFindings: 0,
    },
  };
}

function patternRow(over: Partial<PatternRow> = {}): PatternRow {
  return {
    id: "pat_1",
    projectId: SCOPE,
    type: "risk_pattern",
    trigger: "editing drizzle migrations by hand",
    outcome: "db:push fails on checksum mismatch",
    confidence: 0.8,
    count: 3,
    lastSeen: "2026-07-01T00:00:00Z",
    createdAt: "2026-06-01T00:00:00Z",
    ...over,
  };
}

function insightRow(): SessionInsightRow {
  return {
    id: "ins_1",
    projectId: SCOPE,
    insightType: "behavior_pattern",
    category: "workflow",
    title: "Long sessions revert more",
    description: "Sessions over 2h show a 3x revert rate; consider /clear.",
    metric: "{}",
    confidence: 0.7,
    dataPoints: 12,
    actionable: 1,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-01T00:00:00Z",
  };
}

function input(): KnowledgeSinkInput {
  return {
    projectId: SCOPE,
    runId: "run_abc",
    findings: findings(),
    patterns: [patternRow(), patternRow({ id: "pat_2", type: "decision_outcome", trigger: "used vitest", outcome: "fast CI", count: 5 })],
    insights: [insightRow()],
  };
}

describe("mapKnowledge", () => {
  it("maps KG nodes to Facts and decision nodes to Decisions", () => {
    const { items } = mapKnowledge(input());
    const n1 = items.find((i) => i.source_id.endsWith("node:n1"))!;
    const n2 = items.find((i) => i.source_id.endsWith("node:n2"))!;
    expect(n1.kind).toBe("fact");
    expect(n2.kind).toBe("decision");
    expect(n1.statement).toContain("Drizzle owns the schema");
  });

  it("maps KG edges and findings sections to Facts", () => {
    const { items } = mapKnowledge(input());
    const edge = items.find((i) => i.source_id.includes(":edge:"))!;
    expect(edge.kind).toBe("fact");
    expect(edge.statement).toContain("relates to");
    const section = items.find((i) => i.source_id.includes(":section:"))!;
    expect(section.kind).toBe("fact");
    expect(section.statement).toContain("Architecture");
  });

  it("maps repeated failures to SOFT constraints with a check_hint", () => {
    const { items } = mapKnowledge(input());
    const c = items.find((i) => i.kind === "constraint")!;
    expect(c.severity).toBe("SOFT");
    expect(c.check_hint).toBe("editing drizzle migrations by hand");
    expect(c.source_id).toBe("arth-intelligence:patterns:pat_1");
  });

  it("maps decision_outcome patterns to Decisions", () => {
    const { items } = mapKnowledge(input());
    const d = items.find((i) => i.source_id === "arth-intelligence:patterns:pat_2")!;
    expect(d.kind).toBe("decision");
    expect(d.statement).toBe("used vitest → fast CI");
  });

  it("sends insight prose ONLY to the ingest bucket (F5)", () => {
    const { items, prose } = mapKnowledge(input());
    expect(items.some((i) => i.source_id.includes("session_insights"))).toBe(false);
    expect(prose).toHaveLength(1);
    expect(prose[0].source_id).toBe("arth-intelligence:session_insights_v1:ins_1");
    expect(prose[0].content).toContain("Long sessions revert more");
  });

  it("every item carries the project scope and a dashboard deep-link (F1)", () => {
    const { items, prose } = mapKnowledge(input());
    for (const it of [...items, ...prose]) {
      expect(it.scope).toEqual({ level: "project", scope_key: SCOPE });
      expect(it.provenance.system).toBe("arth-intelligence");
      expect(it.provenance.dashboard_url).toContain(
        `/project/${encodeURIComponent(SCOPE)}`,
      );
    }
  });

  it("is deterministic — same input, same source_ids (F4 idempotency)", () => {
    const a = mapKnowledge(input()).items.map((i) => i.source_id);
    const b = mapKnowledge(input()).items.map((i) => i.source_id);
    expect(a).toEqual(b);
    expect(new Set(a).size).toBe(a.length); // and unique within a run
  });
});

describe("fail-open behaviour (F8)", () => {
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.ARTH_MEMORY_URL = "http://arth_api:8000";
    process.env.ARTH_MEMORY_JWT_SECRET = "shared-secret";
    resetMemoryAttachment();
  });

  afterEach(() => {
    delete process.env.ARTH_MEMORY_URL;
    delete process.env.ARTH_MEMORY_JWT_SECRET;
    globalThis.fetch = realFetch;
    resetMemoryAttachment();
    vi.restoreAllMocks();
  });

  it("skips silently when ARTH_MEMORY_URL is unset", async () => {
    delete process.env.ARTH_MEMORY_URL;
    resetMemoryAttachment();
    const result = await new ArthMemorySink().persistStructured(input());
    expect(result.skipped).toBe(true);
    expect(result.published + result.ingested + result.failed).toBe(0);
  });

  it("never throws when every POST fails — the run continues", async () => {
    globalThis.fetch = vi.fn(async (url: unknown) => {
      if (String(url).endsWith("/health")) return new Response("{}", { status: 200 });
      throw new Error("connection refused");
    }) as typeof fetch;
    await probeMemory();

    const result = await new ArthMemorySink().persistStructured(input());
    expect(result.skipped).toBe(false);
    expect(result.published).toBe(0);
    expect(result.failed).toBeGreaterThan(0);
  });

  it("publishes items and prose to the right endpoints when memory is up", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      if (!u.endsWith("/health")) {
        calls.push({ url: u, body: JSON.parse(String(init?.body ?? "{}")) });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await probeMemory();

    const result = await new ArthMemorySink().persistStructured(input());
    expect(result.failed).toBe(0);
    const memoryCalls = calls.filter((c) => c.url.endsWith("/memory"));
    const ingestCalls = calls.filter((c) => c.url.endsWith("/ingest"));
    expect(memoryCalls.length).toBe(result.published);
    expect(ingestCalls.length).toBe(1);
    // service auth header carries an Arth JWT scoped to the project
    const init = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as RequestInit;
    const auth = (init.headers as Record<string, string>).authorization;
    const claims = verifyArthJwt(auth.replace("Bearer ", ""), "shared-secret");
    expect(claims?.arth_scope_keys).toEqual([SCOPE]);
  });

  it("constraintGate skips when memory is unreachable mid-run", async () => {
    globalThis.fetch = vi.fn(async (url: unknown) => {
      if (String(url).endsWith("/health")) return new Response("{}", { status: 200 });
      throw new Error("down");
    }) as typeof fetch;
    await probeMemory();
    const gate = await constraintGate("deploy to prod", SCOPE);
    expect(gate.gate).toBe("skipped");
  });

  it("constraintGate fails on HARD violations with the constraint cited", async () => {
    globalThis.fetch = vi.fn(async (url: unknown) => {
      if (String(url).endsWith("/health")) return new Response("{}", { status: 200 });
      return new Response(JSON.stringify({
        violations: [
          { severity: "HARD", statement: "never push to main", citation: "okf/constraints/git.md" },
          { severity: "SOFT", statement: "prefer squash merges" },
        ],
      }), { status: 200 });
    }) as typeof fetch;
    await probeMemory();
    const gate = await constraintGate("push to main", SCOPE);
    expect(gate.gate).toBe("fail");
    expect(gate.hard).toHaveLength(1);
    expect(gate.soft).toHaveLength(1);
    expect(gate.narration[0]).toContain("never push to main");
    expect(gate.narration[0]).toContain("okf/constraints/git.md");
  });

  it("memorySandboxEnv injects URL + a scoped short-lived JWT when attached", async () => {
    globalThis.fetch = vi.fn(async () => new Response("{}", { status: 200 })) as typeof fetch;
    await probeMemory();
    const env = memorySandboxEnv({ runId: "run_abc", scopeKey: SCOPE });
    expect(env.ARTH_MEMORY_URL).toBe("http://arth_api:8000");
    const claims = verifyArthJwt(env.ARTH_MEMORY_JWT, "shared-secret");
    expect(claims?.arth_scope_keys).toEqual([SCOPE]);
    expect(claims!.exp - claims!.iat).toBeLessThanOrEqual(4 * 3600);
  });

  it("memorySandboxEnv is empty when memory is off", async () => {
    delete process.env.ARTH_MEMORY_URL;
    resetMemoryAttachment();
    expect(memorySandboxEnv({ runId: "r", scopeKey: SCOPE })).toEqual({});
  });
});
