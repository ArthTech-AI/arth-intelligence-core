/**
 * Edition registry (core). The core edition is the default; the team build
 * registers itself exactly once at startup. Phase 1 is contracts only: nothing
 * here is wired into startServer yet, so runtime behaviour is unchanged.
 */

import type { Edition } from "@arth/shared";

/**
 * Engine package version. A plain constant on purpose: no runtime file read
 * and no import.meta.url, so bundlers (Next) can't bake a build-machine path
 * into the output. edition.test.ts asserts it equals packages/engine/package.json.
 */
export const CORE_VERSION = "0.1.0";

export interface EditionRegistration {
  edition: "team";
  version: string;
  marker: string;
}

let registration: EditionRegistration | null = null;

/** Register the team edition. Call-once: a second call throws (no silent override). */
export function registerEdition(r: EditionRegistration): void {
  if (registration) {
    throw new Error("registerEdition: an edition is already registered");
  }
  registration = r;
}

/** "core" unless the team edition has registered. */
export function currentEdition(): Edition {
  return registration ? registration.edition : "core";
}

/**
 * The frozen edition string: `<binary> <version> (<edition> edition)`.
 * `binary` is the lowercase binary name (arth-intelligence, arth-engine,
 * arth-dashboard, arth). The version is the team version once registered.
 */
export function editionLine(binary: string): string {
  const version = registration ? registration.version : CORE_VERSION;
  return `${binary} ${version} (${currentEdition()} edition)`;
}

/** @internal Tests only. */
export function __resetEditionForTests(): void {
  registration = null;
}
