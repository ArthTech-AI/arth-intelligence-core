/**
 * Functional tests for inferPhase — the DAG phase-rail mapping. Guards #157
 * (calibrate → Discover, not Plan) and the rest of the family routing so a future
 * edit can't silently move a skill into the wrong phase column.
 */
import { describe, it, expect } from "vitest";
import { inferPhase } from "../phase-map";

describe("inferPhase — Discover phase (#157)", () => {
  it("maps calibrate to discover (was plan)", () => {
    expect(inferPhase("calibrate")).toBe("discover");
    expect(inferPhase("prime:calibrate")).toBe("discover");
  });

  it("maps the discovery/onboarding family to discover", () => {
    expect(inferPhase("discovery")).toBe("discover");
    expect(inferPhase("client-discovery")).toBe("discover");
    expect(inferPhase("onboard")).toBe("discover");
    expect(inferPhase("welcome")).toBe("discover");
    expect(inferPhase("wizard")).toBe("discover");
  });

  it("does NOT pull planning/architecture into discover — they stay plan", () => {
    expect(inferPhase("planning")).toBe("plan");
    expect(inferPhase("solution-architect")).toBe("plan");
    expect(inferPhase("strategist")).toBe("plan");
  });
});

describe("inferPhase — other families unchanged (no leakage across phases)", () => {
  it("build family", () => {
    expect(inferPhase("implement")).toBe("build");
    expect(inferPhase("fix")).toBe("build");
    expect(inferPhase("deploy")).toBe("build");
  });
  it("test family (more specific than build)", () => {
    expect(inferPhase("qa")).toBe("test");
    expect(inferPhase("ci-fix")).toBe("test"); // must hit test, not build's "fix"
    expect(inferPhase("tech-debt")).toBe("test");
  });
  it("review family", () => {
    expect(inferPhase("code-review")).toBe("review");
    expect(inferPhase("critique")).toBe("review");
  });
  it("unknown/3rd-party names stay other — honest, no guessing", () => {
    expect(inferPhase("gstack:thing")).toBe("other");
    expect(inferPhase("totally-unknown")).toBe("other");
  });
});
