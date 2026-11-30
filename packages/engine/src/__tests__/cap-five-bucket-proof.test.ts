/**
 * cap-five-bucket-proof.test.ts — end-to-end attribution proof on real Postgres.
 *
 * Seeds ONE meaningful session with interleaved owner (lifecycle) spans and
 * cost-bearing assistant turns, then runs the real classifySpanCosts() and asserts
 * EVERY owner bucket resolves correctly, at unit-level cost AND aggregate rollup:
 *
 *   DC  — naked turn before any skill ran (no preceding owner) → direct
 *   TK  — cost turn after a toolkit skill (tech-debt)          → correlated
 *   3P  — cost turn after a vendored 3rd-party skill (brainstorming, superpowers) → correlated
 *   3P  — cost turn after an installed plugin (gstack:foo, namespaced) → correlated
 *   3P  — cost turn whose own skill_name is plugin-namespaced (gstack:foo) → namespace (direct)
 *   CC  — cost turn after a Claude-native command (review)     → correlated
 *
 * Gated on DATABASE_URL (dev DB :5433). Run:
 *   DATABASE_URL=postgres://arth:arth@localhost:5433/arth_engine \
 *     pnpm --filter @arth/engine test -- cap-five-bucket-proof
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";

const hasDatabaseUrl = Boolean(process.env["DATABASE_URL"]);

describe.skipIf(!hasDatabaseUrl)("CAP — five-bucket attribution proof (real DB)", () => {
  let db: import("../state/db.js").EngineDb;
  let client: import("postgres").Sql;

  const RUN = `cap5-${Date.now()}`;
  const traceId = `tr-${RUN}`;
  const sessionId = `sess-${RUN}`;
  const BASE = 1700000000000000000n; // ns

  async function cleanup(): Promise<void> {
    await client`DELETE FROM turn_cost_facts WHERE session_id = ${sessionId}`;
    await client`DELETE FROM spans WHERE trace_id = ${traceId}`;
    await client`DELETE FROM traces WHERE trace_id = ${traceId}`;
  }

  // Lifecycle/owner span (timeline anchor) — has skill/agent, no model/cost.
  async function ownerSpan(id: string, offset: bigint, col: "skill_name" | "agent_name", val: string): Promise<void> {
    const startNs = (BASE + offset).toString();
    const skill = col === "skill_name" ? val : null;
    const agent = col === "agent_name" ? val : null;
    await client`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, skill_name, agent_name, event_type, start_ns, attributes)
      VALUES (${id}, ${traceId}, NULL, 'session.response', ${skill}, ${agent}, 'Stop', ${startNs}, '{}'::jsonb)
      ON CONFLICT (span_id) DO NOTHING
    `;
  }

  // Cost-bearing assistant turn — model + cost.usd, optional skill_name.
  async function costSpan(id: string, offset: bigint, costUsd: number, skillName: string | null = null): Promise<void> {
    const startNs = (BASE + offset).toString();
    const attrs = JSON.stringify({ model: "claude-opus-4-8", "cost.usd": costUsd, input_tokens: 100, output_tokens: 50 });
    await client`
      INSERT INTO spans (span_id, trace_id, parent_span_id, name, skill_name, agent_name, event_type, start_ns, attributes)
      VALUES (${id}, ${traceId}, NULL, 'claude-opus-4-8', ${skillName}, NULL, 'assistant_turn', ${startNs}, ${attrs}::jsonb)
      ON CONFLICT (span_id) DO NOTHING
    `;
  }

  beforeAll(async () => {
    const { createDb } = await import("../state/db.js");
    const r = createDb(process.env["DATABASE_URL"]!);
    db = r.db;
    client = r.client;
    await cleanup();
    await client`INSERT INTO traces (trace_id, session_id, tool) VALUES (${traceId}, ${sessionId}, 'claude-code') ON CONFLICT (trace_id) DO NOTHING`;

    // Owner anchors (lifecycle spans)
    await ownerSpan(`o-tk-${RUN}`, 100n, "agent_name", "tech-debt");      // TK
    await ownerSpan(`o-3pv-${RUN}`, 200n, "agent_name", "brainstorming"); // 3P vendored (superpowers)
    await ownerSpan(`o-3pn-${RUN}`, 300n, "agent_name", "gstack:foo");    // 3P installed plugin (namespaced)
    await ownerSpan(`o-cc-${RUN}`, 400n, "skill_name", "review");         // CC native command

    // Cost turns (the things classifySpanCosts produces facts for)
    await costSpan(`c-dc-${RUN}`, 50n, 0.50);                     // DC  — before any skill
    await costSpan(`c-tk-${RUN}`, 110n, 0.10);                    // TK  — after tech-debt
    await costSpan(`c-3pv-${RUN}`, 210n, 0.20);                   // 3P  — after brainstorming
    await costSpan(`c-3pn-${RUN}`, 310n, 0.30);                   // 3P  — after gstack:foo (correlated)
    await costSpan(`c-3pd-${RUN}`, 320n, 0.05, "gstack:foo");     // 3P  — own namespaced skill (direct)
    await costSpan(`c-cc-${RUN}`, 410n, 0.40);                    // CC  — after review

    const { classifySpanCosts } = await import("../ingestion/classify-owner.js");
    await classifySpanCosts(db, [
      `c-dc-${RUN}`, `c-tk-${RUN}`, `c-3pv-${RUN}`, `c-3pn-${RUN}`, `c-3pd-${RUN}`, `c-cc-${RUN}`,
    ]);
  });

  afterAll(async () => {
    await cleanup();
    await client.end();
  });

  async function fact(spanId: string) {
    const rows = await client<Array<{ owner_bucket: string; owner_source: string | null; cost_usd: string }>>`
      SELECT owner_bucket, owner_source, cost_usd FROM turn_cost_facts WHERE span_id = ${spanId}
    `;
    return rows[0];
  }

  it("DC — naked turn before any skill → direct, $0.50", async () => {
    const f = await fact(`c-dc-${RUN}`);
    expect(f.owner_bucket).toBe("DC");
    expect(f.owner_source).toBe("direct");
    expect(Number(f.cost_usd)).toBeCloseTo(0.5, 6);
  });

  it("TK — cost turn after tech-debt → correlated, $0.10", async () => {
    const f = await fact(`c-tk-${RUN}`);
    expect(f.owner_bucket).toBe("TK");
    expect(f.owner_source).toBe("correlated");
    expect(Number(f.cost_usd)).toBeCloseTo(0.1, 6);
  });

  it("3P vendored — cost turn after brainstorming (superpowers) → correlated, $0.20", async () => {
    const f = await fact(`c-3pv-${RUN}`);
    expect(f.owner_bucket).toBe("3P");
    expect(f.owner_source).toBe("correlated");
    expect(Number(f.cost_usd)).toBeCloseTo(0.2, 6);
  });

  it("3P plugin — cost turn after gstack:foo (namespaced) → correlated, $0.30", async () => {
    const f = await fact(`c-3pn-${RUN}`);
    expect(f.owner_bucket).toBe("3P");
    expect(f.owner_source).toBe("correlated");
    expect(Number(f.cost_usd)).toBeCloseTo(0.3, 6);
  });

  it("3P plugin — own namespaced skill_name gstack:foo → namespace (direct), $0.05", async () => {
    const f = await fact(`c-3pd-${RUN}`);
    expect(f.owner_bucket).toBe("3P");
    expect(f.owner_source).toBe("namespace");
    expect(Number(f.cost_usd)).toBeCloseTo(0.05, 6);
  });

  it("CC — cost turn after review (native command) → correlated, $0.40", async () => {
    const f = await fact(`c-cc-${RUN}`);
    expect(f.owner_bucket).toBe("CC");
    expect(f.owner_source).toBe("correlated");
    expect(Number(f.cost_usd)).toBeCloseTo(0.4, 6);
  });

  it("AGGREGATE rollup — per-bucket sums + grand total reconcile exactly", async () => {
    const rows = await client<Array<{ owner_bucket: string; total: string; correlated: string | null; n: string }>>`
      SELECT owner_bucket,
             SUM(cost_usd) AS total,
             SUM(cost_usd) FILTER (WHERE owner_source = 'correlated') AS correlated,
             COUNT(*) AS n
      FROM turn_cost_facts WHERE session_id = ${sessionId}
      GROUP BY owner_bucket ORDER BY owner_bucket
    `;
    const byBucket = Object.fromEntries(rows.map((r) => [r.owner_bucket, r]));

    // Unit-level sums per bucket
    expect(Number(byBucket["DC"].total)).toBeCloseTo(0.5, 6);
    expect(Number(byBucket["TK"].total)).toBeCloseTo(0.1, 6);
    expect(Number(byBucket["CC"].total)).toBeCloseTo(0.4, 6);
    expect(Number(byBucket["3P"].total)).toBeCloseTo(0.55, 6); // 0.20 + 0.30 + 0.05

    // Correlated subset (the dashboard "via active skill" split)
    expect(Number(byBucket["TK"].correlated)).toBeCloseTo(0.1, 6);
    expect(Number(byBucket["CC"].correlated)).toBeCloseTo(0.4, 6);
    expect(Number(byBucket["3P"].correlated)).toBeCloseTo(0.5, 6); // 0.20 + 0.30 (the $0.05 is namespace, not correlated)
    expect(byBucket["DC"].correlated).toBeNull();                  // DC is never correlated

    // Grand total reconciles to the sum of every injected turn
    const grand = rows.reduce((s, r) => s + Number(r.total), 0);
    expect(grand).toBeCloseTo(0.5 + 0.1 + 0.2 + 0.3 + 0.05 + 0.4, 6); // 1.55
    expect(Number(byBucket["3P"].n)).toBe(3);
  });
});
