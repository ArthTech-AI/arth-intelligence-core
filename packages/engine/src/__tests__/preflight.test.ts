/**
 * Unit tests for preflight.ts
 *
 * Mocks bundle-discovery and bundle-manifest. license.js is NOT mocked: the
 * licence gate was removed, so preflight must pass with no key anywhere.
 * Does NOT require real Claude state or API key.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Mock dependencies
// ---------------------------------------------------------------------------

vi.mock("../runs/bundle-discovery.js", () => ({
  getInstalledBundles: vi.fn(),
  isInternalDevInstall: vi.fn(),
  listKnownMarketplaces: vi.fn(),
}));

vi.mock("../runs/bundle-manifest.js", () => ({
  readBundleManifest: vi.fn(),
  getAvailableCommands: vi.fn(),
}));

import { getInstalledBundles, isInternalDevInstall } from "../runs/bundle-discovery.js";
import { readBundleManifest, getAvailableCommands } from "../runs/bundle-manifest.js";
import {
  runPreflight,
  getRequiredBundlesForPhases,
  getAvailableSlashCommands,
  runStandardPreflight,
} from "../runs/preflight.js";

const mockGetInstalledBundles = vi.mocked(getInstalledBundles);
const mockIsInternalDevInstall = vi.mocked(isInternalDevInstall);
const mockReadBundleManifest = vi.mocked(readBundleManifest);
const mockGetAvailableCommands = vi.mocked(getAvailableCommands);

const PRIME_BUNDLE = {
  name: "prime",
  marketplace: "arthai",
  pluginKey: "prime@arthai",
  version: "1.0.127",
  localPath: "/mock/.claude/plugins/cache/arthai/prime/1.0.127",
  scope: "user" as const,
};

const ALL_STANDARD_COMMANDS = [
  "planning",
  "implement",
  "qa",
  "review-pr",
  "ship",
];

beforeEach(() => {
  vi.clearAllMocks();

  // Default: everything is good
  process.env.ANTHROPIC_API_KEY = "sk-test-key";
  mockGetInstalledBundles.mockResolvedValue([PRIME_BUNDLE]);
  mockIsInternalDevInstall.mockResolvedValue(false);
  mockReadBundleManifest.mockResolvedValue({
    name: "prime",
    version: "1.0.127",
    localPath: "/mock/path",
    skills: [],
  });
  mockGetAvailableCommands.mockReturnValue(ALL_STANDARD_COMMANDS);
});

afterEach(() => {
  delete process.env.ANTHROPIC_API_KEY;
});

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

describe("runPreflight — happy path", () => {
  it("returns ok=true when all checks pass", async () => {
    const result = await runPreflight(["prime"], ALL_STANDARD_COMMANDS);

    expect(result.ok).toBe(true);
    expect(result.missing).toHaveLength(0);
    expect(result.installedBundles).toHaveLength(1);
    expect(result.internalDev).toBe(false);
  });

  it("includes availableCommands in result", async () => {
    const result = await runPreflight(["prime"], ["planning", "implement"]);

    expect(result.availableCommands).toEqual(expect.arrayContaining(["planning", "implement"]));
  });
});

// ---------------------------------------------------------------------------
// Missing API key
// ---------------------------------------------------------------------------

describe("runPreflight — ANTHROPIC_API_KEY missing", () => {
  it("returns ok=false with env missing item", async () => {
    delete process.env.ANTHROPIC_API_KEY;

    const result = await runPreflight(["prime"]);

    expect(result.ok).toBe(false);
    const envMissing = result.missing.find((m) => m.kind === "env");
    expect(envMissing).toBeDefined();
    expect(envMissing?.name).toBe("ANTHROPIC_API_KEY");
  });
});

// ---------------------------------------------------------------------------
// No licence key (licence gate removed — launch plan §7 Phase 5)
// ---------------------------------------------------------------------------

describe("runPreflight — no licence key anywhere", () => {
  const saved = { home: process.env.HOME, key: process.env.ARTHAI_LICENSE_KEY };
  let scratch = "";

  beforeEach(async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    scratch = await mkdtemp(join(tmpdir(), "ta-preflight-nokey-"));
    process.env.HOME = scratch;
    delete process.env.ARTHAI_LICENSE_KEY;
  });

  afterEach(async () => {
    const { rm } = await import("node:fs/promises");
    if (saved.home === undefined) delete process.env.HOME;
    else process.env.HOME = saved.home;
    if (saved.key !== undefined) process.env.ARTHAI_LICENSE_KEY = saved.key;
    await rm(scratch, { recursive: true, force: true });
  });

  it("returns ok=true with no licence item when no key or cache exists", async () => {
    const result = await runPreflight(["prime"], ALL_STANDARD_COMMANDS, scratch);

    expect(result.ok).toBe(true);
    expect(result.missing).toHaveLength(0);
    expect(result.missing.map((m) => m.kind)).not.toContain("license");
  });
});

// ---------------------------------------------------------------------------
// Bundle missing
// ---------------------------------------------------------------------------

describe("runPreflight — required bundle not installed", () => {
  it("returns ok=false with bundle missing item", async () => {
    mockGetInstalledBundles.mockResolvedValue([]); // no bundles

    const result = await runPreflight(["prime"]);

    expect(result.ok).toBe(false);
    const bundleMissing = result.missing.find((m) => m.kind === "bundle");
    expect(bundleMissing).toBeDefined();
    expect(bundleMissing?.name).toBe("prime");
    expect(bundleMissing?.install_command).toBe("/plugin install prime@arthai");
  });

  it("returns install_command for unknown bundles too", async () => {
    mockGetInstalledBundles.mockResolvedValue([]);

    const result = await runPreflight(["some-unknown-bundle"]);

    const bundleMissing = result.missing.find((m) => m.kind === "bundle");
    expect(bundleMissing?.install_command).toBe("/plugin install some-unknown-bundle@arthai");
  });
});

// ---------------------------------------------------------------------------
// Command missing
// ---------------------------------------------------------------------------

describe("runPreflight — required command not in installed bundles", () => {
  it("returns ok=false with command missing item", async () => {
    mockGetAvailableCommands.mockReturnValue(["planning"]); // only planning available

    const result = await runPreflight(["prime"], ["planning", "implement", "ship"]);

    expect(result.ok).toBe(false);
    const commandMissings = result.missing.filter((m) => m.kind === "command");
    expect(commandMissings).toHaveLength(2);
    expect(commandMissings.map((m) => m.name)).toContain("implement");
    expect(commandMissings.map((m) => m.name)).toContain("ship");
  });
});

// ---------------------------------------------------------------------------
// Multiple failures
// ---------------------------------------------------------------------------

describe("runPreflight — multiple failures", () => {
  it("returns all failures in missing array", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    mockGetInstalledBundles.mockResolvedValue([]);

    const result = await runPreflight(["prime"], ["planning"]);

    expect(result.ok).toBe(false);
    const kinds = result.missing.map((m) => m.kind);
    expect(kinds).toContain("env");
    expect(kinds).not.toContain("license");
    expect(kinds).toContain("bundle");
  });
});

// ---------------------------------------------------------------------------
// Internal dev detection
// ---------------------------------------------------------------------------

describe("runPreflight — internal dev detection", () => {
  it("sets internalDev=true for symlink installs", async () => {
    mockIsInternalDevInstall.mockResolvedValue(true);

    const result = await runPreflight([]);

    expect(result.internalDev).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// getRequiredBundlesForPhases
// ---------------------------------------------------------------------------

describe("getRequiredBundlesForPhases", () => {
  it("returns prime for all standard phases", () => {
    const bundles = getRequiredBundlesForPhases([
      "planning",
      "implement",
      "qa",
      "review-pr",
      "ship",
    ]);
    expect(bundles).toEqual(["prime"]);
  });

  it("deduplicates bundles across phases", () => {
    const bundles = getRequiredBundlesForPhases(["planning", "implement"]);
    expect(bundles.filter((b) => b === "prime")).toHaveLength(1);
  });

  it("returns empty for unknown phases", () => {
    const bundles = getRequiredBundlesForPhases(["unknown-phase"]);
    expect(bundles).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// getAvailableSlashCommands
// ---------------------------------------------------------------------------

describe("getAvailableSlashCommands", () => {
  it("returns all commands from installed bundles", async () => {
    mockGetAvailableCommands.mockReturnValue(["planning", "implement", "qa"]);

    const commands = await getAvailableSlashCommands();
    expect(commands).toContain("planning");
    expect(commands).toContain("implement");
    expect(commands).toContain("qa");
  });

  it("deduplicates commands across bundles", async () => {
    mockGetInstalledBundles.mockResolvedValue([
      { ...PRIME_BUNDLE, name: "bundle-a", pluginKey: "bundle-a@arthai" },
      { ...PRIME_BUNDLE, name: "bundle-b", pluginKey: "bundle-b@arthai" },
    ]);
    mockGetAvailableCommands.mockReturnValue(["planning", "implement"]);

    const commands = await getAvailableSlashCommands();
    const planningCount = commands.filter((c) => c === "planning").length;
    expect(planningCount).toBe(1);
  });

  it("returns empty array when no bundles installed", async () => {
    mockGetInstalledBundles.mockResolvedValue([]);

    const commands = await getAvailableSlashCommands();
    expect(commands).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// runStandardPreflight
// ---------------------------------------------------------------------------

describe("runStandardPreflight", () => {
  it("checks all 5 standard phases", async () => {
    const result = await runStandardPreflight("/mock/project");

    // Should have called readBundleManifest for the prime bundle
    expect(mockReadBundleManifest).toHaveBeenCalledWith(PRIME_BUNDLE.localPath);
  });
});
