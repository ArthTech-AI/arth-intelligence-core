/**
 * Unit tests for bundle-discovery.ts
 *
 * Uses a mocked installed_plugins.json fixture — does NOT require real Claude state.
 * Coverage target: ≥80% lines/functions/statements, ≥70% branches.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Fixture data representing ~/.claude/plugins/installed_plugins.json
// ---------------------------------------------------------------------------

const MOCK_PLUGINS_V2 = {
  version: 2,
  plugins: {
    "prime@arthai": [
      {
        scope: "user",
        installPath: "/mock/.claude/plugins/cache/arthai/prime/1.0.127",
        version: "1.0.127",
        installedAt: "2026-05-03T11:37:48.454Z",
        lastUpdated: "2026-05-09T22:38:49.216Z",
        gitCommitSha: "abc123",
      },
    ],
    "code-review@claude-plugins-official": [
      {
        scope: "project",
        projectPath: "/home/someone/my-project",
        installPath: "/mock/.claude/plugins/cache/claude-plugins-official/code-review/abc",
        version: "abc",
        installedAt: "2026-02-07T15:39:53.636Z",
        lastUpdated: "2026-04-04T06:04:41.937Z",
      },
    ],
    "slack@claude-plugins-official": [
      {
        scope: "user",
        installPath: "/mock/.claude/plugins/cache/claude-plugins-official/slack/1.0.0",
        version: "1.0.0",
        installedAt: "2026-02-20T23:46:56.198Z",
        lastUpdated: "2026-02-24T08:40:39.370Z",
      },
    ],
  },
};

const MOCK_PLUGINS_EMPTY = {
  version: 2,
  plugins: {},
};

// ---------------------------------------------------------------------------
// Module-level mocking
// ---------------------------------------------------------------------------

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: vi.fn(),
    lstat: vi.fn(),
    readdir: vi.fn(),
  };
});

vi.mock("node:os", () => ({
  homedir: vi.fn(() => "/mock/home"),
}));

import { readFile, lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import {
  getInstalledBundles,
  isInternalDevInstall,
  listKnownMarketplaces,
  type InstalledBundle,
} from "../runs/bundle-discovery.js";

const mockReadFile = vi.mocked(readFile);
const mockLstat = vi.mocked(lstat);
const mockReaddir = vi.mocked(readdir);
const mockHomedir = vi.mocked(homedir);

beforeEach(() => {
  vi.clearAllMocks();
  mockHomedir.mockReturnValue("/mock/home");
});

// ---------------------------------------------------------------------------
// getInstalledBundles
// ---------------------------------------------------------------------------

describe("getInstalledBundles", () => {
  it("returns all installed bundles from installed_plugins.json", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockReadFile.mockResolvedValue(JSON.stringify(MOCK_PLUGINS_V2) as any);

    const bundles = await getInstalledBundles();

    expect(bundles).toHaveLength(3);

    const prime = bundles.find((b) => b.name === "prime");
    expect(prime).toBeDefined();
    expect(prime?.marketplace).toBe("arthai");
    expect(prime?.version).toBe("1.0.127");
    expect(prime?.localPath).toBe("/mock/.claude/plugins/cache/arthai/prime/1.0.127");
    expect(prime?.scope).toBe("user");
    expect(prime?.pluginKey).toBe("prime@arthai");
  });

  it("parses project-scoped bundles and includes projectPath", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockReadFile.mockResolvedValue(JSON.stringify(MOCK_PLUGINS_V2) as any);

    const bundles = await getInstalledBundles();
    const codeReview = bundles.find((b) => b.name === "code-review");

    expect(codeReview?.scope).toBe("project");
    expect(codeReview?.projectPath).toBe("/home/someone/my-project");
  });

  it("returns empty array when installed_plugins.json does not exist", async () => {
    mockReadFile.mockRejectedValue(new Error("ENOENT"));

    const bundles = await getInstalledBundles();
    expect(bundles).toEqual([]);
  });

  it("returns empty array when installed_plugins.json is malformed JSON", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockReadFile.mockResolvedValue("not json {{{" as any);

    const bundles = await getInstalledBundles();
    expect(bundles).toEqual([]);
  });

  it("returns empty array when plugins field is empty", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockReadFile.mockResolvedValue(JSON.stringify(MOCK_PLUGINS_EMPTY) as any);

    const bundles = await getInstalledBundles();
    expect(bundles).toEqual([]);
  });

  it("reads from the correct path: ~/.claude/plugins/installed_plugins.json", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockReadFile.mockResolvedValue(JSON.stringify(MOCK_PLUGINS_EMPTY) as any);

    await getInstalledBundles();

    expect(mockReadFile).toHaveBeenCalledWith(
      "/mock/home/.claude/plugins/installed_plugins.json",
      "utf8"
    );
  });

  it("handles plugin entries with empty arrays gracefully", async () => {
    const withEmptyEntry = {
      version: 2,
      plugins: {
        "prime@arthai": [],
        "other@arthai": [
          {
            scope: "user",
            installPath: "/mock/path",
            version: "1.0.0",
          },
        ],
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockReadFile.mockResolvedValue(JSON.stringify(withEmptyEntry) as any);

    const bundles = await getInstalledBundles();
    expect(bundles).toHaveLength(1);
    expect(bundles[0].name).toBe("other");
  });

  it("handles plugin keys without @ separator", async () => {
    const withNoAt = {
      version: 2,
      plugins: {
        "standalone-plugin": [
          {
            scope: "user",
            installPath: "/mock/path",
            version: "1.0.0",
          },
        ],
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockReadFile.mockResolvedValue(JSON.stringify(withNoAt) as any);

    const bundles = await getInstalledBundles();
    expect(bundles).toHaveLength(1);
    expect(bundles[0].name).toBe("standalone-plugin");
    expect(bundles[0].marketplace).toBe("unknown");
  });

  it("populates lastUpdated from entry", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockReadFile.mockResolvedValue(JSON.stringify(MOCK_PLUGINS_V2) as any);

    const bundles = await getInstalledBundles();
    const prime = bundles.find((b) => b.name === "prime");
    expect(prime?.lastUpdated).toBe("2026-05-09T22:38:49.216Z");
  });
});

// ---------------------------------------------------------------------------
// isInternalDevInstall
// ---------------------------------------------------------------------------

describe("isInternalDevInstall", () => {
  it("returns true when ~/.claude-agents exists and is a symlink", async () => {
    mockLstat.mockResolvedValue({
      isSymbolicLink: () => true,
    } as unknown as Awaited<ReturnType<typeof lstat>>);

    const result = await isInternalDevInstall();
    expect(result).toBe(true);
    expect(mockLstat).toHaveBeenCalledWith("/mock/home/.claude-agents");
  });

  it("returns false when ~/.claude-agents exists but is NOT a symlink", async () => {
    mockLstat.mockResolvedValue({
      isSymbolicLink: () => false,
    } as unknown as Awaited<ReturnType<typeof lstat>>);

    const result = await isInternalDevInstall();
    expect(result).toBe(false);
  });

  it("returns false when ~/.claude-agents does not exist", async () => {
    mockLstat.mockRejectedValue(new Error("ENOENT"));

    const result = await isInternalDevInstall();
    expect(result).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// listKnownMarketplaces
// ---------------------------------------------------------------------------

describe("listKnownMarketplaces", () => {
  it("returns marketplace directory names", async () => {
    mockReaddir.mockResolvedValue(
      ["arthai", "claude-plugins-official", "anthropics-claude-plugins-official"] as unknown as Awaited<ReturnType<typeof readdir>>
    );

    const marketplaces = await listKnownMarketplaces();
    expect(marketplaces).toEqual([
      "arthai",
      "claude-plugins-official",
      "anthropics-claude-plugins-official",
    ]);
    expect(mockReaddir).toHaveBeenCalledWith(
      "/mock/home/.claude/plugins/marketplaces"
    );
  });

  it("returns empty array when marketplaces directory does not exist", async () => {
    mockReaddir.mockRejectedValue(new Error("ENOENT"));

    const marketplaces = await listKnownMarketplaces();
    expect(marketplaces).toEqual([]);
  });
});
