// @vitest-environment node
/**
 * scripts/apply-ee-overlay.mjs (idempotent, --clean) and next.config's
 * assertOverlayMatchesEdition guard (team + missing overlay, core + stale overlay).
 * Runs in both editions against temp dirs, never the real tree.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertOverlayMatchesEdition } from "../../next.config";

const SCRIPT = resolve(__dirname, "../../../../scripts/apply-ee-overlay.mjs");

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? listFiles(join(dir, e.name)).map((f) => join(e.name, f)) : [e.name]))
    .sort();
}

function touch(file: string): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "x");
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ee-overlay-"));
  const ee = join(root, "ee", "dashboard");
  touch(join(ee, "slots.tsx"));
  touch(join(ee, "components", "a.tsx"));
  touch(join(ee, "lib", "b.ts"));
  touch(join(ee, "app", "(ee)", "cloud", "new", "page.tsx"));
  mkdirSync(join(root, "packages", "dashboard"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const run = (...args: string[]) => execFileSync("node", [SCRIPT, "--root", root, ...args], { encoding: "utf8" });
const dash = () => join(root, "packages", "dashboard");

describe("apply-ee-overlay.mjs", () => {
  it("copies routes and slots/components/lib to the two targets", () => {
    run();
    expect(listFiles(join(dash(), "app", "(ee)"))).toEqual([join("cloud", "new", "page.tsx")]);
    expect(listFiles(join(dash(), ".ee"))).toEqual(["components/a.tsx", "lib/b.ts", "slots.tsx"]);
  });

  it("is idempotent and wipes stale files", () => {
    run();
    touch(join(dash(), ".ee", "stale.ts"));
    touch(join(dash(), "app", "(ee)", "stale", "page.tsx"));
    const once = [listFiles(join(dash(), "app", "(ee)")), listFiles(join(dash(), ".ee"))];
    run();
    const twice = [listFiles(join(dash(), "app", "(ee)")), listFiles(join(dash(), ".ee"))];
    expect(twice).not.toEqual(once); // stale files from the first state are gone
    run();
    expect([listFiles(join(dash(), "app", "(ee)")), listFiles(join(dash(), ".ee"))]).toEqual(twice);
    expect(twice[1]).not.toContain("stale.ts");
  });

  it("--clean removes both targets", () => {
    run();
    run("--clean");
    expect(existsSync(join(dash(), "app", "(ee)"))).toBe(false);
    expect(existsSync(join(dash(), ".ee"))).toBe(false);
    expect(statSync(dash()).isDirectory()).toBe(true);
  });

  it("fails loudly when the ee sources are missing", () => {
    rmSync(join(root, "ee"), { recursive: true });
    expect(() => run()).toThrow();
  });
});

describe("assertOverlayMatchesEdition", () => {
  const dist = () => join(root, "ee-cloud-dist");

  it("team build with a missing overlay throws", () => {
    expect(() => assertOverlayMatchesEdition(true, dash(), dist())).toThrow(/team build requested but ee overlay missing/);
  });

  it("team build with the overlay and ee dist present passes", () => {
    run();
    mkdirSync(dist());
    expect(() => assertOverlayMatchesEdition(true, dash(), dist())).not.toThrow();
  });

  it("core build with a stale overlay throws", () => {
    run();
    expect(() => assertOverlayMatchesEdition(false, dash(), dist())).toThrow(/core build but an ee overlay is present/);
  });

  it("core build with no overlay passes", () => {
    expect(() => assertOverlayMatchesEdition(false, dash(), dist())).not.toThrow();
  });
});
