/**
 * check-docs-drift.ts
 *
 * Extracts the customer-visible dashboard feature surface from source files
 * and compares against the committed snapshot at docs/customer-features.snapshot.json.
 *
 * Usage:
 *   pnpm docs:check    — compare current surface against snapshot (CI gate)
 *   pnpm docs:snapshot — rewrite snapshot from current surface
 *
 * Extracted surface:
 *   a) sidebarNavLabels  — NavItem label= strings from packages/dashboard/app/layout.tsx
 *   b) routes            — relative paths of all page.tsx files under packages/dashboard/app/ (excluding api/),
 *                          with Next.js route groups "(name)" stripped from the URL
 *   c) sessionViewModes  — ViewMode union values from session-view-toggle.tsx
 *   d) compareMetricRows — row label strings from compare-table.tsx buildRows()
 *
 * Per-edition snapshot (ee-seams Phase 2b): the snapshot file has two sections.
 *   core — the surface of the open-source dashboard (packages/dashboard only; any generated
 *          `(ee)` overlay directory inside it is ignored, so a stale overlay cannot leak in)
 *   team — core plus the surface contributed by ee/dashboard (e.g. /cloud/new)
 * `check` always verifies core. It verifies team only when ee/dashboard exists (a core-only
 * checkout has no ee/ directory), so `pnpm docs:check` passes in both editions.
 *
 * On mismatch: exits 1 with a human-readable diff and instructions.
 * On source-file missing: exits 1 with a clear "extractor needs updating" message.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";

// ─── Paths ─────────────────────────────────────────────────────────────────────

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = join(__dirname, "..");

const LAYOUT_FILE = join(REPO_ROOT, "packages/dashboard/app/layout.tsx");
const VIEW_TOGGLE_FILE = join(
  REPO_ROOT,
  "packages/dashboard/components/sessions/session-view-toggle.tsx"
);
const COMPARE_TABLE_FILE = join(
  REPO_ROOT,
  "packages/dashboard/components/experiments/compare-table.tsx"
);
const DASHBOARD_APP_DIR = join(REPO_ROOT, "packages/dashboard/app");
const EE_DASHBOARD_DIR = join(REPO_ROOT, "ee/dashboard");
const EE_DASHBOARD_APP_DIR = join(EE_DASHBOARD_DIR, "app");
const SNAPSHOT_FILE = join(REPO_ROOT, "docs/customer-features.snapshot.json");

// ─── Source guards ─────────────────────────────────────────────────────────────

function requireFile(absPath: string, purpose: string): string {
  if (!existsSync(absPath)) {
    const rel = relative(REPO_ROOT, absPath);
    console.error(
      `\nExtractor error: source file not found — ${rel}\n` +
        `Purpose: ${purpose}\n` +
        `This means the file was moved or renamed. Update the path in scripts/check-docs-drift.ts.\n`
    );
    process.exit(2);
  }
  return readFileSync(absPath, "utf8");
}

// ─── Extractor A: Sidebar nav labels ──────────────────────────────────────────

/**
 * Extract label= values from <NavItem ... label="..." /> calls in layout.tsx.
 * Also picks up the hard-coded "Runs" link text for the orchestrate-gated item.
 * Matches: label="<value>" and >Runs< (literal text nodes used in the alternate link).
 */
export function extractSidebarNavLabels(): string[] {
  const src = requireFile(LAYOUT_FILE, "sidebar navigation labels");

  const labels: string[] = [];

  // Match label="..." on NavItem components
  const navItemRe = /\blabel=["']([^"']+)["']/g;
  let m;
  while ((m = navItemRe.exec(src)) !== null) {
    labels.push(m[1]);
  }

  // The "Runs" link is rendered as a raw <Link> with <span>Runs</span> — capture it
  if (/<span[^>]*>Runs<\/span>/.test(src)) {
    labels.push("Runs");
  }

  if (labels.length === 0) {
    console.error(
      `\nExtractor error: could not find any NavItem label= values in layout.tsx.\n` +
        `The sidebar extraction regex may be out of date. Update scripts/check-docs-drift.ts.\n`
    );
    process.exit(2);
  }

  return [...new Set(labels)].sort();
}

// ─── Extractor B: Route inventory ─────────────────────────────────────────────

export type Edition = "core" | "team";

/** True when the ee/dashboard source tree is present (team checkout). */
export function hasEeDashboard(): boolean {
  return existsSync(EE_DASHBOARD_APP_DIR);
}

/** Drop Next.js route-group segments, e.g. "(ee)/cloud/new" -> "cloud/new". */
export function stripRouteGroups(relDir: string): string {
  return relDir
    .split("/")
    .filter((seg) => seg !== "" && !/^\(.*\)$/.test(seg))
    .join("/");
}

function pageRoutesUnder(appDir: string, skipGroups: readonly string[]): string[] {
  let output: string;
  try {
    output = execSync(`find "${appDir}" -name "page.tsx" -not -path "*/api/*"`, { encoding: "utf8" });
  } catch {
    console.error(`\nExtractor error: failed to enumerate page.tsx files in ${relative(REPO_ROOT, appDir)}.\n`);
    process.exit(2);
  }
  return output
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((f) => relative(appDir, f))
    // Core must not see the generated overlay (packages/dashboard/app/(ee)), whatever is on disk.
    .filter((rel) => !rel.split("/").some((seg) => skipGroups.includes(seg)))
    .map((rel) => stripRouteGroups(rel.replace(/(^|\/)page\.tsx$/, "")))
    .map((route) => (route === "" ? "/" : `/${route}`));
}

/**
 * Walk packages/dashboard/app and find all page.tsx files, excluding those under /api/.
 * Returns routes relative to packages/dashboard/app/, with route groups stripped,
 * e.g. "/", "/sessions", "/sessions/[sessionId]".
 *
 * edition "core": packages/dashboard/app only, `(ee)` overlay ignored.
 * edition "team": core + every page.tsx under ee/dashboard/app (groups stripped).
 */
export function extractRoutes(edition: Edition = "core"): string[] {
  if (!existsSync(DASHBOARD_APP_DIR)) {
    console.error(
      `\nExtractor error: dashboard app directory not found — ${relative(REPO_ROOT, DASHBOARD_APP_DIR)}\n` +
        `Update scripts/check-docs-drift.ts if the directory moved.\n`
    );
    process.exit(2);
  }

  const routes = pageRoutesUnder(DASHBOARD_APP_DIR, ["(ee)"]);

  if (routes.length === 0) {
    console.error(
      `\nExtractor error: no page.tsx files found under ${relative(REPO_ROOT, DASHBOARD_APP_DIR)}.\n` +
        `The dashboard structure may have changed. Update scripts/check-docs-drift.ts.\n`
    );
    process.exit(2);
  }

  if (edition === "team") {
    if (!hasEeDashboard()) {
      console.error(`\nExtractor error: team surface requested but ${relative(REPO_ROOT, EE_DASHBOARD_APP_DIR)} is missing.\n`);
      process.exit(2);
    }
    routes.push(...pageRoutesUnder(EE_DASHBOARD_APP_DIR, []));
  }

  return [...new Set(routes)].sort();
}

// ─── Extractor C: Session view modes ──────────────────────────────────────────

/**
 * Extract the ViewMode union values from session-view-toggle.tsx.
 * Looks for: type ViewMode = "..." | "..." | ...
 */
export function extractSessionViewModes(): string[] {
  const src = requireFile(VIEW_TOGGLE_FILE, "session-detail view mode tabs");

  // Match: type ViewMode = "story" | "dag" | "spans" | "trace";
  const typeRe = /type\s+ViewMode\s*=\s*([^;]+);/;
  const typeMatch = src.match(typeRe);
  if (!typeMatch) {
    console.error(
      `\nExtractor error: could not find 'type ViewMode = ...' in session-view-toggle.tsx.\n` +
        `The type may have been renamed. Update scripts/check-docs-drift.ts.\n`
    );
    process.exit(2);
  }

  const unionStr = typeMatch[1];
  const valueRe = /"([^"]+)"/g;
  const modes: string[] = [];
  let m;
  while ((m = valueRe.exec(unionStr)) !== null) {
    modes.push(m[1]);
  }

  if (modes.length === 0) {
    console.error(
      `\nExtractor error: ViewMode union parsed but no string values found.\n` +
        `Raw union text: ${unionStr}\n`
    );
    process.exit(2);
  }

  return [...new Set(modes)].sort();
}

// ─── Extractor D: Compare metric row labels ───────────────────────────────────

/**
 * Extract metric row label strings from compare-table.tsx.
 * Looks for: label: "..." inside buildRows() function body.
 */
export function extractCompareMetricRows(): string[] {
  const src = requireFile(COMPARE_TABLE_FILE, "experiments compare metric row labels");

  // Find the buildRows function body
  const buildRowsIdx = src.indexOf("function buildRows(");
  if (buildRowsIdx === -1) {
    console.error(
      `\nExtractor error: could not find 'function buildRows(' in compare-table.tsx.\n` +
        `The function may have been renamed. Update scripts/check-docs-drift.ts.\n`
    );
    process.exit(2);
  }

  // Extract from buildRows to end of file (safe — it's the last major function)
  const bodySlice = src.slice(buildRowsIdx);

  // Match label: "..." inside return array
  const labelRe = /\blabel:\s*["']([^"']+)["']/g;
  const labels: string[] = [];
  let m;
  while ((m = labelRe.exec(bodySlice)) !== null) {
    labels.push(m[1]);
  }

  if (labels.length === 0) {
    console.error(
      `\nExtractor error: no label: "..." entries found in buildRows() in compare-table.tsx.\n` +
        `The row definition format may have changed. Update scripts/check-docs-drift.ts.\n`
    );
    process.exit(2);
  }

  return [...new Set(labels)].sort();
}

// ─── Surface builder ──────────────────────────────────────────────────────────

export interface FeatureSurface {
  sidebarNavLabels: string[];
  routes: string[];
  sessionViewModes: string[];
  compareMetricRows: string[];
}

export function buildSurface(edition: Edition = "core"): FeatureSurface {
  return {
    compareMetricRows: extractCompareMetricRows(),
    routes: extractRoutes(edition),
    sessionViewModes: extractSessionViewModes(),
    sidebarNavLabels: extractSidebarNavLabels(),
  };
}

/** The committed snapshot file: one FeatureSurface per edition. */
export interface EditionSnapshot {
  core: FeatureSurface;
  team: FeatureSurface;
}

// ─── Diff reporter ─────────────────────────────────────────────────────────────

function diffArrays(
  key: string,
  expected: string[],
  actual: string[]
): string[] {
  const lines: string[] = [];
  const added = actual.filter((v) => !expected.includes(v));
  const removed = expected.filter((v) => !actual.includes(v));
  if (added.length > 0 || removed.length > 0) {
    lines.push(`  ${key}:`);
    for (const v of added) lines.push(`    + ${v}  (added)`);
    for (const v of removed) lines.push(`    - ${v}  (removed)`);
  }
  return lines;
}

function computeDiff(snapshot: FeatureSurface, current: FeatureSurface): string[] {
  return [
    ...diffArrays("sidebarNavLabels", snapshot.sidebarNavLabels, current.sidebarNavLabels),
    ...diffArrays("routes", snapshot.routes, current.routes),
    ...diffArrays("sessionViewModes", snapshot.sessionViewModes, current.sessionViewModes),
    ...diffArrays("compareMetricRows", snapshot.compareMetricRows, current.compareMetricRows),
  ];
}

// ─── CLI entry points ──────────────────────────────────────────────────────────
// Guard: only run CLI logic when invoked directly (not when imported by tests).

const _isMain =
  process.argv[1] != null &&
  (process.argv[1].endsWith("check-docs-drift.ts") ||
    process.argv[1].endsWith("check-docs-drift.js"));

if (_isMain) {
  const cmd = process.argv[2]; // "check" | "snapshot"
  runCli(cmd);
}

function printSurface(label: string, surface: FeatureSurface): void {
  console.log(`  [${label}]`);
  console.log(`    sidebarNavLabels (${surface.sidebarNavLabels.length}): ${surface.sidebarNavLabels.join(", ")}`);
  console.log(`    routes (${surface.routes.length}): ${surface.routes.join(", ")}`);
  console.log(`    sessionViewModes (${surface.sessionViewModes.length}): ${surface.sessionViewModes.join(", ")}`);
  console.log(`    compareMetricRows (${surface.compareMetricRows.length}): ${surface.compareMetricRows.join(", ")}`);
}

function readSnapshotFile(): Partial<EditionSnapshot> | null {
  if (!existsSync(SNAPSHOT_FILE)) return null;
  try {
    return JSON.parse(readFileSync(SNAPSHOT_FILE, "utf8")) as Partial<EditionSnapshot>;
  } catch (err) {
    console.error(`\nDocs drift check FAILED: could not parse snapshot file — ${err}\n`);
    process.exit(1);
  }
}

function runCli(cmd: string | undefined): void {
  if (cmd === "snapshot") {
    const core = buildSurface("core");
    let team: FeatureSurface;
    if (hasEeDashboard()) {
      team = buildSurface("team");
    } else {
      // Core-only checkout: ee/ is absent, so the team surface cannot be regenerated.
      // Keep the committed team section instead of wiping it.
      const existing = readSnapshotFile();
      if (!existing?.team) {
        console.error(
          `\nSnapshot FAILED: ee/dashboard is absent and the snapshot has no team section to preserve.\n` +
            `Run pnpm docs:snapshot from a checkout that includes ee/.\n`
        );
        process.exit(1);
      }
      team = existing.team;
      console.log("ee/dashboard absent: preserved the committed team section.");
    }
    const snapshot: EditionSnapshot = { core, team };
    writeFileSync(SNAPSHOT_FILE, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
    console.log(`Snapshot written to docs/customer-features.snapshot.json`);
    printSurface("core", core);
    printSurface("team", team);
    process.exit(0);
  }

  if (cmd === "check") {
    if (!existsSync(SNAPSHOT_FILE)) {
      console.error(
        `\nDocs drift check FAILED: snapshot file not found at docs/customer-features.snapshot.json\n` +
          `Generate it first: pnpm docs:snapshot\n`
      );
      process.exit(1);
    }

    const snapshot = readSnapshotFile() as Partial<EditionSnapshot>;
    if (!snapshot.core || !snapshot.team) {
      console.error(
        `\nDocs drift check FAILED: snapshot must have "core" and "team" sections.\n` +
          `Regenerate it: pnpm docs:snapshot\n`
      );
      process.exit(1);
    }

    const editions: Edition[] = hasEeDashboard() ? ["core", "team"] : ["core"];
    const diff: string[] = [];
    for (const edition of editions) {
      for (const line of computeDiff(snapshot[edition]!, buildSurface(edition))) {
        diff.push(line.startsWith("  ") && !line.startsWith("    ") ? `  [${edition}] ${line.trim()}` : line);
      }
    }

    if (diff.length === 0) {
      console.log(
        `Docs drift check PASSED: customer-visible surface matches snapshot (${editions.join(" + ")}` +
          `${editions.length === 1 ? "; ee/dashboard absent, team section not checked" : ""}).`
      );
      process.exit(0);
    }

    console.error(`\nDocs drift check FAILED: customer-visible dashboard surface changed.\n`);
    console.error("Diff (snapshot → current):");
    for (const line of diff) console.error(line);
    console.error(
      `\nRequired actions:\n` +
        `  1) Update customer docs in claude-agents/customer-docs/docs/arth-intelligence.md\n` +
        `     (published to GitHub Pages — customers read this page)\n` +
        `  2) Regenerate this snapshot: pnpm docs:snapshot\n` +
        `  3) Commit both the updated docs and the new snapshot together.\n`
    );
    process.exit(1);
  }

  // If called without a recognized subcommand, print usage
  console.error(`Usage: tsx scripts/check-docs-drift.ts <check|snapshot>`);
  process.exit(1);
}
