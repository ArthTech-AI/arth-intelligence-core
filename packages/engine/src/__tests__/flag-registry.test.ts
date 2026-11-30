/**
 * Unit tests for flag-registry.ts
 *
 * Covers T-U-FLAGS-1..5 from the plan.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ─── Mock bundle-manifest ─────────────────────────────────────────────────────

vi.mock("../runs/bundle-manifest.js", () => ({
  readBundleManifest: vi.fn().mockResolvedValue({
    name: "prime",
    version: "1.0.127",
    localPath: "/home/user/.claude/plugins/prime",
    skills: [
      {
        command: "planning",
        description: "Planning skill",
        flags: [
          { name: "--fast", type: "boolean", description: "Fast mode" },
          { name: "--lite", type: "boolean", description: "Lite mode" },
          { name: "--lite-strict", type: "boolean", description: "Lite strict mode" },
          { name: "--design", type: "boolean", description: "Design thinking" },
        ],
      },
      {
        command: "implement",
        description: "Implementation skill",
        flags: [
          { name: "--frontend-only", type: "boolean" },
          { name: "--backend-only", type: "boolean" },
          { name: "--no-redteam", type: "boolean" },
          { name: "--redteam-strict", type: "boolean" },
          { name: "--redteam-once", type: "boolean" },
        ],
      },
      {
        command: "qa",
        description: "QA skill",
        flags: [],
      },
    ],
  }),
}));

import { FlagRegistry } from "../runs/flag-registry.js";
import type { InstalledBundle } from "../runs/bundle-discovery.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeBundle(): InstalledBundle {
  return {
    name: "prime",
    marketplace: "arthai",
    pluginKey: "prime@arthai",
    version: "1.0.127",
    localPath: "/home/user/.claude/plugins/prime",
    scope: "user",
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("FlagRegistry", () => {
  let registry: FlagRegistry;

  beforeEach(async () => {
    vi.clearAllMocks();
    registry = new FlagRegistry([makeBundle()]);
    await registry.load();
  });

  // ─── T-U-FLAGS-1: known flag list per skill matches source ────────────────

  it("T-U-FLAGS-1: getFlags returns registered flags for skill", () => {
    const flags = registry.getFlags("planning");
    expect(flags.length).toBeGreaterThan(0);
    const names = flags.map((f) => f.name);
    expect(names).toContain("--fast");
    expect(names).toContain("--lite");
    expect(names).toContain("--design");
  });

  it("T-U-FLAGS-1: getFlags returns [] for unknown skill", () => {
    expect(registry.getFlags("nonexistent-skill")).toEqual([]);
  });

  // ─── T-U-FLAGS-2: unknown flag rejected with error ────────────────────────

  it("T-U-FLAGS-2: validate rejects unknown flags", () => {
    const result = registry.validate("planning", ["--unknown-flag"]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.unknown).toContain("--unknown-flag");
    }
  });

  it("T-U-FLAGS-2: validate accepts all known flags", () => {
    const result = registry.validate("planning", ["--fast", "--design"]);
    expect(result.ok).toBe(true);
  });

  it("T-U-FLAGS-2: validate returns ok=true for skill with no flags", () => {
    // qa has empty flags — should accept anything? No, empty registry skips unknown check
    const result = registry.validate("qa", []);
    expect(result.ok).toBe(true);
  });

  // ─── T-U-FLAGS-3: conflicting flags flagged ──────────────────────────────

  it("T-U-FLAGS-3: --frontend-only + --backend-only flagged as conflicting", () => {
    const result = registry.validate("implement", ["--frontend-only", "--backend-only"]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.conflicting).toContain("--frontend-only");
      expect(result.conflicting).toContain("--backend-only");
    }
  });

  // ─── T-U-FLAGS-4: no-redteam + redteam-strict mutually exclusive ─────────

  it("T-U-FLAGS-4: --no-redteam + --redteam-strict mutually exclusive", () => {
    const result = registry.validate("implement", ["--no-redteam", "--redteam-strict"]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.conflicting).toContain("--no-redteam");
      expect(result.conflicting).toContain("--redteam-strict");
    }
  });

  it("T-U-FLAGS-4: --redteam-once + --redteam-strict mutually exclusive", () => {
    const result = registry.validate("implement", ["--redteam-once", "--redteam-strict"]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.conflicting).toContain("--redteam-once");
      expect(result.conflicting).toContain("--redteam-strict");
    }
  });

  it("T-U-FLAGS-4: --lite + --lite-strict mutually exclusive", () => {
    const result = registry.validate("planning", ["--lite", "--lite-strict"]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.conflicting).toContain("--lite");
      expect(result.conflicting).toContain("--lite-strict");
    }
  });

  // ─── T-U-FLAGS-5: shell-injection attempt rejected ────────────────────────

  it("T-U-FLAGS-5: flag with shell metacharacters rejected as unknown", () => {
    const result = registry.validate("planning", ["--flag; rm -rf /"]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.unknown).toHaveLength(1);
    }
  });

  it("T-U-FLAGS-5: flag with backtick rejected", () => {
    const result = registry.validate("planning", ["--flag`evil`"]);
    expect(result.ok).toBe(false);
  });

  it("T-U-FLAGS-5: flag with pipe rejected", () => {
    const result = registry.validate("planning", ["--flag|cat"]);
    expect(result.ok).toBe(false);
  });

  it("T-U-FLAGS-5: flag=value with safe chars accepted", () => {
    const result = registry.validate("qa", ["--mode=full"]);
    // qa has empty registry, so unknown check skipped — ok=true
    expect(result.ok).toBe(true);
  });

  // ─── Load idempotency ─────────────────────────────────────────────────────

  it("load() is idempotent — second call is a no-op", async () => {
    const { readBundleManifest } = await import("../runs/bundle-manifest.js");
    const initialCallCount = (readBundleManifest as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    await registry.load(); // should be a no-op
    const callCountAfter = (readBundleManifest as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    expect(callCountAfter).toBe(initialCallCount);
  });

  it("isLoaded() returns true after load()", () => {
    expect(registry.isLoaded()).toBe(true);
  });
});
