import type { RunTimeline, TurnRow } from "@arth/engine";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

export function makeTurn(i: number): TurnRow {
  const reasons = ["repoint", "fallback", "proxy_plain", "no_proxy_log", "unattributed"] as const;
  return {
    index: i,
    messageId: `msg_${i}`,
    requestId: `req_${i}`,
    tsFirst: new Date(Date.UTC(2026, 10, 29, 10, 0, i % 60)).toISOString(),
    tsLast: new Date(Date.UTC(2026, 10, 29, 10, 0, i % 60)).toISOString(),
    model: i % 2 === 0 ? "claude-sonnet-5-5" : "claude-haiku-5-5",
    isSidechain: i % 7 === 0,
    provider: "anthropic",
    phase: null,
    tokens: { input: 100 + i, cacheRead: 900, cacheCreation: 50, cacheWrite5m: null, cacheWrite1h: null, output: 40 },
    cacheHitPct: 85.5,
    cost: { kind: "usd", usd: 0.001 * (i + 1), label: "list_price_estimate_not_billed" },
    costSplit: {
      uncached: { kind: "na", reason: "x" },
      cacheRead: { kind: "na", reason: "x" },
      cacheWrite: { kind: "na", reason: "x" },
      output: { kind: "na", reason: "x" },
    },
    routing: {
      reason: reasons[i % reasons.length]!,
      answered: "claude-sonnet-5-5",
      requested: null,
      flags: [],
      traceLine: null,
      match: null,
    },
    latency: i % 3 === 0 ? { kind: "na", reason: "logs_exporter_off" } : { kind: "ms", ms: 100 + i, ttftMs: 50 },
    error: i % 50 === 5 ? { type: "overloaded", cause: "529", nextStep: "retry", source: "otel" } : null,
  };
}

export function makeTimeline(n: number, over: Partial<RunTimeline> = {}): RunTimeline {
  return {
    sessionId: "s1",
    live: true,
    rateVersion: "2026-11-01",
    rateDate: "2026-11-01",
    mode: "proxy_subagents",
    evalArm: null,
    total: { kind: "usd", usd: 12.5, label: "list_price_estimate_not_billed" },
    totalPartial: false,
    models: [
      { model: "claude-sonnet-5-5", provider: "anthropic", turns: Math.ceil(n / 2), cost: { kind: "na", reason: "x" } },
      { model: "claude-haiku-5-5", provider: "anthropic", turns: Math.floor(n / 2), cost: { kind: "na", reason: "x" } },
    ],
    unregisteredModels: [],
    attribution: { matchedExact: 3, matchedWindow: 2, unattributed: 1, noProxyLog: 0, notes: [] },
    logsExporter: "on",
    notices: [],
    errorDataPresent: true,
    unmatchedErrors: [],
    gaps: {},
    quality: {
      outcome: "not_recorded",
      tests: "not_recorded",
      reviewVerdict: "not_recorded",
      audit: {
        mislabelledModels: 0,
        staleRate: false,
        missingTurns: 0,
        unrecognizedLines: 0,
        apiErrorLines: 0,
        usageDisagreements: 0,
        cacheAnomalies: 0,
      },
    },
    firstRun: n === 0,
    turns: Array.from({ length: n }, (_, i) => makeTurn(i)),
    ...over,
  };
}

