/**
 * Tests for OnboardingEmpty component.
 *
 * Validates that the fresh-install empty state renders correctly:
 *  - Welcome heading present
 *  - Instructional copy mentions Claude Code / OTel
 *  - CTA link points to /otel-setup
 *  - OTEL_EXPORTER endpoint hint is shown
 */

import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { OnboardingEmpty } from "../onboarding-empty";

describe("OnboardingEmpty", () => {
  it("renders the welcome heading", () => {
    render(<OnboardingEmpty />);
    expect(screen.getByText(/Welcome to Arth Intelligence/i)).toBeTruthy();
  });

  it("renders instructional copy mentioning Claude Code", () => {
    render(<OnboardingEmpty />);
    expect(screen.getByText(/Connect your first Claude Code/i)).toBeTruthy();
  });

  it("renders a CTA link pointing to /otel-setup", () => {
    render(<OnboardingEmpty />);
    const link = screen.getByRole("link", { name: /set up otel/i });
    expect(link).toBeTruthy();
    expect(link.getAttribute("href")).toBe("/otel-setup");
  });

  it("renders the OTEL_EXPORTER_OTLP_ENDPOINT env var hint", () => {
    render(<OnboardingEmpty />);
    expect(screen.getByText(/OTEL_EXPORTER_OTLP_ENDPOINT/)).toBeTruthy();
  });

  it("shows the localhost:4319 endpoint", () => {
    render(<OnboardingEmpty />);
    expect(screen.getByText(/localhost:4319/)).toBeTruthy();
  });
});
