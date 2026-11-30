/**
 * Core-edition stubs for the `@arth/ee-slots` alias (see ./types.ts).
 * The team edition replaces this module at build time (ee/dashboard/slots.tsx).
 */

import { teamKeyHits } from "@arth/shared";
import type { EeSlots } from "./types";

export const EDITION: EeSlots["EDITION"] = { edition: "core", marker: null };

// Core is loopback-only, so with no credential configured there is nothing to check.
// But if any team key (D7: ARTH_ADMIN_TOKEN, AUTH_JWT_SECRET, AUTH_ENABLED, ...) is set,
// deny: until Phase 4a refuses to boot core with team keys, a core build never silently
// drops admin protection (fail secure).
export const checkAdminAuth: EeSlots["checkAdminAuth"] = async () => teamKeyHits(process.env).length === 0;

export const phaseLabel: EeSlots["phaseLabel"] = (phase) => phase;

export const cloudRunsEnabled: EeSlots["cloudRunsEnabled"] = () => false;

export const CloudRunView: EeSlots["CloudRunView"] = null;

export const RunsListCloudEntry: EeSlots["RunsListCloudEntry"] = null;

// Compile-time proof the module as a whole satisfies the contract.
export const _coreSlotsCheck = {
  EDITION,
  checkAdminAuth,
  phaseLabel,
  cloudRunsEnabled,
  CloudRunView,
  RunsListCloudEntry,
} satisfies EeSlots;
