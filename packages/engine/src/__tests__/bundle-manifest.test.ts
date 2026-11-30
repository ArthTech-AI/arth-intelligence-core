/**
 * Unit tests for bundle-manifest.ts
 *
 * Uses a synthetic bundle directory fixture — does NOT require a real installed bundle.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Module mocking
// ---------------------------------------------------------------------------

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: vi.fn(),
    readdir: vi.fn(),
    access: vi.fn(),
  };
});

import { readFile, readdir, access } from "node:fs/promises";
import {
  readBundleManifest,
  getAvailableCommands,
  findSkill,
  type BundleManifest,
} from "../runs/bundle-manifest.js";

const mockReadFile = vi.mocked(readFile);
const mockReaddir = vi.mocked(readdir);
const mockAccess = vi.mocked(access);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PLANNING_MD = `---
name: planning
description: "Spin up an adversarial planning team for a feature. Usage: /planning <feature-name> <--design> <--gtm> <--fast> <--lite> <--sync> <-- brief>"
verifier-hints: '{"input":["brief"],"output":[".claude/specs/{feature}.md",".claude/plans/{feature}.md"],"checks":["traceability"]}'
priority: 50
trigger: "plan|design|new feature"
---

# Planning Team Skill

## Execution Steps

Spawn product-manager agent (subagent_type="product-manager", model="sonnet") for spec generation.
Then spawn architect (subagent_type="architect", model="opus") for plan.
`;

const IMPLEMENT_MD = `---
name: implement
description: "Spin up an implementation team from a plan. Usage: /implement <feature-name> [--frontend-only] [--backend-only] [--no-redteam]"
verifier-hints: '{"input":[".claude/plans/{feature}.md"],"output":["changed-files"],"checks":["artifact-in-diff"]}'
priority: 50
trigger: "implement|build from plan"
---

# Implementation

Uses subagent_type="code-reviewer" for final review.
`;

const SHIP_MD = `---
name: ship
description: Use when the user wants to commit, push, and create a PR in one command.
---

# Ship workflow

Simple PR creation.
`;

const INVALID_MD = `# No frontmatter here

Just some content without YAML.
`;

/**
 * Fixture that matches the live planning-fast.frontmatter.json shape.
 * The prime@arthai bundle DOES include explicit flags: arrays in frontmatter
 * when skills are authored with structured flag metadata. This fixture exercises
 * the parseFlagsBlock() parser path.
 */
const PLANNING_WITH_FLAGS_MD = `---
name: planning
description: "Spin up an adversarial planning team for a feature."
verifier-hints: '{"input":["brief"],"output":[".claude/specs/{feature}.md"]}'
priority: 50
trigger: "plan|design|new feature"
flags:
  - name: --design
    type: boolean
    description: "Include Design Thinker + Design Critic teammates"
  - name: --gtm
    type: boolean
    description: "Include GTM Expert teammate"
  - name: --fast
    type: boolean
    description: "PM + Architect debate only. Fastest."
  - name: --lite
    type: boolean
    description: "PM + Architect + DA in 1 combined debate round."
  - name: --lite-strict
    type: boolean
    description: "Same as --lite but disables A2 auto-escalation"
  - name: --sync
    type: boolean
    description: "Detect spec changes and update the plan to match"
---

# Planning Team Skill body text.

Spawn product-manager agent (subagent_type="product-manager", model="sonnet") for spec generation.
`;

const IMPLEMENT_WITH_FLAGS_MD = `---
name: implement
description: "Spin up an implementation team from a plan."
priority: 50
flags:
  - name: --frontend-only
    type: boolean
    description: "Force frontend-only even if plan says both"
  - name: --no-redteam
    type: boolean
    description: "Skip red team entirely"
  - name: --phase
    type: text
    description: "Execute only phase N"
---

# Implementation
`;

const SKILL_WITH_CHOICE_FLAGS_MD = `---
name: qa
description: "Run QA in specified mode."
priority: 50
flags:
  - name: --mode
    type: choice
    choices:
      - commit
      - full
      - staging
      - prod
    description: "QA execution mode"
  - name: --strict
    type: boolean
    description: "Fail on any warning"
---

# QA Skill
`;

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// readBundleManifest
// ---------------------------------------------------------------------------

describe("readBundleManifest", () => {
  it("reads version from VERSION file and command manifests", async () => {
    mockReadFile.mockImplementation(async (path: unknown) => {
      const p = String(path);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("VERSION")) return "1.0.127" as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("planning.md")) return PLANNING_MD as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("implement.md")) return IMPLEMENT_MD as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("ship.md")) return SHIP_MD as any;
      throw new Error(`ENOENT: ${p}`);
    });

    mockAccess.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue(
      ["planning.md", "implement.md", "ship.md"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const manifest = await readBundleManifest("/mock/bundle/path");

    expect(manifest.version).toBe("1.0.127");
    expect(manifest.localPath).toBe("/mock/bundle/path");
    expect(manifest.skills).toHaveLength(3);
  });

  it("parses skill command name, description, and flags", async () => {
    mockReadFile.mockImplementation(async (path: unknown) => {
      const p = String(path);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("VERSION")) return "1.0.0" as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("planning.md")) return PLANNING_MD as any;
      throw new Error(`ENOENT: ${p}`);
    });
    mockAccess.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue(
      ["planning.md"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const manifest = await readBundleManifest("/mock/path");
    const planning = manifest.skills[0];

    expect(planning.command).toBe("planning");
    expect(planning.description).toContain("adversarial planning team");
    expect(planning.flags.length).toBeGreaterThan(0);

    // Should infer --design, --gtm, --fast, --lite, --sync from description
    const flagNames = planning.flags.map((f) => f.name);
    expect(flagNames).toContain("--design");
    expect(flagNames).toContain("--fast");
    expect(flagNames).toContain("--lite");
  });

  it("extracts agent references from skill body", async () => {
    mockReadFile.mockImplementation(async (path: unknown) => {
      const p = String(path);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("VERSION")) return "1.0.0" as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("planning.md")) return PLANNING_MD as any;
      throw new Error(`ENOENT: ${p}`);
    });
    mockAccess.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue(
      ["planning.md"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const manifest = await readBundleManifest("/mock/path");
    const planning = manifest.skills[0];

    expect(planning.agents).toContain("product-manager");
    expect(planning.agents).toContain("architect");
  });

  it("sets version to 'unknown' when VERSION file is missing", async () => {
    mockReadFile.mockImplementation(async (path: unknown) => {
      const p = String(path);
      if (p.endsWith("VERSION")) throw new Error("ENOENT");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("ship.md")) return SHIP_MD as any;
      throw new Error(`ENOENT: ${p}`);
    });
    mockAccess.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue(
      ["ship.md"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const manifest = await readBundleManifest("/mock/path");
    expect(manifest.version).toBe("unknown");
  });

  it("returns empty skills when commands/ directory does not exist", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockReadFile.mockImplementation(async (path: unknown): Promise<any> => {
      const p = String(path);
      if (p.endsWith("VERSION")) return "1.0.0";
      throw new Error(`ENOENT: ${p}`);
    });
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    const manifest = await readBundleManifest("/mock/path");
    expect(manifest.skills).toEqual([]);
  });

  it("skips files without valid frontmatter (no name field)", async () => {
    mockReadFile.mockImplementation(async (path: unknown) => {
      const p = String(path);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("VERSION")) return "1.0.0" as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("invalid.md")) return INVALID_MD as any;
      throw new Error(`ENOENT: ${p}`);
    });
    mockAccess.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue(
      ["invalid.md"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const manifest = await readBundleManifest("/mock/path");
    expect(manifest.skills).toHaveLength(0);
  });

  it("only processes .md files from the commands directory", async () => {
    mockReadFile.mockImplementation(async (path: unknown) => {
      const p = String(path);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("VERSION")) return "1.0.0" as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("planning.md")) return PLANNING_MD as any;
      throw new Error(`ENOENT: ${p}`);
    });
    mockAccess.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue(
      // Mix of .md and other files
      ["planning.md", "README.txt", "config.json", "script.sh"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const manifest = await readBundleManifest("/mock/path");
    expect(manifest.skills).toHaveLength(1);
    expect(manifest.skills[0].command).toBe("planning");
  });

  it("includes verifierHints and priority in skill manifest", async () => {
    mockReadFile.mockImplementation(async (path: unknown) => {
      const p = String(path);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("VERSION")) return "1.0.0" as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("planning.md")) return PLANNING_MD as any;
      throw new Error(`ENOENT: ${p}`);
    });
    mockAccess.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue(
      ["planning.md"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const manifest = await readBundleManifest("/mock/path");
    const planning = manifest.skills[0];

    expect(planning.verifierHints).toBeDefined();
    expect(planning.priority).toBe(50);
    expect(planning.trigger).toBe("plan|design|new feature");
  });
});

// ---------------------------------------------------------------------------
// Explicit flags: frontmatter parsing (REVIEW-16)
// ---------------------------------------------------------------------------

describe("parseFrontmatter — explicit flags: block", () => {
  it("prefers explicit flags: over regex inference when both are present", async () => {
    mockReadFile.mockImplementation(async (path: unknown) => {
      const p = String(path);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("VERSION")) return "1.0.127" as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("planning.md")) return PLANNING_WITH_FLAGS_MD as any;
      throw new Error(`ENOENT: ${p}`);
    });
    mockAccess.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue(
      ["planning.md"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const manifest = await readBundleManifest("/mock/path");
    const planning = manifest.skills[0];

    // Should have exactly the flags defined in the frontmatter block (not regex-inferred)
    expect(planning.flags).toHaveLength(6);

    const flagNames = planning.flags.map((f) => f.name);
    expect(flagNames).toContain("--design");
    expect(flagNames).toContain("--gtm");
    expect(flagNames).toContain("--fast");
    expect(flagNames).toContain("--lite");
    expect(flagNames).toContain("--lite-strict");
    expect(flagNames).toContain("--sync");

    // Types should be explicitly set from YAML (boolean)
    for (const flag of planning.flags) {
      expect(flag.type).toBe("boolean");
    }
  });

  it("parses flag descriptions from explicit flags: block", async () => {
    mockReadFile.mockImplementation(async (path: unknown) => {
      const p = String(path);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("VERSION")) return "1.0.0" as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("planning.md")) return PLANNING_WITH_FLAGS_MD as any;
      throw new Error(`ENOENT: ${p}`);
    });
    mockAccess.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue(
      ["planning.md"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const manifest = await readBundleManifest("/mock/path");
    const planning = manifest.skills[0];

    const designFlag = planning.flags.find((f) => f.name === "--design");
    expect(designFlag?.description).toBe("Include Design Thinker + Design Critic teammates");

    const fastFlag = planning.flags.find((f) => f.name === "--fast");
    expect(fastFlag?.description).toBe("PM + Architect debate only. Fastest.");
  });

  it("parses text-type flags from explicit flags: block", async () => {
    mockReadFile.mockImplementation(async (path: unknown) => {
      const p = String(path);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("VERSION")) return "1.0.0" as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("implement.md")) return IMPLEMENT_WITH_FLAGS_MD as any;
      throw new Error(`ENOENT: ${p}`);
    });
    mockAccess.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue(
      ["implement.md"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const manifest = await readBundleManifest("/mock/path");
    const impl = manifest.skills[0];

    expect(impl.flags).toHaveLength(3);

    const phaseFlag = impl.flags.find((f) => f.name === "--phase");
    expect(phaseFlag).toBeDefined();
    expect(phaseFlag?.type).toBe("text");
    expect(phaseFlag?.description).toBe("Execute only phase N");
  });

  it("parses choice-type flags with nested choices list", async () => {
    mockReadFile.mockImplementation(async (path: unknown) => {
      const p = String(path);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("VERSION")) return "1.0.0" as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("qa.md")) return SKILL_WITH_CHOICE_FLAGS_MD as any;
      throw new Error(`ENOENT: ${p}`);
    });
    mockAccess.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue(
      ["qa.md"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const manifest = await readBundleManifest("/mock/path");
    const qa = manifest.skills[0];

    expect(qa.flags).toHaveLength(2);

    const modeFlag = qa.flags.find((f) => f.name === "--mode");
    expect(modeFlag).toBeDefined();
    expect(modeFlag?.type).toBe("choice");
    expect(modeFlag?.choices).toEqual(["commit", "full", "staging", "prod"]);

    const strictFlag = qa.flags.find((f) => f.name === "--strict");
    expect(strictFlag?.type).toBe("boolean");
  });

  it("falls back to regex inference when flags: block is absent", async () => {
    // PLANNING_MD has no flags: block but has flags in the description string
    mockReadFile.mockImplementation(async (path: unknown) => {
      const p = String(path);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("VERSION")) return "1.0.0" as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("planning.md")) return PLANNING_MD as any;
      throw new Error(`ENOENT: ${p}`);
    });
    mockAccess.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue(
      ["planning.md"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const manifest = await readBundleManifest("/mock/path");
    const planning = manifest.skills[0];

    // Regex fallback should still find flags from description
    expect(planning.flags.length).toBeGreaterThan(0);
    const flagNames = planning.flags.map((f) => f.name);
    expect(flagNames).toContain("--design");
  });

  it("handles empty flags: array gracefully — falls back to regex inference", async () => {
    const MD_EMPTY_FLAGS = `---
name: ship
description: "Usage: /ship [--dry-run]"
flags:
---

# Ship workflow
`;
    mockReadFile.mockImplementation(async (path: unknown) => {
      const p = String(path);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("VERSION")) return "1.0.0" as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (p.endsWith("ship.md")) return MD_EMPTY_FLAGS as any;
      throw new Error(`ENOENT: ${p}`);
    });
    mockAccess.mockResolvedValue(undefined);
    mockReaddir.mockResolvedValue(
      ["ship.md"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const manifest = await readBundleManifest("/mock/path");
    const ship = manifest.skills[0];

    // Empty flags: block → fall back to regex inference which finds --dry-run
    const flagNames = ship.flags.map((f) => f.name);
    expect(flagNames).toContain("--dry-run");
  });
});

// ---------------------------------------------------------------------------
// getAvailableCommands
// ---------------------------------------------------------------------------

describe("getAvailableCommands", () => {
  it("returns list of command names from manifest skills", () => {
    const manifest: BundleManifest = {
      name: "prime",
      version: "1.0.0",
      localPath: "/mock/path",
      skills: [
        { command: "planning", description: "", flags: [] },
        { command: "implement", description: "", flags: [] },
        { command: "ship", description: "", flags: [] },
      ],
    };

    const commands = getAvailableCommands(manifest);
    expect(commands).toEqual(["planning", "implement", "ship"]);
  });

  it("returns empty array for manifest with no skills", () => {
    const manifest: BundleManifest = {
      name: "empty",
      version: "1.0.0",
      localPath: "/mock/path",
      skills: [],
    };

    expect(getAvailableCommands(manifest)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// findSkill
// ---------------------------------------------------------------------------

describe("findSkill", () => {
  const manifest: BundleManifest = {
    name: "prime",
    version: "1.0.0",
    localPath: "/mock/path",
    skills: [
      { command: "planning", description: "Plan a feature", flags: [] },
      { command: "implement", description: "Implement code", flags: [] },
    ],
  };

  it("returns the matching skill", () => {
    const skill = findSkill(manifest, "planning");
    expect(skill).toBeDefined();
    expect(skill?.command).toBe("planning");
    expect(skill?.description).toBe("Plan a feature");
  });

  it("returns undefined for unknown command", () => {
    const skill = findSkill(manifest, "unknown-command");
    expect(skill).toBeUndefined();
  });
});
