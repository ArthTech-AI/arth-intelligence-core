import { describe, it, expect } from "vitest";
import { CLOUD_RUN_KINDS, cloudKindOf, isCloudRun, isCloudRunKind } from "../runs/run-kind.js";

describe("run-kind discriminator", () => {
  it("lists the two cloud kinds", () => {
    expect([...CLOUD_RUN_KINDS]).toEqual(["cloud-calibrate", "cloud-planning"]);
  });

  it.each([
    ["cloud-calibrate", true],
    ["cloud-planning", true],
    ["calibrate", false],
    ["", false],
    [null, false],
    [undefined, false],
    [42, false],
  ])("isCloudRunKind(%j) = %s", (v, expected) => {
    expect(isCloudRunKind(v)).toBe(expected);
  });

  it("cloudKindOf reads options.kind or returns null", () => {
    expect(cloudKindOf({ kind: "cloud-planning" })).toBe("cloud-planning");
    expect(cloudKindOf({ kind: "other" })).toBeNull();
    expect(cloudKindOf({})).toBeNull();
    expect(cloudKindOf(null)).toBeNull();
    expect(cloudKindOf(undefined)).toBeNull();
  });

  it("isCloudRun mirrors cloudKindOf", () => {
    expect(isCloudRun({ kind: "cloud-calibrate" })).toBe(true);
    expect(isCloudRun({ kind: "x" })).toBe(false);
    expect(isCloudRun(null)).toBe(false);
  });
});
