/**
 * Unit tests for scripts/check-docs-drift.ts
 *
 * Verifies:
 *   1. Each extractor returns results that match the committed snapshot (green path).
 *   2. A tampered snapshot is detected as a drift (red path → exit 1 simulation).
 *
 * Does NOT require a database. Reads live source files from the repo.
 * All assertions are anchored to the committed snapshot at docs/customer-features.snapshot.json.
 */

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

import {
  extractSidebarNavLabels,
  extractRoutes,
  extractSessionViewModes,
  extractCompareMetricRows,
  buildSurface,
  stripRouteGroups,
  hasEeDashboard,
  type FeatureSurface,
  type EditionSnapshot,
} from "../../../../scripts/check-docs-drift.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = join(__dirname, "../../../../");
const SNAPSHOT_FILE = join(REPO_ROOT, "docs/customer-features.snapshot.json");

// ─── Load committed snapshot ──────────────────────────────────────────────────

function loadSnapshot(): FeatureSurface {
  return (JSON.parse(readFileSync(SNAPSHOT_FILE, "utf8")) as EditionSnapshot).core;
}

// ─── Green-path: current code matches snapshot ────────────────────────────────

describe("docs-drift extractor — green path (matches snapshot)", () => {
  it("sidebarNavLabels matches snapshot", () => {
    const snapshot = loadSnapshot();
    const actual = extractSidebarNavLabels();
    expect(actual).toEqual(snapshot.sidebarNavLabels);
  });

  it("routes matches snapshot", () => {
    const snapshot = loadSnapshot();
    const actual = extractRoutes();
    expect(actual).toEqual(snapshot.routes);
  });

  it("sessionViewModes matches snapshot", () => {
    const snapshot = loadSnapshot();
    const actual = extractSessionViewModes();
    expect(actual).toEqual(snapshot.sessionViewModes);
  });

  it("compareMetricRows matches snapshot", () => {
    const snapshot = loadSnapshot();
    const actual = extractCompareMetricRows();
    expect(actual).toEqual(snapshot.compareMetricRows);
  });

  it("buildSurface() keys match snapshot keys", () => {
    const snapshot = loadSnapshot();
    const surface = buildSurface();
    // All four top-level keys must be present and non-empty
    expect(Object.keys(surface).sort()).toEqual(Object.keys(snapshot).sort());
    for (const key of Object.keys(snapshot) as (keyof FeatureSurface)[]) {
      expect(surface[key].length).toBeGreaterThan(0);
    }
  });
});

// ─── Smoke checks: sanity on extracted values ─────────────────────────────────

describe("docs-drift extractor — sanity checks", () => {
  it("sidebar always contains at least Hub and Experiments", () => {
    const labels = extractSidebarNavLabels();
    expect(labels).toContain("Hub");
    expect(labels).toContain("Experiments");
  });

  it("routes always includes the root route", () => {
    const routes = extractRoutes();
    expect(routes).toContain("/");
  });

  it("sessionViewModes always includes story, dag, spans, trace", () => {
    const modes = extractSessionViewModes();
    expect(modes).toContain("story");
    expect(modes).toContain("dag");
    expect(modes).toContain("spans");
    expect(modes).toContain("trace");
  });

  it("compareMetricRows always includes Cost and Tokens", () => {
    const rows = extractCompareMetricRows();
    expect(rows).toContain("Cost");
    expect(rows.some((r) => r.toLowerCase().includes("token"))).toBe(true);
  });
});

// ─── Red-path: tampered snapshot is detected ─────────────────────────────────

describe("docs-drift extractor — red path (tampered snapshot fails)", () => {
  it("detects added sidebar label in snapshot that does not exist in code", () => {
    const snapshot = loadSnapshot();
    const tampered: FeatureSurface = {
      ...snapshot,
      sidebarNavLabels: [...snapshot.sidebarNavLabels, "Insights"],
    };

    const actual = extractSidebarNavLabels();
    // "Insights" is in tampered snapshot but NOT in current code — drift detected
    const ghostLabels = tampered.sidebarNavLabels.filter((v) => !actual.includes(v));
    expect(ghostLabels).toContain("Insights");
  });

  it("detects removed route in snapshot (snapshot missing a current route)", () => {
    const snapshot = loadSnapshot();
    const actual = extractRoutes();

    // Remove the first route from snapshot to simulate a route being added to code
    const tampered: FeatureSurface = {
      ...snapshot,
      routes: snapshot.routes.slice(1),
    };

    const newRoutes = actual.filter((v) => !tampered.routes.includes(v));
    expect(newRoutes.length).toBeGreaterThan(0);
  });

  it("detects added view mode in snapshot that does not exist in code", () => {
    const snapshot = loadSnapshot();
    const tampered: FeatureSurface = {
      ...snapshot,
      sessionViewModes: [...snapshot.sessionViewModes, "insights"],
    };

    const actual = extractSessionViewModes();
    const ghost = tampered.sessionViewModes.filter((v) => !actual.includes(v));
    expect(ghost).toContain("insights");
  });

  it("detects added metric row in snapshot that does not exist in code", () => {
    const snapshot = loadSnapshot();
    const tampered: FeatureSurface = {
      ...snapshot,
      compareMetricRows: [...snapshot.compareMetricRows, "Velocity Score"],
    };

    const actual = extractCompareMetricRows();
    const ghost = tampered.compareMetricRows.filter((v) => !actual.includes(v));
    expect(ghost).toContain("Velocity Score");
  });
});

// ─── Route groups + per-edition snapshot (ee-seams Phase 2b) ──────────────────

describe("stripRouteGroups", () => {
  it("drops a leading (ee) group: (ee)/cloud/new -> cloud/new", () => {
    expect(stripRouteGroups("(ee)/cloud/new")).toBe("cloud/new");
  });

  it("drops groups anywhere and nested groups", () => {
    expect(stripRouteGroups("(a)/(b)/runs/(c)/[runId]")).toBe("runs/[runId]");
  });

  it("a group-only path becomes empty (the root route)", () => {
    expect(stripRouteGroups("(ee)")).toBe("");
    expect(stripRouteGroups("(ee)/(x)")).toBe("");
  });

  it("keeps ordinary, dynamic and look-alike segments", () => {
    expect(stripRouteGroups("sessions/[sessionId]/segments/[idx]")).toBe("sessions/[sessionId]/segments/[idx]");
    expect(stripRouteGroups("a(b)/(c")).toBe("a(b)/(c");
  });
});

describe("per-edition snapshot", () => {
  const snap = (): EditionSnapshot =>
    JSON.parse(readFileSync(SNAPSHOT_FILE, "utf8")) as EditionSnapshot;

  it("has core and team sections", () => {
    expect(Object.keys(snap()).sort()).toEqual(["core", "team"]);
  });

  it("/cloud/new is in team and not in core", () => {
    const { core, team } = snap();
    expect(team.routes).toContain("/cloud/new");
    expect(core.routes).not.toContain("/cloud/new");
  });

  it("team routes are a superset of core routes", () => {
    const { core, team } = snap();
    for (const r of core.routes) expect(team.routes).toContain(r);
  });

  it("no route in either section contains a route-group segment", () => {
    const { core, team } = snap();
    for (const r of [...core.routes, ...team.routes]) expect(r).not.toMatch(/\(/);
  });

  it("extractRoutes('core') excludes /cloud/new even if a generated (ee) overlay is on disk", () => {
    expect(extractRoutes("core")).not.toContain("/cloud/new");
  });

  it.skipIf(!hasEeDashboard())("extractRoutes('team') matches the team snapshot and includes /cloud/new", () => {
    const team = extractRoutes("team");
    expect(team).toContain("/cloud/new");
    expect(team).toEqual(snap().team.routes);
  });
});
