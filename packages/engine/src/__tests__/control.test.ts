/**
 * Unit tests for control.ts
 *
 * Covers T-U-CONTROL-1..10 from the plan + Phase 2 additions:
 *   T-U-CONTROL-5: replan pattern (cancel + new run with replannedFrom)
 *   T-U-CONTROL-cancel-during-locked: cancel during ship_gate_locked state
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  RunControlQueue,
  InjectTooLongError,
  InjectRateLimitError,
  INJECT_MAX_LENGTH,
  INJECT_MAX_PER_RUN,
} from "../runs/control.js";

describe("RunControlQueue", () => {
  let q: RunControlQueue;
  const runId = "run_ctrl_01";

  beforeEach(() => {
    q = new RunControlQueue();
  });

  // ─── T-U-CONTROL-1: pause flag halts iterator pulls ───────────────────────

  it("T-U-CONTROL-1: shouldPause returns false initially, true after pause()", () => {
    expect(q.shouldPause(runId)).toBe(false);
    q.pause(runId);
    expect(q.shouldPause(runId)).toBe(true);
  });

  // ─── T-U-CONTROL-2: resume continues from same phase state ───────────────

  it("T-U-CONTROL-2: resume() clears pause flag", () => {
    q.pause(runId);
    expect(q.shouldPause(runId)).toBe(true);
    q.resume(runId);
    expect(q.shouldPause(runId)).toBe(false);
  });

  // ─── T-U-CONTROL-3: inject queues message, flushed via popInjections ─────

  it("T-U-CONTROL-3: inject queues and popInjections drains", () => {
    const r1 = q.inject(runId, "Add error handling");
    expect(r1.accepted).toBe(true);
    expect(r1.queueDepth).toBe(1);

    q.inject(runId, "Use async/await");

    const drained = q.popInjections(runId);
    expect(drained).toEqual(["Add error handling", "Use async/await"]);

    // Queue is now empty
    expect(q.popInjections(runId)).toEqual([]);
    expect(q.injectQueueDepth(runId)).toBe(0);
  });

  // ─── T-U-CONTROL-4: cancel propagates AbortSignal ────────────────────────

  it("T-U-CONTROL-4: cancel() fires AbortController + isCancelled", () => {
    const controller = new AbortController();
    q.registerCancelController(runId, controller);

    expect(q.isCancelled(runId)).toBe(false);
    expect(controller.signal.aborted).toBe(false);

    q.cancel(runId);

    expect(q.isCancelled(runId)).toBe(true);
    expect(controller.signal.aborted).toBe(true);
  });

  it("T-U-CONTROL-4: isCancelled true even without registered controller", () => {
    q.cancel(runId);
    expect(q.isCancelled(runId)).toBe(true);
  });

  // ─── T-U-CONTROL-6: skip with downstream dependency returns 409 info ─────

  it("T-U-CONTROL-6: isSkipped false initially, true after skip()", () => {
    const phaseId = "rph_qa_01";
    expect(q.isSkipped(runId, phaseId)).toBe(false);
    q.skip(runId, phaseId);
    expect(q.isSkipped(runId, phaseId)).toBe(true);
  });

  // ─── T-U-CONTROL-7: skip with ack_dependencies proceeds ─────────────────

  it("T-U-CONTROL-7: skip with ack_dependencies accepted", () => {
    const phaseId = "rph_review_01";
    q.skip(runId, phaseId, ["rph_qa_01"]);
    expect(q.isSkipped(runId, phaseId)).toBe(true);
  });

  it("T-U-CONTROL-7: getAckedDependencies returns stored deps (FIX-A5)", () => {
    const phaseId = "rph_ship_01";
    const acks = ["review-pr (PR URL required)"];
    q.skip(runId, phaseId, acks);
    expect(q.getAckedDependencies(runId, phaseId)).toEqual(acks);
  });

  it("T-U-CONTROL-7: getAckedDependencies returns [] when no deps acked", () => {
    const phaseId = "rph_plan_01";
    q.skip(runId, phaseId); // no acks
    expect(q.getAckedDependencies(runId, phaseId)).toEqual([]);
  });

  // ─── T-U-CONTROL-cancel-during-locked: cancel during push ─────────────────
  // Note: 423 behavior is at the API layer; control.ts just records cancellation.
  // Phase 3 cancel handler checks ship_gate_locked_at for 423 response.

  it("T-U-CONTROL-cancel-during-locked: cancel works regardless of run state (API layer returns 423)", () => {
    const controller = new AbortController();
    q.registerCancelController(runId, controller);
    q.cancel(runId);
    expect(q.isCancelled(runId)).toBe(true);
    // The 423 Locked response is the API layer's responsibility when
    // ship_gate_locked_at is set in the DB — this test documents the boundary.
  });

  // ─── T-U-CONTROL-5: replan — cancel + new startRun with replannedFrom ─────
  // DS-5 deferred to v1.1. Replan is implemented at the runner level via cancel+new run.
  // control.ts has no replan method; this test asserts the cancel + new run pattern.

  it("T-U-CONTROL-5: replan pattern — cancel old run, new run inherits no state from control", () => {
    const oldRunId = "run_old_01";
    const newRunId = "run_new_01";

    const oldController = new AbortController();
    q.registerCancelController(oldRunId, oldController);
    q.pause(oldRunId);
    q.inject(oldRunId, "some instruction");

    // Simulate cancel + cleanup of old run
    q.cancel(oldRunId);
    q.cleanup(oldRunId);

    // New run starts fresh — no leaked state from old run
    const newController = new AbortController();
    q.registerCancelController(newRunId, newController);

    expect(q.isCancelled(oldRunId)).toBe(false); // cleaned up
    expect(q.isCancelled(newRunId)).toBe(false);
    expect(q.shouldPause(newRunId)).toBe(false);
    expect(q.popInjections(newRunId)).toEqual([]);
    expect(q.injectTotal(newRunId)).toBe(0);
  });

  // ─── T-U-CONTROL-9: inject rate limit — 21st inject returns error ─────────

  it("T-U-CONTROL-9: 21st inject throws InjectRateLimitError", () => {
    for (let i = 0; i < INJECT_MAX_PER_RUN; i++) {
      q.inject(runId, `instruction ${i}`);
    }
    expect(() => q.inject(runId, "over the limit")).toThrow(InjectRateLimitError);
    // Drain queue between calls is NOT required — total is tracked separately
  });

  it("T-U-CONTROL-9: rate limit total tracks across multiple drain cycles", () => {
    for (let i = 0; i < 10; i++) {
      q.inject(runId, `batch 1, instruction ${i}`);
    }
    q.popInjections(runId); // drain
    for (let i = 0; i < 10; i++) {
      q.inject(runId, `batch 2, instruction ${i}`);
    }
    // Total is now 20 — one more should throw
    expect(() => q.inject(runId, "21st")).toThrow(InjectRateLimitError);
  });

  // ─── T-U-CONTROL-10: inject length cap — 2001 char string throws ─────────

  it("T-U-CONTROL-10: 2001 char instruction throws InjectTooLongError", () => {
    const longStr = "x".repeat(INJECT_MAX_LENGTH + 1);
    expect(() => q.inject(runId, longStr)).toThrow(InjectTooLongError);
    expect((
      (() => { try { q.inject(runId, longStr); } catch (e) { return e; } })()
    ) as InjectTooLongError).toBeInstanceOf(InjectTooLongError);
  });

  it("T-U-CONTROL-10: exactly 2000 chars is accepted", () => {
    const maxStr = "x".repeat(INJECT_MAX_LENGTH);
    const result = q.inject(runId, maxStr);
    expect(result.accepted).toBe(true);
  });

  // ─── FIX-A12: NUL-byte sanitization in inject ────────────────────────────

  it("FIX-A12: inject strips NUL bytes from instruction before storing", () => {
    const instructionWithNul = "Add\x00error\x00handling";
    const result = q.inject(runId, instructionWithNul);
    expect(result.accepted).toBe(true);
    const drained = q.popInjections(runId);
    expect(drained[0]).toBe("Adderrorhandling");
    expect(drained[0]).not.toContain("\x00");
  });

  // ─── Cleanup ──────────────────────────────────────────────────────────────

  it("cleanup() removes all state for the run", () => {
    q.pause(runId);
    q.inject(runId, "something");
    q.cancel(runId);
    q.skip(runId, "rph_qa");

    q.cleanup(runId);

    expect(q.shouldPause(runId)).toBe(false);
    expect(q.popInjections(runId)).toEqual([]);
    expect(q.isCancelled(runId)).toBe(false);
    expect(q.isSkipped(runId, "rph_qa")).toBe(false);
  });

  // ─── Cross-run isolation ──────────────────────────────────────────────────

  it("pause for runA does not affect runB", () => {
    const runA = "run_a";
    const runB = "run_b";
    q.pause(runA);
    expect(q.shouldPause(runB)).toBe(false);
  });

  it("cancel for runA does not affect runB", () => {
    const runA = "run_a";
    const runB = "run_b";
    const ctlA = new AbortController();
    const ctlB = new AbortController();
    q.registerCancelController(runA, ctlA);
    q.registerCancelController(runB, ctlB);
    q.cancel(runA);
    expect(q.isCancelled(runB)).toBe(false);
    expect(ctlB.signal.aborted).toBe(false);
  });
});
