/**
 * run-tokens.test.ts
 *
 * Asserts that every union member has an entry in each map.
 * If a new status is added to a union without updating the maps,
 * these tests will fail and catch the drift immediately.
 */
import { describe, it, expect } from "vitest";
import {
  RUN_STATUS_COLOR,
  PHASE_STATUS_COLOR,
  NARRATION_DENSITY,
  NARRATION_ACCENT,
  PHASE_DISPLAY_LABEL,
  type RunStatus,
  type RunPhaseStatus,
  type NarrationKind,
  type DbPhase,
} from "../run-tokens";

// ─── Exhaustive member lists (single source of truth for test coverage) ───────

const ALL_RUN_STATUSES: RunStatus[] = [
  "queued",
  "planning",
  "running",
  "paused",
  "awaiting_user",
  "awaiting_gate",
  "completed",
  "failed",
  "cancelled",
];

const ALL_PHASE_STATUSES: RunPhaseStatus[] = [
  "pending",
  "running",
  "awaiting_gate",
  "awaiting_input",
  "completed",
  "failed",
  "skipped",
];

const ALL_NARRATION_KINDS: NarrationKind[] = [
  "mode_line",
  "ladder",
  "escalation",
  "narrator",
  "system",
  "error",
  "inject_ack",
  "auxiliary",
];

const ALL_DB_PHASES: DbPhase[] = [
  "planning",
  "implement",
  "qa",
  "review_pr",
  "ship",
];

// ─── RUN_STATUS_COLOR ─────────────────────────────────────────────────────────

describe("RUN_STATUS_COLOR", () => {
  it("has an entry for every RunStatus member", () => {
    for (const status of ALL_RUN_STATUSES) {
      expect(
        RUN_STATUS_COLOR[status],
        `Missing RUN_STATUS_COLOR entry for "${status}"`
      ).toBeDefined();
    }
  });

  it("every token has fg, bg, border, and dot fields", () => {
    for (const status of ALL_RUN_STATUSES) {
      const token = RUN_STATUS_COLOR[status];
      expect(token.fg, `${status}.fg`).toBeTypeOf("string");
      expect(token.bg, `${status}.bg`).toBeTypeOf("string");
      expect(token.border, `${status}.border`).toBeTypeOf("string");
      expect(token.dot, `${status}.dot`).toBeTypeOf("string");
    }
  });

  it("fg tokens are Tailwind text-* classes", () => {
    for (const status of ALL_RUN_STATUSES) {
      expect(
        RUN_STATUS_COLOR[status].fg,
        `${status}.fg should start with "text-"`
      ).toMatch(/^text-/);
    }
  });

  it("animate-pulse dot only on live/blocking statuses", () => {
    const pulsing: RunStatus[] = ["running", "awaiting_user", "awaiting_gate"];
    const nonPulsing: RunStatus[] = ALL_RUN_STATUSES.filter(
      (s) => !pulsing.includes(s)
    );
    for (const status of pulsing) {
      expect(
        RUN_STATUS_COLOR[status].dot,
        `${status} should have animate-pulse`
      ).toContain("animate-pulse");
    }
    for (const status of nonPulsing) {
      expect(
        RUN_STATUS_COLOR[status].dot,
        `${status} should NOT have animate-pulse`
      ).not.toContain("animate-pulse");
    }
  });
});

// ─── PHASE_STATUS_COLOR ───────────────────────────────────────────────────────

describe("PHASE_STATUS_COLOR", () => {
  it("has an entry for every RunPhaseStatus member", () => {
    for (const status of ALL_PHASE_STATUSES) {
      expect(
        PHASE_STATUS_COLOR[status],
        `Missing PHASE_STATUS_COLOR entry for "${status}"`
      ).toBeDefined();
    }
  });

  it("every token has fg, bg, border, and dot fields", () => {
    for (const status of ALL_PHASE_STATUSES) {
      const token = PHASE_STATUS_COLOR[status];
      expect(token.fg, `${status}.fg`).toBeTypeOf("string");
      expect(token.bg, `${status}.bg`).toBeTypeOf("string");
      expect(token.border, `${status}.border`).toBeTypeOf("string");
      expect(token.dot, `${status}.dot`).toBeTypeOf("string");
    }
  });
});

// ─── NARRATION_DENSITY ────────────────────────────────────────────────────────

describe("NARRATION_DENSITY", () => {
  it("has an entry for every NarrationKind member", () => {
    for (const kind of ALL_NARRATION_KINDS) {
      expect(
        NARRATION_DENSITY[kind],
        `Missing NARRATION_DENSITY entry for "${kind}"`
      ).toBeDefined();
    }
  });

  it("every entry is either 'log' or 'card'", () => {
    for (const kind of ALL_NARRATION_KINDS) {
      expect(["log", "card"]).toContain(NARRATION_DENSITY[kind]);
    }
  });

  it("card-density kinds are ladder, escalation, error, auxiliary", () => {
    const cardKinds: NarrationKind[] = ["ladder", "escalation", "error", "auxiliary"];
    const logKinds: NarrationKind[] = ALL_NARRATION_KINDS.filter(
      (k) => !cardKinds.includes(k)
    );
    for (const kind of cardKinds) {
      expect(NARRATION_DENSITY[kind], `${kind} should be card`).toBe("card");
    }
    for (const kind of logKinds) {
      expect(NARRATION_DENSITY[kind], `${kind} should be log`).toBe("log");
    }
  });

  it("narrator is log-density (historical feed variant, per DS-2)", () => {
    expect(NARRATION_DENSITY["narrator"]).toBe("log");
  });
});

// ─── NARRATION_ACCENT ─────────────────────────────────────────────────────────

describe("NARRATION_ACCENT", () => {
  it("has an entry for every NarrationKind member", () => {
    for (const kind of ALL_NARRATION_KINDS) {
      expect(
        NARRATION_ACCENT[kind],
        `Missing NARRATION_ACCENT entry for "${kind}"`
      ).toBeDefined();
    }
  });

  it("card-density kinds have a border-l-2 class", () => {
    const cardKinds: NarrationKind[] = ["ladder", "escalation", "error", "auxiliary"];
    for (const kind of cardKinds) {
      expect(
        NARRATION_ACCENT[kind],
        `${kind} should include border-l-2`
      ).toContain("border-l-2");
    }
  });

  it("log-density kinds (mode_line, system, narrator, inject_ack) have empty accent (DS-11: no border for log-density)", () => {
    // DS-11: ALL log-density kinds have no border — includes inject_ack
    const emptyAccentKinds: NarrationKind[] = ["mode_line", "system", "narrator", "inject_ack"];
    for (const kind of emptyAccentKinds) {
      expect(NARRATION_ACCENT[kind], `${kind} accent should be empty`).toBe("");
    }
  });

  it("inject_ack has no border accent (DS-11: log-density items have NO border)", () => {
    // DS-11: log-density kinds have no border. inject_ack is log-density → empty accent.
    expect(NARRATION_ACCENT["inject_ack"]).toBe("");
  });

  it("escalation uses amber accent", () => {
    expect(NARRATION_ACCENT["escalation"]).toContain("border-amber");
  });

  it("error uses red accent", () => {
    expect(NARRATION_ACCENT["error"]).toContain("border-red");
  });

  it("auxiliary uses purple accent", () => {
    expect(NARRATION_ACCENT["auxiliary"]).toContain("border-purple");
  });
});

// ─── PHASE_DISPLAY_LABEL ──────────────────────────────────────────────────────

describe("PHASE_DISPLAY_LABEL", () => {
  it("has an entry for every DbPhase member", () => {
    for (const phase of ALL_DB_PHASES) {
      expect(
        PHASE_DISPLAY_LABEL[phase],
        `Missing PHASE_DISPLAY_LABEL entry for "${phase}"`
      ).toBeDefined();
    }
  });

  it("every label is a non-empty string", () => {
    for (const phase of ALL_DB_PHASES) {
      const label = PHASE_DISPLAY_LABEL[phase];
      expect(label).toBeTypeOf("string");
      expect(label.length, `${phase} label should be non-empty`).toBeGreaterThan(0);
    }
  });

  it("maps DB names to DAG-style display labels per DS-10", () => {
    // Explicit spot-checks matching the plan's spec
    expect(PHASE_DISPLAY_LABEL["planning"]).toBe("Plan");
    expect(PHASE_DISPLAY_LABEL["implement"]).toBe("Build");
    expect(PHASE_DISPLAY_LABEL["qa"]).toBe("Test");
    expect(PHASE_DISPLAY_LABEL["review_pr"]).toBe("Review");
    expect(PHASE_DISPLAY_LABEL["ship"]).toBe("Ship");
  });
});
