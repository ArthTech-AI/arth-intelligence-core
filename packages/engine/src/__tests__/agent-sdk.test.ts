/**
 * The optional Claude Agent SDK loader (owner decision 2026-11-30): never in the
 * core image; one install command into the agent-SDK volume; local runs work
 * after that with no restart. DB-free.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  __resetClaudeAgentSdkForTests,
  agentSdkDir,
  CLAUDE_AGENT_SDK_INSTALL_COMMAND,
  CLAUDE_AGENT_SDK_PACKAGE,
  CLAUDE_AGENT_SDK_VERSION,
  ClaudeAgentSdkMissingError,
  claudeAgentSdkAvailable,
  loadClaudeAgentSdk,
  localRunSdkReady,
} from "../runs/agent-sdk.js";

const REPO = new URL("../../../../", import.meta.url);
const read = (rel: string): string => readFileSync(new URL(rel, REPO), "utf8");

/** An importer for which the SDK is NOT normally resolvable (the core image). */
const coreImporter = (s: string): Promise<unknown> =>
  s === CLAUDE_AGENT_SDK_PACKAGE ? Promise.reject(new Error(`Cannot find package '${s}'`)) : import(s);

let dir: string;
beforeEach(() => {
  __resetClaudeAgentSdkForTests();
  dir = mkdtempSync(join(tmpdir(), "arth-agent-sdk-"));
});
afterEach(() => {
  __resetClaudeAgentSdkForTests();
  rmSync(dir, { recursive: true, force: true });
});

/** What `npm install --prefix <dir> @anthropic-ai/claude-agent-sdk` leaves, minimally. */
function installFake(into: string): void {
  const pkg = join(into, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(into, "package.json"), "{}");
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: CLAUDE_AGENT_SDK_PACKAGE, type: "module", exports: { ".": { default: "./sdk.mjs" } } }),
  );
  writeFileSync(join(pkg, "sdk.mjs"), "export function query() { return 'fake-sdk'; }\n");
}

describe("loadClaudeAgentSdk", () => {
  it("missing everywhere → ClaudeAgentSdkMissingError with the ONE install command", async () => {
    const err = await loadClaudeAgentSdk(coreImporter, { ARTH_AGENT_SDK_DIR: dir }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClaudeAgentSdkMissingError);
    expect((err as ClaudeAgentSdkMissingError).code).toBe("claude_agent_sdk_missing");
    expect((err as ClaudeAgentSdkMissingError).install).toBe(CLAUDE_AGENT_SDK_INSTALL_COMMAND);
    expect((err as Error).message).toContain("needs the Claude Agent SDK");
    expect((err as Error).message).toContain(CLAUDE_AGENT_SDK_INSTALL_COMMAND);
    expect(await claudeAgentSdkAvailable(coreImporter, { ARTH_AGENT_SDK_DIR: dir })).toBe(false);
  });

  it("no ARTH_AGENT_SDK_DIR → missing (only normal resolution is tried)", async () => {
    expect(await claudeAgentSdkAvailable(coreImporter, {})).toBe(false);
  });

  it("after the install into the agent-SDK directory, it loads from there (no restart)", async () => {
    expect(await claudeAgentSdkAvailable(coreImporter, { ARTH_AGENT_SDK_DIR: dir })).toBe(false);
    installFake(dir);
    const sdk = await loadClaudeAgentSdk(coreImporter, { ARTH_AGENT_SDK_DIR: dir });
    expect((sdk.query as unknown as () => string)()).toBe("fake-sdk");
  });

  it("a partial install (a dependency missing) recovers once completed, in the same process (red team ATTACK-2)", async () => {
    const pkg = join(dir, "node_modules", "@anthropic-ai", "claude-agent-sdk");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: CLAUDE_AGENT_SDK_PACKAGE, type: "module", exports: { ".": { default: "./sdk.mjs" } } }));
    writeFileSync(join(pkg, "sdk.mjs"), 'import "arth-fake-sdk-dep";\nexport function query() { return "complete"; }\n');
    expect(await claudeAgentSdkAvailable(coreImporter, { ARTH_AGENT_SDK_DIR: dir })).toBe(false);
    const dep = join(dir, "node_modules", "arth-fake-sdk-dep");
    mkdirSync(dep, { recursive: true });
    writeFileSync(join(dep, "package.json"), JSON.stringify({ name: "arth-fake-sdk-dep", type: "module", main: "i.js" }));
    writeFileSync(join(dep, "i.js"), "export const ok = 1;\n");
    const sdk = await loadClaudeAgentSdk(coreImporter, { ARTH_AGENT_SDK_DIR: dir });
    expect((sdk.query as unknown as () => string)()).toBe("complete");
  });

  it("normal resolution wins (team image / dev checkout)", async () => {
    const fake = { query: () => "normal" };
    const sdk = await loadClaudeAgentSdk(async (s) => (s === CLAUDE_AGENT_SDK_PACKAGE ? fake : Promise.reject(new Error("x"))), {});
    expect(sdk).toBe(fake);
  });

  it("a module without query() is not accepted as the SDK", async () => {
    expect(await claudeAgentSdkAvailable(async () => ({ notQuery: 1 }), {})).toBe(false);
  });

  it("caches a success only", async () => {
    installFake(dir);
    await loadClaudeAgentSdk(coreImporter, { ARTH_AGENT_SDK_DIR: dir });
    // later lookups never re-resolve
    expect(await claudeAgentSdkAvailable(async () => Promise.reject(new Error("gone")), {})).toBe(true);
  });

  it("the real SDK loads in this checkout (dev dependency)", async () => {
    const sdk = await loadClaudeAgentSdk();
    expect(typeof sdk.query).toBe("function");
  });
});

describe("localRunSdkReady", () => {
  it("the E2E mock SDK factory counts as ready without any SDK", async () => {
    (globalThis as Record<string, unknown>)["__arth_e2e_sdk_factory"] = () => undefined;
    try {
      expect(await localRunSdkReady()).toBe(true);
    } finally {
      delete (globalThis as Record<string, unknown>)["__arth_e2e_sdk_factory"];
    }
  });

  it("otherwise it is the SDK's availability (real SDK in this checkout)", async () => {
    expect(await localRunSdkReady()).toBe(true);
  });
});

describe("agentSdkDir", () => {
  it("trims and treats empty as unset", () => {
    expect(agentSdkDir({ ARTH_AGENT_SDK_DIR: " /opt/arth/agent-sdk " })).toBe("/opt/arth/agent-sdk");
    expect(agentSdkDir({ ARTH_AGENT_SDK_DIR: "  " })).toBeNull();
    expect(agentSdkDir({})).toBeNull();
  });
});

describe("one version, one directory, one command (image ↔ engine ↔ lockfile)", () => {
  it("the pinned install version is the lockfile's resolved version", () => {
    const lock = read("pnpm-lock.yaml");
    const resolved = [...lock.matchAll(/^ {2}'@anthropic-ai\/claude-agent-sdk@([0-9.]+)':$/gm)].map((m) => m[1]);
    expect(resolved).toEqual([CLAUDE_AGENT_SDK_VERSION]);
  });

  it("it is an engine devDependency only (never a runtime dependency)", () => {
    const pkg = JSON.parse(read("packages/engine/package.json")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.dependencies[CLAUDE_AGENT_SDK_PACKAGE]).toBeUndefined();
    expect(pkg.devDependencies[CLAUDE_AGENT_SDK_PACKAGE]).toBe(`^${CLAUDE_AGENT_SDK_VERSION}`);
    expect(pkg.dependencies["drizzle-kit"]).toBeDefined(); // the --prod core install still migrates at boot
  });

  it("the image ships a lockfile pinning that version and its whole tree (integrity, npmjs only, no install scripts)", () => {
    const docker = read("Dockerfile");
    expect(docker).toContain("ENV ARTH_AGENT_SDK_DIR=/opt/arth/agent-sdk");
    expect(docker).toContain("COPY scripts/agent-sdk/package.json scripts/agent-sdk/package-lock.json /opt/arth/agent-sdk-lock/");
    expect(docker).not.toMatch(/ARTH_AGENT_SDK_VERSION/); // the lockfile, not an env var, fixes the version
    const manifest = JSON.parse(read("scripts/agent-sdk/package.json")) as { dependencies: Record<string, string> };
    expect(manifest.dependencies).toEqual({ [CLAUDE_AGENT_SDK_PACKAGE]: CLAUDE_AGENT_SDK_VERSION });
    const lock = JSON.parse(read("scripts/agent-sdk/package-lock.json")) as {
      lockfileVersion: number;
      packages: Record<string, { version?: string; resolved?: string; integrity?: string; hasInstallScript?: boolean }>;
    };
    expect(lock.lockfileVersion).toBe(3);
    expect(lock.packages[`node_modules/${CLAUDE_AGENT_SDK_PACKAGE}`]?.version).toBe(CLAUDE_AGENT_SDK_VERSION);
    const deps = Object.entries(lock.packages).filter(([k]) => k !== "");
    expect(deps.length).toBeGreaterThan(10);
    for (const [k, v] of deps) {
      expect(v.integrity, k).toMatch(/^sha512-/);
      expect(new URL(v.resolved ?? "http://missing").host, k).toBe("registry.npmjs.org");
      expect(v.hasInstallScript, k).toBeUndefined();
    }
    expect(Object.keys(lock.packages)).toContain(`node_modules/${CLAUDE_AGENT_SDK_PACKAGE}-linux-arm64-musl`);
    expect(Object.keys(lock.packages)).toContain(`node_modules/${CLAUDE_AGENT_SDK_PACKAGE}-linux-x64-musl`);
  });

  it("the install script uses npm ci with the lockfile, no scripts, no ambient npm config", () => {
    const script = read("scripts/arth-install-agent-sdk.sh");
    for (const flag of ["npm ci", "--ignore-scripts", "--userconfig \"$NPM_HOME/userconfig\"", "--globalconfig \"$NPM_HOME/globalconfig\"", "env -i", "REGISTRY=https://registry.npmjs.org/"]) {
      expect(script, flag).toContain(flag);
    }
    expect(script).toContain("refusing to install with a configuration Arth did not write");
    expect(script).not.toMatch(/ARTH_AGENT_SDK_VERSION/);
    expect(CLAUDE_AGENT_SDK_INSTALL_COMMAND).toBe("docker exec arthai-intelligence arth-install-agent-sdk");
    expect(read("docker-compose.production.yml")).toContain("container_name: arthai-intelligence");
    expect(read("docker-compose.production.yml")).toContain("arthai_agent_sdk:/opt/arth/agent-sdk");
  });
});
