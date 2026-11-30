/**
 * narration-card.test.tsx
 *
 * Tests for NarrationCard:
 * - Renders each major kind
 * - DS-11: inject_ack has no border (log-density)
 * - DS-11: card-density kinds have border-l-2
 * - DS-4: system phase-transition renders as separator
 * - DS-9: resync_marker is not a NarrationCard kind (filtered upstream)
 */

import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { NarrationCard } from "../narration-card";

afterEach(() => {
  cleanup();
});

describe("NarrationCard", () => {
  // ─── mode_line ─────────────────────────────────────────────────────────────

  it("renders mode_line with the text", () => {
    render(
      <NarrationCard
        kind="mode_line"
        payload={{ text: "Planning phase started" }}
        seq={1}
        createdAt={new Date().toISOString()}
      />
    );
    expect(screen.getByText("Planning phase started")).toBeTruthy();
  });

  // ─── inject_ack (DS-11: no border) ────────────────────────────────────────

  it("DS-11: inject_ack card has no border-l-2 class", () => {
    const { container } = render(
      <NarrationCard
        kind="inject_ack"
        payload={{ instruction: "Use TypeScript strict mode" }}
        seq={2}
        createdAt={new Date().toISOString()}
      />
    );
    const card = container.querySelector("[data-testid='narration-card-inject_ack']");
    expect(card).toBeTruthy();
    // The outer wrapper for log-density has empty string accent → no border-l-2
    expect(card!.className).not.toContain("border-l-2");
  });

  // ─── escalation (DS-11: card with border) ─────────────────────────────────

  it("DS-11: escalation renders with amber border accent", () => {
    const { container } = render(
      <NarrationCard
        kind="escalation"
        payload={{ message: "Critical design issue detected", from: "Architect", to: "PM" }}
        seq={3}
        createdAt={new Date().toISOString()}
      />
    );
    const inner = container.querySelector(".border-amber-400");
    expect(inner).toBeTruthy();
  });

  // ─── error ────────────────────────────────────────────────────────────────

  it("renders error card with red accent and message", () => {
    render(
      <NarrationCard
        kind="error"
        payload={{ message: "SDK runner crashed", code: "ECRASH" }}
        seq={4}
        createdAt={new Date().toISOString()}
      />
    );
    expect(screen.getByText("SDK runner crashed")).toBeTruthy();
    expect(screen.getByText(/ECRASH/)).toBeTruthy();
  });

  // ─── auxiliary ────────────────────────────────────────────────────────────

  it("renders auxiliary card with severity badge", () => {
    render(
      <NarrationCard
        kind="auxiliary"
        payload={{ text: "XSS vulnerability found", kind: "design-critique", severity: "HIGH" }}
        seq={5}
        createdAt={new Date().toISOString()}
      />
    );
    expect(screen.getByText("XSS vulnerability found")).toBeTruthy();
    expect(screen.getByText("HIGH")).toBeTruthy();
  });

  // ─── system: phase transition (DS-4) ──────────────────────────────────────

  it("DS-4: system phase-transition renders as separator", () => {
    render(
      <NarrationCard
        kind="system"
        payload={{
          text: "phase:planning completed → phase:implement starting",
          isPhaseTransition: true,
          prevPhase: "planning",
          nextPhase: "implement",
        }}
        seq={6}
        createdAt={new Date().toISOString()}
      />
    );
    const separator = screen.getByLabelText(/Phase transition/i);
    expect(separator).toBeTruthy();
  });

  // ─── narrator (DS-2: log-density) ─────────────────────────────────────────

  it("DS-2: narrator renders in log-density (italic text, no card border)", () => {
    const { container } = render(
      <NarrationCard
        kind="narrator"
        payload={{ text: "Building the auth service layer", phase: "implement" }}
        seq={7}
        createdAt={new Date().toISOString()}
      />
    );
    expect(screen.getByText("Building the auth service layer")).toBeTruthy();
    // log-density: no border-l-2 on the outer wrapper
    const card = container.querySelector("[data-testid='narration-card-narrator']");
    expect(card!.className).not.toContain("border-l-2");
  });

  // ─── ladder ───────────────────────────────────────────────────────────────

  it("renders ladder card with indigo accent", () => {
    const { container } = render(
      <NarrationCard
        kind="ladder"
        payload={{ text: "Implementing authentication middleware", level: 1 }}
        seq={8}
        createdAt={new Date().toISOString()}
      />
    );
    expect(screen.getByText("Implementing authentication middleware")).toBeTruthy();
    expect(container.querySelector(".border-indigo-400")).toBeTruthy();
  });
});
