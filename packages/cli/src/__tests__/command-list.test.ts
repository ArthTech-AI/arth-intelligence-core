/**
 * The open CLI's command list (ee-seams Phase 2c, A2.5). `cloud-setup` is a
 * team-only command: it lives in the separate team CLI bundle
 * (ee/packages/cloud/src/cli) and is never registered by the open program.
 */
import { describe, it, expect } from "vitest";
import { createProgram } from "../program.js";

describe("open CLI command list", () => {
  it("matches the snapshot and has no cloud-setup", () => {
    const names = createProgram().commands.map((c) => c.name());
    expect(names).toEqual([
      "start",
      "stop",
      "restart",
      "add",
      "remove",
      "status",
      "config",
      "record",
      "run",
      "cleanup",
      "setup",
      "otel-setup",
      "summary",
      "segments",
      "segments:backfill",
      "tag",
      "logs",
      "cost-report",
      "timeline",
    ]);
    expect(names).not.toContain("cloud-setup");
  });
});
