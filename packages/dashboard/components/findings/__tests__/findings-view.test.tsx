/**
 * findings-view — vitest jsdom render tests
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

const { CloudFindingsView, CloudFindingsViewSkeleton, CloudFindingsError } =
  await import("../findings-view");

afterEach(cleanup);

const planning: PlanningFindings = {
  kind: "cloud-planning",
  feature: "Widget export",
  feasibility: "GREEN",
  sections: [{ id: "prd", title: "PRD summary", markdown: "Export widgets." }],
  designHtml: null,
};

describe("CloudFindingsView", () => {
  it("renders a planning doc with feature, feasibility and sections", () => {
    render(<CloudFindingsView doc={planning} runId="run-1" showDigest />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Widget export");
    expect(screen.getByText("Feasibility: GREEN")).toBeTruthy();
    expect(screen.getByText("PRD summary")).toBeTruthy();
    expect(screen.getByTestId("digest")).toBeTruthy(); // team passes showDigest
  });

  it("embeds the design spec in a sandboxed iframe when present", () => {
    render(
      <CloudFindingsView doc={{ ...planning, designHtml: "<p>x</p>" }} runId="run-1" />,
    );
    const frame = screen.getByTitle("Design spec");
    expect(frame.getAttribute("sandbox")).toBe("");
  });
});

describe("CloudFindingsViewSkeleton / CloudFindingsError", () => {
  it("renders the skeleton", () => {
    const { container } = render(<CloudFindingsViewSkeleton />);
    expect(container.firstChild).toBeTruthy();
  });

  it("renders the error with a default and a custom message", () => {
    const { rerender } = render(<CloudFindingsError />);
    expect(screen.getByText("Could not load findings")).toBeTruthy();
    expect(screen.getByText(/error occurred while fetching/)).toBeTruthy();
    rerender(<CloudFindingsError message="boom" />);
    expect(screen.getByText("boom")).toBeTruthy();
  });
});
