/**
 * cost-report.ts — CLI command: arth cost-report
 *
 * Reads turn_cost_facts via parameterized Drizzle queries and emits:
 *   - Total cost (all scoped facts)
 *   - Cost broken down by owner_bucket (TK/CC/3P/UC/DC/?)
 *   - Cost broken down by model_tier (opus/sonnet/haiku/...)
 *   - Policy vs actual section: for each model tier in model-policy.yml,
 *     show the actual cost/turns observed at that tier.
 *
 * Options:
 *   --project <id>   Filter to a single project (by id, name, or path)
 *   --json           Machine-readable JSON output
 *
 * Degrades gracefully when:
 *   - No turn_cost_facts rows exist (zero state)
 *   - model-policy.yml is absent (policy section omitted with a clear note)
 *   - DB is unreachable (error printed, process exits 1)
 */

import { Command } from "commander";
import chalk from "chalk";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { createDb, closeDb, listProjects, turnCostFacts } from "@arth/engine";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface OwnerBreakdownRow {
  ownerBucket: string;
  costUsd: number;
  turns: number;
}

export interface ModelBreakdownRow {
  modelTier: string | null;
  costUsd: number;
  turns: number;
}

export interface PolicyEntry {
  agentKey: string;
  policyModel: string;
  /** Resolved alias (e.g. opus → claude-opus-4-7) or null if alias unknown */
  resolvedModel: string | null;
}

export interface PolicyActualRow {
  agentKey: string;
  policyModel: string;
  modelTier: string | null;
  actualCostUsd: number;
  actualTurns: number;
}

export interface CostReportResult {
  projectId: string | null;
  totalCostUsd: number;
  totalTurns: number;
  ownerBreakdown: OwnerBreakdownRow[];
  modelBreakdown: ModelBreakdownRow[];
  policyLoaded: boolean;
  policyPath: string | null;
  policyVsActual: PolicyActualRow[];
}

// ─── Raw row shape from Drizzle queries ───────────────────────────────────────

interface RawGroupRow {
  dim: string | null;
  cost_usd: string | null;
  turns: string | null;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

const MODEL_POLICY_PATH = path.join(
  os.homedir(),
  ".claude-agents",
  "model-policy.yml",
);

// Owner display order matches dashboard
const OWNER_ORDER = ["TK", "CC", "3P", "UC", "DC", "?"];

// ─── Model policy loader ──────────────────────────────────────────────────────

interface ModelPolicyYml {
  aliases?: Record<string, string>;
  agents?: Record<string, { model?: string; effort?: string; fallback?: string }>;
}

export async function loadModelPolicy(
  policyPath: string = MODEL_POLICY_PATH,
): Promise<{ policy: ModelPolicyYml | null; path: string }> {
  try {
    const raw = await fs.readFile(policyPath, "utf-8");
    // Minimal YAML parse — model-policy.yml uses simple key: value pairs.
    // We parse only what we need: aliases + agents[].model.
    // A full YAML parser is not in the CLI's deps; use line-by-line extraction.
    const policy = parseModelPolicy(raw);
    return { policy, path: policyPath };
  } catch {
    return { policy: null, path: policyPath };
  }
}

/**
 * Minimal parser for model-policy.yml. Extracts aliases and agents[].model.
 * The file is structured and machine-generated — simple line scanning suffices.
 */
export function parseModelPolicy(raw: string): ModelPolicyYml {
  const lines = raw.split("\n");
  const aliases: Record<string, string> = {};
  const agents: Record<string, { model?: string; effort?: string; fallback?: string }> = {};

  let inAliases = false;
  let inAgents = false;
  let currentAgent: string | null = null;

  for (const rawLine of lines) {
    // Strip inline comments
    const commentIdx = rawLine.indexOf("#");
    const line = commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine;
    const trimmed = line.trimEnd();

    if (trimmed === "aliases:") {
      inAliases = true;
      inAgents = false;
      currentAgent = null;
      continue;
    }
    if (trimmed === "agents:") {
      inAgents = true;
      inAliases = false;
      currentAgent = null;
      continue;
    }
    if (trimmed === "defaults:") {
      inAliases = false;
      inAgents = false;
      currentAgent = null;
      continue;
    }

    // Top-level key change (no indentation, ends with colon, not a comment)
    if (/^[a-zA-Z]/.test(trimmed) && trimmed.endsWith(":")) {
      inAliases = false;
      inAgents = false;
      currentAgent = null;
    }

    if (inAliases) {
      // e.g. "  opus: claude-opus-4-7"
      const m = trimmed.match(/^\s{2}([a-zA-Z0-9_-]+):\s*(.+)$/);
      if (m) {
        aliases[m[1]] = m[2].trim();
      }
    }

    if (inAgents) {
      // Agent key: "  architect:" (2-space indent, no sub-indent)
      const agentKey = trimmed.match(/^\s{2}([a-zA-Z0-9_-]+):$/);
      if (agentKey) {
        currentAgent = agentKey[1];
        agents[currentAgent] = {};
        continue;
      }
      // Agent field: "    model: sonnet" (4-space indent)
      if (currentAgent) {
        const fieldMatch = trimmed.match(/^\s{4}(model|effort|fallback):\s*(.+)$/);
        if (fieldMatch) {
          const key = fieldMatch[1] as "model" | "effort" | "fallback";
          agents[currentAgent][key] = fieldMatch[2].trim();
        }
      }
    }
  }

  return { aliases, agents };
}

/**
 * Given a model alias (e.g. "opus") and the aliases map, return the canonical
 * model ID (e.g. "claude-opus-4-7"). Falls back to the raw value if unresolved.
 */
function resolveAlias(
  alias: string,
  aliases: Record<string, string>,
): string {
  return aliases[alias] ?? alias;
}

/**
 * Map a canonical model ID to a model_tier string as stored in turn_cost_facts.
 * The tier is the short name: opus | sonnet | haiku | inherit | custom | etc.
 */
export function modelIdToTier(modelId: string): string | null {
  if (modelId === "inherit") return null;
  if (/opus/.test(modelId)) return "opus";
  if (/sonnet/.test(modelId)) return "sonnet";
  if (/haiku/.test(modelId)) return "haiku";
  // Return the raw alias for non-standard models (e.g. codex-1, gemini-*)
  return modelId;
}

// ─── Query helpers ────────────────────────────────────────────────────────────

/**
 * Run a single-dimension GROUP BY over turn_cost_facts and return cost+turns per group.
 * Uses parameterized Drizzle sql`` — no string interpolation.
 */
async function rollupByDimension(
  db: ReturnType<typeof createDb>["db"],
  dimension: "owner_bucket" | "model_tier",
  projectId: string | null,
): Promise<Array<{ dim: string | null; costUsd: number; turns: number }>> {
  const dimCol =
    dimension === "owner_bucket" ? turnCostFacts.ownerBucket : turnCostFacts.modelTier;

  const whereClause =
    projectId != null
      ? sql`WHERE ${turnCostFacts.projectId} = ${projectId}`
      : sql``;

  const result = await db.execute(sql`
    SELECT
      ${dimCol}                                              AS dim,
      COALESCE(SUM(${turnCostFacts.costUsd}), 0)::text      AS cost_usd,
      COUNT(*)::text                                         AS turns
    FROM ${turnCostFacts}
    ${whereClause}
    GROUP BY ${dimCol}
    ORDER BY COALESCE(SUM(${turnCostFacts.costUsd}), 0) DESC
  `);

  const raw = ((result as { rows?: unknown[] }).rows ?? (result as unknown[])) as RawGroupRow[];
  return raw.map((r) => ({
    dim: r.dim,
    costUsd: parseFloat(r.cost_usd ?? "0"),
    turns: parseInt(r.turns ?? "0", 10),
  }));
}

/**
 * Grand total cost + turn count for the scoped facts.
 */
async function grandTotal(
  db: ReturnType<typeof createDb>["db"],
  projectId: string | null,
): Promise<{ totalCostUsd: number; totalTurns: number }> {
  const whereClause =
    projectId != null
      ? sql`WHERE ${turnCostFacts.projectId} = ${projectId}`
      : sql``;

  const result = await db.execute(sql`
    SELECT
      COALESCE(SUM(${turnCostFacts.costUsd}), 0)::text AS total_cost,
      COUNT(*)::text                                    AS total_turns
    FROM ${turnCostFacts}
    ${whereClause}
  `);

  const raw = ((result as { rows?: unknown[] }).rows ?? (result as unknown[])) as Array<{
    total_cost: string | null;
    total_turns: string | null;
  }>;

  return {
    totalCostUsd: parseFloat(raw[0]?.total_cost ?? "0"),
    totalTurns: parseInt(raw[0]?.total_turns ?? "0", 10),
  };
}

// ─── Report builder ───────────────────────────────────────────────────────────

export async function buildCostReport(
  db: ReturnType<typeof createDb>["db"],
  projectId: string | null,
  policyPath: string = MODEL_POLICY_PATH,
): Promise<CostReportResult> {
  // Run all DB queries in parallel
  const [totals, ownerRows, modelRows, { policy, path: loadedPath }] =
    await Promise.all([
      grandTotal(db, projectId),
      rollupByDimension(db, "owner_bucket", projectId),
      rollupByDimension(db, "model_tier", projectId),
      loadModelPolicy(policyPath),
    ]);

  // Build owner breakdown in canonical display order
  const ownerBreakdown: OwnerBreakdownRow[] = ownerRows
    .map((r) => ({
      ownerBucket: r.dim ?? "?",
      costUsd: r.costUsd,
      turns: r.turns,
    }))
    .sort(
      (a, b) =>
        OWNER_ORDER.indexOf(a.ownerBucket) - OWNER_ORDER.indexOf(b.ownerBucket) ||
        a.ownerBucket.localeCompare(b.ownerBucket),
    );

  // Build model breakdown (opus → sonnet → haiku → rest)
  const MODEL_ORDER = ["opus", "sonnet", "haiku"];
  const modelBreakdown: ModelBreakdownRow[] = modelRows
    .map((r) => ({ modelTier: r.dim, costUsd: r.costUsd, turns: r.turns }))
    .sort((a, b) => {
      const ai = MODEL_ORDER.indexOf(a.modelTier ?? "");
      const bi = MODEL_ORDER.indexOf(b.modelTier ?? "");
      if (ai !== -1 && bi !== -1) return ai - bi;
      if (ai !== -1) return -1;
      if (bi !== -1) return 1;
      return (a.modelTier ?? "").localeCompare(b.modelTier ?? "");
    });

  // Build policy vs actual section
  const policyLoaded = policy !== null;
  const policyVsActual: PolicyActualRow[] = [];

  if (policy?.agents && policy.aliases) {
    // Build a map from model_tier → { costUsd, turns } from actual data
    const actualByTier = new Map<string | null, { costUsd: number; turns: number }>();
    for (const row of modelRows) {
      actualByTier.set(row.dim, { costUsd: row.costUsd, turns: row.turns });
    }

    for (const [agentKey, agentPolicy] of Object.entries(policy.agents)) {
      const policyModel = agentPolicy.model;
      if (!policyModel) continue;
      const resolvedModel = resolveAlias(policyModel, policy.aliases);
      const tier = modelIdToTier(resolvedModel);

      const actual = tier !== null ? actualByTier.get(tier) : undefined;
      policyVsActual.push({
        agentKey,
        policyModel,
        modelTier: tier,
        actualCostUsd: actual?.costUsd ?? 0,
        actualTurns: actual?.turns ?? 0,
      });
    }
  }

  return {
    projectId,
    totalCostUsd: totals.totalCostUsd,
    totalTurns: totals.totalTurns,
    ownerBreakdown,
    modelBreakdown,
    policyLoaded,
    policyPath: policyLoaded ? loadedPath : null,
    policyVsActual,
  };
}

// ─── Formatting helpers ───────────────────────────────────────────────────────

const BOX_WIDTH = 79;

function divider(): string {
  return chalk.dim("─".repeat(BOX_WIDTH));
}

function fmtCost(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

function pct(part: number, total: number): string {
  if (total === 0) return "  0%";
  return `${Math.round((part / total) * 100).toString().padStart(3)}%`;
}

const OWNER_LABEL: Record<string, string> = {
  TK: "Toolkit (TK)",
  CC: "Claude Code (CC)",
  "3P": "Third-party (3P)",
  UC: "Unclassified (UC)",
  DC: "Direct/Naked (DC)",
  "?": "Unknown (?)",
};

function renderHumanReport(report: CostReportResult): void {
  const { totalCostUsd, totalTurns, ownerBreakdown, modelBreakdown } = report;

  console.log(divider());
  console.log(chalk.cyan.bold("arth — Cost Governance Report"));
  if (report.projectId) {
    console.log(chalk.dim(`Project: ${report.projectId}`));
  } else {
    console.log(chalk.dim("Scope: all projects"));
  }
  console.log(divider());

  // ─── Grand total ──────────────────────────────────────────────────────────
  console.log();
  console.log(
    `Total cost:   ${chalk.bold(fmtCost(totalCostUsd))}   ${chalk.dim(`(${totalTurns} turns)`)}`,
  );
  console.log();

  // ─── Owner breakdown ──────────────────────────────────────────────────────
  if (ownerBreakdown.length === 0) {
    console.log(chalk.dim("No turn_cost_facts rows found for this scope."));
    console.log(divider());
    return;
  }

  console.log(chalk.bold("By owner bucket:"));
  for (const row of ownerBreakdown) {
    const label = (OWNER_LABEL[row.ownerBucket] ?? row.ownerBucket).padEnd(20);
    const cost = fmtCost(row.costUsd).padStart(10);
    const share = pct(row.costUsd, totalCostUsd);
    const turns = chalk.dim(`${row.turns} turns`);
    console.log(`  ${label} ${cost}  ${share}  ${turns}`);
  }
  console.log();

  // ─── Model breakdown ──────────────────────────────────────────────────────
  console.log(chalk.bold("By model tier:"));
  for (const row of modelBreakdown) {
    const label = (row.modelTier ?? "(unset)").padEnd(20);
    const cost = fmtCost(row.costUsd).padStart(10);
    const share = pct(row.costUsd, totalCostUsd);
    const turns = chalk.dim(`${row.turns} turns`);
    console.log(`  ${label} ${cost}  ${share}  ${turns}`);
  }
  console.log();

  // ─── Policy vs actual ─────────────────────────────────────────────────────
  console.log(divider());
  if (!report.policyLoaded) {
    console.log(
      chalk.yellow(
        "model-policy.yml not found — policy vs actual section unavailable.",
      ),
    );
    console.log(chalk.dim(`Expected: ${MODEL_POLICY_PATH}`));
    console.log(chalk.dim("Actuals above are complete; policy comparison requires the toolkit."));
  } else {
    console.log(chalk.bold(`Policy vs actual  ${chalk.dim(`(${report.policyPath})`)}`));
    console.log();

    // Group policyVsActual by model_tier to avoid repeating "opus" 10× per agent.
    // Show unique tier rows with aggregated policy agent count + actual cost/turns.
    const tierSummary = new Map<
      string,
      { agents: string[]; actualCostUsd: number; actualTurns: number }
    >();
    for (const row of report.policyVsActual) {
      const tier = row.modelTier ?? "inherit/unknown";
      const existing = tierSummary.get(tier);
      if (!existing) {
        tierSummary.set(tier, {
          agents: [row.agentKey],
          actualCostUsd: row.actualCostUsd,
          actualTurns: row.actualTurns,
        });
      } else {
        // Only add the agent name if not already present
        if (!existing.agents.includes(row.agentKey)) {
          existing.agents.push(row.agentKey);
        }
        // actual cost/turns are the same for all agents sharing the same tier —
        // they come from the same model_tier GROUP BY row.
      }
    }

    if (tierSummary.size === 0) {
      console.log(chalk.dim("  No agents defined in model-policy.yml."));
    } else {
      const MODEL_ORDER = ["opus", "sonnet", "haiku"];
      const sorted = Array.from(tierSummary.entries()).sort(([a], [b]) => {
        const ai = MODEL_ORDER.indexOf(a);
        const bi = MODEL_ORDER.indexOf(b);
        if (ai !== -1 && bi !== -1) return ai - bi;
        if (ai !== -1) return -1;
        if (bi !== -1) return 1;
        return a.localeCompare(b);
      });

      for (const [tier, info] of sorted) {
        const tierLabel = tier.padEnd(22);
        const agentCount = `${info.agents.length} agent${info.agents.length !== 1 ? "s" : ""}`;
        const actualCost = fmtCost(info.actualCostUsd).padStart(10);
        const actualTurns = chalk.dim(`${info.actualTurns} turns`);
        const policySide = chalk.dim(`policy→${tier}`) + ` (${agentCount})`;
        console.log(`  ${tierLabel} ${actualCost}  ${actualTurns}   ${policySide}`);
      }

      console.log();
      console.log(
        chalk.dim(
          "Note: actual cost per tier is shared across all agents at that tier. " +
            "Per-agent drill is available via the dashboard.",
        ),
      );
    }
  }

  console.log(divider());
}

// ─── Command registration ─────────────────────────────────────────────────────

export function registerCostReportCommand(program: Command): void {
  program
    .command("cost-report")
    .description(
      "Show a cost governance report: total spend, breakdown by owner and model tier, and policy vs actual routing",
    )
    .option("--project <id>", "Filter to a specific project (by id, name, or path)")
    .option("--json", "Emit machine-readable JSON")
    .action(async (opts: { project?: string; json?: boolean }) => {
      const { db, client } = createDb(DATABASE_URL);

      try {
        // Resolve project filter
        let resolvedProjectId: string | null = null;
        if (opts.project) {
          const allProjects = await listProjects(db);
          const found = allProjects.find(
            (p) =>
              p.id === opts.project ||
              p.name === opts.project ||
              p.path === opts.project,
          );
          if (!found) {
            if (opts.json) {
              console.log(
                JSON.stringify({ error: `Project not found: ${opts.project}` }),
              );
            } else {
              console.error(
                chalk.red(`Project not found: ${opts.project}`),
              );
              console.error(
                chalk.dim("Use `arth status` to list registered projects."),
              );
            }
            process.exitCode = 1;
            return;
          }
          resolvedProjectId = found.id;
        }

        const report = await buildCostReport(db, resolvedProjectId);

        if (opts.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          renderHumanReport(report);
        }
      } finally {
        await closeDb(client);
      }
    });
}
