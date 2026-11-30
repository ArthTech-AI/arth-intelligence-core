/**
 * The core stubs of `@arth/ee-slots` (lib/ee-slots/core.tsx), imported by path so
 * this runs in both editions. The core contract: loopback-only (always open), no
 * cloud runs, no ee views.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as core from "../ee-slots/core";
import type { NextRequest } from "next/server";

describe("core ee-slots stubs", () => {
  it("EDITION is core with no marker", () => {
    expect(core.EDITION).toEqual({ edition: "core", marker: null });
  });

  const REQ = () => new Request("http://x/api/admin/export") as unknown as NextRequest;
  const KEYS = ["ARTH_ADMIN_TOKEN", "AUTH_JWT_SECRET", "AUTH_JWT_AUDIENCE", "AUTH_PRINCIPALS_JSON", "AUTH_ENABLED", "DEPLOYMENT", "ARTH_CLOUD_RUNS_ENABLED"];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => KEYS.forEach((k) => { saved[k] = process.env[k]; delete process.env[k]; }));
  afterEach(() => KEYS.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }));

  it("checkAdminAuth is open only when no team key is configured", async () => {
    expect(await core.checkAdminAuth(REQ())).toBe(true);
  });

  it.each([
    ["ARTH_ADMIN_TOKEN", "secret"],
    ["AUTH_JWT_SECRET", "secret"],
    ["AUTH_ENABLED", "true"],
  ])("checkAdminAuth denies (fail secure) when %s is set", async (k, v) => {
    process.env[k] = v;
    expect(await core.checkAdminAuth(REQ())).toBe(false);
  });

  it("phaseLabel is the identity", () => {
    expect(core.phaseLabel("scan")).toBe("scan");
    expect(core.phaseLabel("anything")).toBe("anything");
  });

  it("cloudRunsEnabled is false", () => {
    expect(core.cloudRunsEnabled()).toBe(false);
  });

  it("the ee view slots are null", () => {
    expect(core.CloudRunView).toBeNull();
    expect(core.RunsListCloudEntry).toBeNull();
  });
});
