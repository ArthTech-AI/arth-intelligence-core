/**
 * Quality gate execution — runs lint, test, and other checks against a project.
 */

import { execSync } from "child_process";
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import type { GateName, GateAction } from "@arth/shared";

export interface GateCheckResult {
  gate: GateName;
  passed: boolean;
  details: string;
  durationMs: number;
}

export interface GateConfig {
  gates: Partial<Record<GateName, GateAction>>;
}

/**
 * Detect and run the lint gate for a project.
 * Looks for a lint script in package.json.
 */
export async function runLintGate(projectPath: string): Promise<GateCheckResult> {
  const start = Date.now();
  const pkgPath = join(projectPath, "package.json");

  if (!existsSync(pkgPath)) {
    return {
      gate: "lint",
      passed: false,
      details: "No package.json found",
      durationMs: Date.now() - start,
    };
  }

  const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
  const scripts = pkg.scripts ?? {};
  const lintCmd = scripts.lint ?? scripts["lint:check"] ?? scripts["eslint"];

  if (!lintCmd) {
    return {
      gate: "lint",
      passed: true,
      details: "No lint script found — skipping",
      durationMs: Date.now() - start,
    };
  }

  try {
    execSync("npm run lint", {
      cwd: projectPath,
      timeout: 120_000,
      stdio: "pipe",
    });
    return {
      gate: "lint",
      passed: true,
      details: "Lint passed",
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const stderr =
      err instanceof Error && "stderr" in err
        ? String((err as { stderr: unknown }).stderr).slice(0, 500)
        : "Unknown error";
    return {
      gate: "lint",
      passed: false,
      details: `Lint failed: ${stderr}`,
      durationMs: Date.now() - start,
    };
  }
}

/**
 * Detect and run the test gate for a project.
 * Looks for a test script in package.json.
 */
export async function runTestGate(projectPath: string): Promise<GateCheckResult> {
  const start = Date.now();
  const pkgPath = join(projectPath, "package.json");

  if (!existsSync(pkgPath)) {
    return {
      gate: "test",
      passed: false,
      details: "No package.json found",
      durationMs: Date.now() - start,
    };
  }

  const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
  const scripts = pkg.scripts ?? {};
  const testCmd = scripts.test ?? scripts["test:run"];

  if (!testCmd) {
    return {
      gate: "test",
      passed: true,
      details: "No test script found — skipping",
      durationMs: Date.now() - start,
    };
  }

  try {
    execSync("npm run test", {
      cwd: projectPath,
      timeout: 300_000,
      stdio: "pipe",
    });
    return {
      gate: "test",
      passed: true,
      details: "Tests passed",
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const stderr =
      err instanceof Error && "stderr" in err
        ? String((err as { stderr: unknown }).stderr).slice(0, 500)
        : "Unknown error";
    return {
      gate: "test",
      passed: false,
      details: `Tests failed: ${stderr}`,
      durationMs: Date.now() - start,
    };
  }
}

/**
 * Run all configured gates for a project.
 * Gates with action "skip" are not executed.
 */
export async function runGates(
  projectPath: string,
  config: GateConfig,
): Promise<GateCheckResult[]> {
  const results: GateCheckResult[] = [];

  const gateRunners: Record<string, (path: string) => Promise<GateCheckResult>> = {
    lint: runLintGate,
    test: runTestGate,
  };

  for (const [gate, action] of Object.entries(config.gates)) {
    if (action === "skip") {
      results.push({
        gate: gate as GateName,
        passed: true,
        details: "Skipped by config",
        durationMs: 0,
      });
      continue;
    }

    const runner = gateRunners[gate];
    if (runner) {
      const result = await runner(projectPath);
      results.push(result);
    } else {
      results.push({
        gate: gate as GateName,
        passed: true,
        details: `No runner for gate "${gate}" — skipping`,
        durationMs: 0,
      });
    }
  }

  return results;
}
