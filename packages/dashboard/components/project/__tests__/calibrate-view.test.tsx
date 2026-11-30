/**
 * calibrate-view.test.tsx — Tests for CalibrateView (Add 1).
 *
 * - Empty state when no calibration data
 * - Renders section cards for each calibration file
 * - Copy command button present
 */

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { CalibrateView } from "../calibrate-view";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  // Mock clipboard API
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
    writable: true,
    configurable: true,
  });
});

describe("CalibrateView", () => {
  it("renders empty state when calibration is empty", () => {
    render(<CalibrateView calibration={{}} />);
    expect(screen.getByTestId("calibrate-empty-state")).toBeTruthy();
    expect(
      screen.getByText(/This project hasn't been calibrated yet/i)
    ).toBeTruthy();
  });

  it("empty state shows /calibrate command copy", () => {
    render(<CalibrateView calibration={{}} />);
    expect(screen.getByTestId("btn-copy-calibrate")).toBeTruthy();
  });

  it("renders calibrate-view when profile is present", () => {
    render(
      <CalibrateView
        calibration={{ profile: "# My Project\n\nFramework: Next.js" }}
      />
    );
    expect(screen.getByTestId("calibrate-view")).toBeTruthy();
    expect(screen.queryByTestId("calibrate-empty-state")).toBeNull();
  });

  it("renders Project Profile section when profile is present", () => {
    render(
      <CalibrateView
        calibration={{ profile: "# My Project\n\nFramework: Next.js" }}
      />
    );
    expect(screen.getByTestId("calibrate-section-project-profile")).toBeTruthy();
  });

  it("renders Conventions section when conventions are present", () => {
    render(
      <CalibrateView
        calibration={{ conventions: "- Always use TypeScript strict mode\n" }}
      />
    );
    expect(screen.getByTestId("calibrate-section-conventions")).toBeTruthy();
  });

  it("renders Patterns section when patterns are present", () => {
    render(<CalibrateView calibration={{ patterns: "## Component patterns" }} />);
    expect(screen.getByTestId("calibrate-section-patterns")).toBeTruthy();
  });

  it("renders Domain section when domain is present", () => {
    render(<CalibrateView calibration={{ domain: "# Domain rules" }} />);
    expect(screen.getByTestId("calibrate-section-domain")).toBeTruthy();
  });

  it("renders Vocabulary section when vocabulary is present", () => {
    render(<CalibrateView calibration={{ vocabulary: "run: orchestrator run" }} />);
    expect(screen.getByTestId("calibrate-section-vocabulary")).toBeTruthy();
  });

  it("does not render missing sections", () => {
    render(
      <CalibrateView
        calibration={{ profile: "# profile" }}
      />
    );
    expect(screen.queryByTestId("calibrate-section-conventions")).toBeNull();
    expect(screen.queryByTestId("calibrate-section-patterns")).toBeNull();
  });

  it("copy button copies /calibrate to clipboard", async () => {
    render(<CalibrateView calibration={{}} />);
    const btn = screen.getByTestId("btn-copy-calibrate");
    fireEvent.click(btn);
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith("/calibrate")
    );
  });

  it("copy button shows 'Copied!' after click", async () => {
    render(<CalibrateView calibration={{}} />);
    const btn = screen.getByTestId("btn-copy-calibrate");
    fireEvent.click(btn);
    await waitFor(() => expect(screen.getByText("Copied!")).toBeTruthy());
  });

  it("shows all calibration sections when all data present", () => {
    render(
      <CalibrateView
        calibration={{
          profile: "profile content",
          conventions: "conventions content",
          patterns: "patterns content",
          domain: "domain content",
          vocabulary: "vocabulary content",
        }}
      />
    );
    expect(screen.getByTestId("calibrate-section-project-profile")).toBeTruthy();
    expect(screen.getByTestId("calibrate-section-conventions")).toBeTruthy();
    expect(screen.getByTestId("calibrate-section-patterns")).toBeTruthy();
    expect(screen.getByTestId("calibrate-section-domain")).toBeTruthy();
    expect(screen.getByTestId("calibrate-section-vocabulary")).toBeTruthy();
  });
});
