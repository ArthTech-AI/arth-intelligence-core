import { describe, it, expect } from "vitest";
import { ACTIVE_STATUSES, COMPLETED_STATUSES } from "@arth/engine";
import {
  ACTIVE_STATUSES_CLIENT,
  COMPLETED_STATUSES_CLIENT,
} from "../run-statuses.client.js";

/**
 * Drift guard: the client-safe literal mirror in run-statuses.client.ts must
 * stay identical to the canonical sets in @arth/engine. If this fails, update
 * the mirror — never make client components value-import the engine (breaks
 * next build with node: scheme errors).
 */
describe("run-statuses client mirror", () => {
  it("ACTIVE_STATUSES_CLIENT matches @arth/engine canonical", () => {
    expect([...ACTIVE_STATUSES_CLIENT]).toEqual([...ACTIVE_STATUSES]);
  });

  it("COMPLETED_STATUSES_CLIENT matches @arth/engine canonical", () => {
    expect([...COMPLETED_STATUSES_CLIENT]).toEqual([...COMPLETED_STATUSES]);
  });
});
