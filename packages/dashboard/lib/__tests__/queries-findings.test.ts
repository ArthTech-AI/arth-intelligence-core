/**
 * queries-findings — mocked-DB tests
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const getByRun = vi.fn();
const execute = vi.fn();

vi.mock("@/lib/runs-runtime", () => ({
  getFindingsRepo: () => ({ getByRun }),
  getEngineDb: () => ({ execute }),
}));

const { getCloudFindings, getFeasibilityByRun } = await import("../queries-findings");

beforeEach(() => {
  getByRun.mockReset();
  execute.mockReset();
});

describe("getCloudFindings", () => {
  it("returns the parsed doc", async () => {
    getByRun.mockResolvedValue({ parsed: { kind: "cloud-planning" } });
    expect(await getCloudFindings("r1")).toEqual({ kind: "cloud-planning" });
  });

  it("returns null when no row exists", async () => {
    getByRun.mockResolvedValue(null);
    expect(await getCloudFindings("r1")).toBeNull();
  });
});

describe("getFeasibilityByRun", () => {
  it("short-circuits on empty input without querying", async () => {
    const out = await getFeasibilityByRun([]);
    expect(out.size).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("maps rows by run id, normalising missing fields to null", async () => {
    execute.mockResolvedValue([
      { run_id: "a", kind: "cloud-planning", feasibility: "GREEN" },
      { run_id: "b", kind: null, feasibility: null },
    ]);
    const out = await getFeasibilityByRun(["a", "b"]);
    expect(out.get("a")).toEqual({ kind: "cloud-planning", feasibility: "GREEN" });
    expect(out.get("b")).toEqual({ kind: null, feasibility: null });
  });
});
