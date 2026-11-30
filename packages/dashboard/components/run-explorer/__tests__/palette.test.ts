/**
 * palette.test.ts — every text colour class used in run-explorer components
 * must pass WCAG AA (4.5:1) against the darkest-to-lightest dark surfaces it
 * can sit on (zinc-950/900/800). An unmapped class fails the test, so adding a
 * new text colour forces a contrast review.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const HEX: Record<string, string> = {
  "zinc-100": "#f4f4f5",
  "zinc-200": "#e4e4e7",
  "zinc-300": "#d4d4d8",
  "zinc-400": "#a1a1aa",
  "amber-200": "#fde68a",
  "amber-300": "#fcd34d",
  "rose-200": "#fecdd3",
  "rose-300": "#fda4af",
  "sky-300": "#7dd3fc",
  "emerald-400": "#34d399",
  "indigo-200": "#c7d2fe",
};
const SURFACES = { "zinc-950": "#09090b", "zinc-900": "#18181b", "zinc-800": "#27272a" };

function lum(hex: string): number {
  const c = [1, 3, 5].map((i) => {
    const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}
function ratio(a: string, b: string): number {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const dir = resolve(__dirname, "..");
const files = readdirSync(dir).filter((f) => f.endsWith(".tsx"));

describe("run-explorer text palette", () => {
  it("scans the component files", () => {
    expect(files.length).toBeGreaterThanOrEqual(4);
  });

  it("uses only AA-passing text colours on zinc-950/900/800", () => {
    const used = new Set<string>();
    for (const f of files) {
      const src = readFileSync(join(dir, f), "utf8");
      for (const m of src.matchAll(/(?<![:\w-])text-((?:zinc|amber|rose|sky|emerald|indigo|slate|gray|neutral|red|green|blue)-\d{2,3})\b/g)) {
        used.add(m[1]!);
      }
    }
    expect(used.size).toBeGreaterThan(0);
    const failures: string[] = [];
    for (const c of used) {
      const hex = HEX[c];
      if (!hex) {
        failures.push(`${c}: not in the reviewed palette`);
        continue;
      }
      for (const [name, bg] of Object.entries(SURFACES)) {
        const r = ratio(hex, bg);
        if (r < 4.5) failures.push(`${c} on ${name}: ${r.toFixed(2)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("known-failing zinc-500 would be rejected (guard sanity)", () => {
    expect(ratio("#71717a", SURFACES["zinc-800"])).toBeLessThan(4.5);
  });
});
