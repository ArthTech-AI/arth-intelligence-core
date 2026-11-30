/**
 * Core edition: callers do not pass `showDigest`, so the findings view must not
 * render the digest panel (its /api/cloud-runs/:id/digest endpoint is a team route).
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import type { PlanningFindings } from "@arth/shared";

vi.mock("@/components/cloud/knowledge-digest", () => ({
  KnowledgeDigest: () => <div data-testid="digest" />,
}));
vi.mock("@/components/cloud/knowledge-graph-canvas", () => ({
  KnowledgeGraphCanvas: () => <div data-testid="graph" />,
}));

const { CloudFindingsView } = await import("../findings-view");

afterEach(cleanup);

const planning: PlanningFindings = {
  kind: "cloud-planning",
  feature: "Widget export",
  feasibility: "GREEN",
  sections: [{ id: "prd", title: "PRD summary", markdown: "Export widgets." }],
  designHtml: null,
};

describe("CloudFindingsView in core", () => {
  it("renders no digest panel and makes no digest fetch", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    render(<CloudFindingsView doc={planning} runId="run-1" />);
    expect(screen.getByText("PRD summary")).toBeTruthy();
    expect(screen.queryByTestId("digest")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
