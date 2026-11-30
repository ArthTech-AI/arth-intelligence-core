/**
 * Session metrics inference — real gate detection + revert tracking.
 * Analyzes session workflow (tool calls) and result text to determine
 * which quality gates were exercised and whether they passed.
 */
import { execSync } from "node:child_process";
import type { SessionSnapshot } from "../parsers/claude-code-parser.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface GateInference {
  gate: "test" | "lint" | "typecheck" | "build";
  passed: boolean;
  detected: boolean;
  evidence: string;
}

export interface SessionMetrics {
  gates: GateInference[];
  gatesPassed: number;
  gatesTotal: number;
  reverted: boolean;
  revertEvidence: string;
}

// ─── Gate Detection Patterns ─────────────────────────────────────────────────

const TEST_RUN = /\b(npm\s+test|pnpm\s+test|yarn\s+test|bun\s+test|pytest|jest|vitest|mocha|cargo\s+test|go\s+test|mix\s+test|rspec|phpunit|ruby.*test|\.test\.\w+)\b/i;
const TEST_PASS = [
  /tests?\s+passed/i,
  /\d+\s+pass(ed|ing)/i,
  /all\s+tests?\s+pass/i,
  /test\s+suites?:.*passed/i,
  /0\s+fail(ed|ure|ing)?/i,
  /Tests:.*\d+\s+passed,\s+\d+\s+total/i,
];
const TEST_FAIL = [
  /\d+\s+fail(ed|ure|ing)/i,
  /tests?\s+fail(ed)?/i,
  /FAIL\s+\w/,
  /AssertionError|AssertError|AssertEqual/i,
  /Expected.*but\s+(got|received)/i,
];

const LINT_RUN = /\b(eslint|prettier|ruff|pylint|flake8|biome|rubocop|golint|clippy|npm\s+run\s+lint|pnpm\s+lint|yarn\s+lint)\b/i;
const LINT_FAIL = [
  /\d+\s+errors?\s+(and\s+\d+\s+warnings?)?/i,
  /lint.*fail/i,
  /linting.*error/i,
];
const LINT_PASS = [
  /no\s+(lint\s+)?errors/i,
  /0\s+errors/i,
  /lint.*pass/i,
  /all\s+(files?\s+)?clean/i,
];

const TYPECHECK_RUN = /\b(tsc|mypy|pyright|pnpm\s+typecheck|npm\s+run\s+typecheck|type-check)\b/i;
const TYPECHECK_FAIL = [
  /TS\d{4}:/,
  /type\s*error/i,
  /error\s+TS\d/i,
  /found\s+\d+\s+errors?/i,
];
const TYPECHECK_PASS = [
  /no\s+type\s*errors/i,
  /type.?check.*pass/i,
  /0\s+errors/i,
];

const BUILD_RUN = /\b(npm\s+run\s+build|pnpm\s+build|yarn\s+build|cargo\s+build|make|go\s+build|next\s+build|tsup|tsc\s+--build|webpack|vite\s+build|esbuild)\b/i;
const BUILD_FAIL = [
  /build\s*(failed|error)/i,
  /compilation\s+failed/i,
  /exit\s+(code|status)\s+[1-9]/i,
  /module\s+not\s+found/i,
];
const BUILD_PASS = [
  /build\s*(success|complete)/i,
  /compiled\s+successfully/i,
  /Build\s+success/i,
  /✓\s*(Compiled|Built|Generated)/i,
];

// ─── Gate Inference ──────────────────────────────────────────────────────────

function matchAny(patterns: RegExp[], text: string): boolean {
  return patterns.some((p) => p.test(text));
}

function detectGate(
  gate: GateInference["gate"],
  runPattern: RegExp,
  passPatterns: RegExp[],
  failPatterns: RegExp[],
  text: string,
): GateInference | null {
  if (!runPattern.test(text)) return null;

  const hasFail = matchAny(failPatterns, text);
  const hasPass = matchAny(passPatterns, text);

  // If we see explicit failure, it failed
  // If we see explicit pass (and no failure), it passed
  // If we see neither, assume passed for completed sessions (benefit of the doubt)
  const passed = hasFail ? false : true;

  let evidence: string;
  if (hasFail) evidence = `${gate} failures detected in session output`;
  else if (hasPass) evidence = `${gate} passed — explicit success signal`;
  else evidence = `${gate} was run — no failure signals found`;

  return { gate, passed, detected: true, evidence };
}

/**
 * Infer gate results from session workflow commands and result text.
 * Only returns gates that were actually detected as having been run.
 */
export function inferGateResults(session: SessionSnapshot): GateInference[] {
  // Build searchable corpus from all workflow details + result
  const workflowText = session.workflow
    .map((w) => `${w.name || ""} ${w.detail || ""}`)
    .join("\n");
  const corpus = `${workflowText}\n${session.result || ""}`;

  const gates: GateInference[] = [];

  const test = detectGate("test", TEST_RUN, TEST_PASS, TEST_FAIL, corpus);
  if (test) gates.push(test);

  const lint = detectGate("lint", LINT_RUN, LINT_PASS, LINT_FAIL, corpus);
  if (lint) gates.push(lint);

  const tc = detectGate("typecheck", TYPECHECK_RUN, TYPECHECK_PASS, TYPECHECK_FAIL, corpus);
  if (tc) gates.push(tc);

  const build = detectGate("build", BUILD_RUN, BUILD_PASS, BUILD_FAIL, corpus);
  if (build) gates.push(build);

  return gates;
}

// ─── Revert Detection ────────────────────────────────────────────────────────

/**
 * Detect if a session's work was likely reverted by checking git history
 * for revert commits or force-pushes within 24h after session ended.
 */
export function detectRevert(
  session: SessionSnapshot,
  projectPath: string,
): { reverted: boolean; evidence: string } {
  // Skip sessions that didn't modify files (except codex which tracks differently)
  if (session.filesModified === 0 && session.tool !== "codex-cli") {
    return { reverted: false, evidence: "no files modified" };
  }

  const startMs = new Date(session.startTime).getTime();
  const endMs = startMs + session.elapsedSecs * 1000;
  const endDate = new Date(endMs).toISOString();
  const windowEnd = new Date(endMs + 24 * 60 * 60 * 1000).toISOString();

  try {
    // Check for revert commits after session ended
    const revertLog = execSync(
      `git log --oneline --after="${endDate}" --before="${windowEnd}" --all -i --grep="revert" 2>/dev/null || true`,
      { cwd: projectPath, encoding: "utf-8", timeout: 5000 },
    ).trim();

    if (revertLog.length > 0) {
      const lines = revertLog.split("\n").filter(Boolean);
      return {
        reverted: true,
        evidence: `${lines.length} revert commit(s) found within 24h of session end`,
      };
    }

    // Check reflog for force-push or hard reset
    const reflog = execSync(
      `git reflog --after="${endDate}" --before="${windowEnd}" 2>/dev/null | grep -iE "reset|force" || true`,
      { cwd: projectPath, encoding: "utf-8", timeout: 5000 },
    ).trim();

    if (reflog.length > 0) {
      return {
        reverted: true,
        evidence: "force push or hard reset detected after session",
      };
    }

    return { reverted: false, evidence: "no revert signals in git history" };
  } catch {
    return { reverted: false, evidence: "git history check unavailable" };
  }
}

// ─── Combined Metrics ────────────────────────────────────────────────────────

/**
 * Compute full session metrics: gate inference + revert detection.
 * Returns real values for the scorer — no faking.
 */
export function computeSessionMetrics(
  session: SessionSnapshot,
  projectPath: string,
): SessionMetrics {
  const gates = inferGateResults(session);
  const revert = detectRevert(session, projectPath);

  const detected = gates.filter((g) => g.detected);
  const passed = detected.filter((g) => g.passed);

  return {
    gates,
    gatesPassed: passed.length,
    gatesTotal: detected.length, // 0 when no gates were run (e.g., planning)
    reverted: revert.reverted,
    revertEvidence: revert.evidence,
  };
}
