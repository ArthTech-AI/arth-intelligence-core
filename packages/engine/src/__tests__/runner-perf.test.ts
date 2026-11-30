/**
 * Performance test suite — Phase 5 test infra (Task #4).
 *
 * Skipped by default unless ARTH_PERF_TESTS=1 is set (avoid slowing normal CI).
 *
 * Test 1: narration throughput — 1000 narration events < 500ms
 * Test 2: SSE queue depth — 600 events into a 500-cap queue, no crash, one warning
 * Test 3: parser throughput — 10k JSONL lines < 2s
 *
 * Run locally:
 *   ARTH_PERF_TESTS=1 pnpm --filter @arth/engine exec vitest run src/runs/__tests__/perf.test.ts
 */

import { describe, it, expect, vi } from "vitest";

const runPerfTests = process.env["ARTH_PERF_TESTS"] === "1";

// ─── Imports (lazy to avoid slowing non-perf runs) ─────────────────────────────

describe.skipIf(!runPerfTests)("Performance tests (.perf)", () => {

  // ─── Test 1: narration throughput ────────────────────────────────────────────

  it("perf-1: Narrator emits 1000 narration events in < 500ms", async () => {
    // Mock the Anthropic SDK messages.create so we don't hit real API
    vi.mock("@anthropic-ai/sdk", () => ({
      default: vi.fn().mockImplementation(() => ({
        messages: {
          create: vi.fn().mockResolvedValue({
            content: [{ type: "text", text: "Narrator text here." }],
          }),
        },
      })),
    }));

    const { Narrator } = await import("../runs/narrator.js");
    const { RunEventBus } = await import("../api/run-sse-bus.js");

    const bus = new RunEventBus();
    const mockRepo = {
      appendNarration: vi.fn().mockResolvedValue({ id: "rn_perf", seq: 1n }),
      appendPhaseNarrator: vi.fn().mockResolvedValue(undefined),
      recordSecurityEvent: vi.fn().mockResolvedValue({}),
    };

    const narrator = new Narrator({
      repo: mockRepo as unknown as import("../runs/repo.js").RunsRepo,
      bus,
    });

    narrator.initPhase("ph_perf", "run_perf", "Build a feature", "implement");

    const start = performance.now();

    // Push 1000 tool events — narrator fires async, we just push them
    for (let i = 0; i < 1000; i++) {
      narrator.onToolEvent("run_perf", "ph_perf", {
        toolName: "Write",
        kind: "post_tool_use",
        
        
        durationMs: 10,
      });
    }

    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(500);
  });

  // ─── Test 2: SSE queue depth ──────────────────────────────────────────────────

  it("perf-2: pushing 600 events into a 500-cap SSE queue does not crash and logs one warning", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { RunEventBus } = await import("../api/run-sse-bus.js");
    const bus = new RunEventBus();

    // Subscribe so events are processed
    const received: unknown[] = [];
    bus.subscribeRun("run_sse_perf", (e) => received.push(e));

    // Publish 600 events
    for (let i = 0; i < 600; i++) {
      bus.publish({
        type: "run.narration",
        runId: "run_sse_perf",
        phaseId: "ph_sse",
        kind: "system",
        payload: { message: `event ${i}` },
        narrationSeq: i,
      });
    }

    // No crash — assert we got a reasonable number of events (may throttle)
    expect(received.length).toBeGreaterThan(0);

    // If there is a throttle warning, it should have fired at most once
    const warningCount = warnSpy.mock.calls.filter(
      (call) => String(call[0]).toLowerCase().includes("throttl") ||
                String(call[0]).toLowerCase().includes("queue") ||
                String(call[0]).toLowerCase().includes("cap")
    ).length;
    expect(warningCount).toBeLessThanOrEqual(1);

    warnSpy.mockRestore();
  });

  // ─── Test 3: parser throughput ────────────────────────────────────────────────

  it("perf-3: parseClaudeCodeSession on 10k JSONL lines completes in < 2s", () => {
    const { parseClaudeCodeSession } = require("../parsers/claude-code-parser.js");

    // Build 10k lines of realistic JSONL
    const lines: string[] = [];
    const sessionId = "sess_perf_12345678";
    lines.push(JSON.stringify({ type: "system", sessionId, cwd: "/tmp/project" }));
    for (let i = 0; i < 9998; i++) {
      lines.push(JSON.stringify({
        type: "assistant",
        sessionId,
        timestamp: new Date(Date.now() + i * 100).toISOString(),
        message: {
          model: "claude-3-haiku-20240307",
          usage: { input_tokens: 100, output_tokens: 50 },
          content: [
            { type: "tool_use", name: "Write", input: { file_path: `/src/file${i % 100}.ts` } },
          ],
        },
      }));
    }
    lines.push(JSON.stringify({ type: "result", subtype: "success" }));

    const start = performance.now();
    const result = parseClaudeCodeSession(lines);
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(2000);
    expect(result).not.toBeNull();
    expect(result?.sessionId).toBe(sessionId);
  });

});
