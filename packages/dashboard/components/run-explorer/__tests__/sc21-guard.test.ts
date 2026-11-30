/**
 * sc21-guard.test.ts — SC-21: missing cost/token data is never 0.
 * No nullish-to-zero coalescing and no MODEL_COSTS anywhere in run-explorer
 * component code (tests excluded). Restructure with an explicit null check
 * instead of `?? 0`.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = resolve(__dirname, "..");
const files = readdirSync(dir).filter((f) => /\.(ts|tsx)$/.test(f));

describe("SC-21 guard (run-explorer sources)", () => {
  it("scans the component files", () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
  });

  it("has no `?? 0` and no MODEL_COSTS", () => {
    const hits: string[] = [];
    for (const f of files) {
      readFileSync(join(dir, f), "utf8")
        .split("\n")
        .forEach((line, i) => {
          const t = line.trim();
          if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
          if (/\?\?\s*0\b/.test(line) || /MODEL_COSTS/.test(line)) hits.push(`${f}:${i + 1}: ${t}`);
        });
    }
    expect(hits).toEqual([]);
  });
});
