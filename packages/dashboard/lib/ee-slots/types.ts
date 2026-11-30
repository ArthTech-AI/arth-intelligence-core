/**
 * EeSlots — the contract between the core dashboard and the team (ee) edition.
 *
 * `@arth/ee-slots` is a build-time alias (next.config.ts / tsconfig / vitest):
 *   - core build:  lib/ee-slots/core.tsx   (stubs)
 *   - team build:  .ee/slots.tsx           (copied from ee/dashboard/slots.tsx by
 *                                           scripts/apply-ee-overlay.mjs)
 * Both files must satisfy this interface. Core code only ever imports
 * `@arth/ee-slots`, never ee code, so core bundles contain no ee code.
 */

import type { ComponentType } from "react";
import type { NextRequest } from "next/server";
import type { Edition } from "@arth/shared";
import type { RunRow } from "@arth/engine";

export interface EeSlots {
  /** core: { "core", null }; team: { "team", EE_MARKER }. */
  EDITION: { edition: Edition; marker: string | null };
  /** core: always true (loopback-only); team: bearer token / admin JWT check. */
  checkAdminAuth(req: NextRequest): Promise<boolean>;
  /** core: identity; team: cloud phase display label. */
  phaseLabel(phase: string): string;
  /** core: false; team: the cloud feature gate. */
  cloudRunsEnabled(): boolean;
  /** core: null; team: control room / recap view for a cloud-kind run. */
  CloudRunView: ComponentType<{ run: RunRow }> | null;
  /** core: null; team: the "Calibrate a repo" entry on the runs list. */
  RunsListCloudEntry: ComponentType | null;
}
