import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, beforeEach } from "vitest";
import {
  __resetEditionForTests,
  CORE_VERSION,
  currentEdition,
  editionLine,
  registerEdition,
} from "../edition.js";
import { EXIT_CONFIG_REFUSED, halfInstalledMessage } from "@arth/shared";

const TEAM = { edition: "team", version: "9.9.9", marker: "ARTH_EE_MARKER_v1:test" } as const;

beforeEach(() => __resetEditionForTests());

describe("edition registry", () => {
  it("defaults to core", () => {
    expect(currentEdition()).toBe("core");
  });

  it("CORE_VERSION is the engine package.json version (drift guard)", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    expect(CORE_VERSION).toBe(pkg.version);
  });

  it("registers once and reports team", () => {
    registerEdition(TEAM);
    expect(currentEdition()).toBe("team");
  });

  it("a second register throws and keeps the first", () => {
    registerEdition(TEAM);
    expect(() => registerEdition({ ...TEAM, version: "1.0.0" })).toThrow(/already registered/);
    expect(editionLine("arth-engine")).toBe("arth-engine 9.9.9 (team edition)");
  });
});

describe("built dashboard output has no build-machine paths", () => {
  const next = new URL("../../../dashboard/.next/server", import.meta.url).pathname;
  const NEEDLES = ["file:///Users", "engine/dist/index.js"];

  function* walk(dir: string): Generator<string> {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) yield* walk(p);
      else if (p.endsWith(".js")) yield p;
    }
  }

  it.skipIf(!existsSync(next))(`.next/server contains neither ${NEEDLES.join(" nor ")}`, () => {
    const offenders: string[] = [];
    for (const f of walk(next)) {
      const text = readFileSync(f, "utf8");
      // engine/dist/index.js only matters as an absolute file URL baked into a chunk
      if (text.includes(NEEDLES[0]!) && text.includes("packages/engine/dist")) offenders.push(f);
      else if (text.includes("file://") && text.includes("engine/dist/index.js")) offenders.push(f);
    }
    expect(offenders).toEqual([]);
  });
});

describe("editionLine (frozen format)", () => {
  const BINARIES = ["arth-intelligence", "arth-engine", "arth-dashboard", "arth"];

  it("core: `<binary> <version> (core edition)` for every binary", () => {
    for (const b of BINARIES) expect(editionLine(b)).toBe(`${b} ${CORE_VERSION} (core edition)`);
  });

  it("team: uses the registered version", () => {
    registerEdition(TEAM);
    for (const b of BINARIES) expect(editionLine(b)).toBe(`${b} 9.9.9 (team edition)`);
  });

  it("drift: matches the frozen pattern, lowercase, no em dash", () => {
    const re = /^[a-z][a-z-]* \d+\.\d+\.\d+\S* \((core|team) edition\)$/;
    for (const b of BINARIES) {
      const line = editionLine(b);
      expect(line).toMatch(re);
      expect(line).not.toContain("—");
    }
  });
});

describe("image entrypoint edition select (ee-seams Phase 2c, B-2)", () => {
  const sh = readFileSync(new URL("../../../../docker-entrypoint.sh", import.meta.url), "utf8");

  it("selects the engine entry by the presence of /app/ee, never by env", () => {
    expect(sh).toMatch(/^if \[ -d \/app\/ee \]; then$/m);
    expect(sh).toContain("ENGINE_ENTRY=/app/ee/packages/cloud/dist/team-entry.js");
    expect(sh).toContain("ENGINE_ENTRY=/app/packages/engine/dist/server-main.js");
    expect(sh).toMatch(/^node "\$ENGINE_ENTRY" &$/m);
    // the select reads no env var
    const select = sh.slice(sh.indexOf("if [ -d /app/ee ]"), sh.indexOf("\nfi\n") + 4);
    expect(select).not.toMatch(/\$\{?(?!ENGINE_ENTRY)[A-Z_]+/);
  });

  it("a half-installed team image prints the shared EC-6 message and exits 78", () => {
    expect(sh).toContain(`echo "${halfInstalledMessage("team entry missing")}" >&2`);
    expect(sh).toMatch(/team entry missing[^\n]*\n\s+exit 78$/m);
    expect(EXIT_CONFIG_REFUSED).toBe(78);
  });

  it("keeps the dashboard line byte-identical (allowlisted in check-local-only-binds.ts)", () => {
    expect(sh).toMatch(/^npx next start -H 0\.0\.0\.0 --port 3000 &$/m);
  });
});
