import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { ErrorsInFlowPill } from "../errors-in-flow-pill";

describe("ErrorsInFlowPill", () => {
  it("renders nothing when errorCount is 0", () => {
    const { container } = render(<ErrorsInFlowPill errorCount={0} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders nothing when errorCount is negative", () => {
    const { container } = render(<ErrorsInFlowPill errorCount={-1} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders '1 error during flow' for errorCount=1", () => {
    render(<ErrorsInFlowPill errorCount={1} />);
    const pill = screen.getByTestId("errors-in-flow-pill");
    expect(pill).toBeInTheDocument();
    expect(pill).toHaveTextContent("1 error during flow");
  });

  it("renders '5 errors during flow' for errorCount=5", () => {
    render(<ErrorsInFlowPill errorCount={5} />);
    const pill = screen.getByTestId("errors-in-flow-pill");
    expect(pill).toBeInTheDocument();
    expect(pill).toHaveTextContent("5 errors during flow");
  });

  it("uses singular form for 1 error", () => {
    render(<ErrorsInFlowPill errorCount={1} />);
    const pill = screen.getByTestId("errors-in-flow-pill");
    // Must be "error" not "errors"
    expect(pill.textContent).toContain("1 error during flow");
    expect(pill.textContent).not.toContain("1 errors");
  });

  it("uses plural form for 2+ errors", () => {
    render(<ErrorsInFlowPill errorCount={2} />);
    const pill = screen.getByTestId("errors-in-flow-pill");
    expect(pill.textContent).toContain("2 errors during flow");
  });
});
