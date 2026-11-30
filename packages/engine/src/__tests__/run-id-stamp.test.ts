/**
 * Unit tests for #80 — sessions.run_id stamping via <arth_run_id> prompt marker.
 *
 * Root cause: Options.env is NOT serialized into the JSONL stream.
 * Fix: sdk-adapter.ts prepends <arth_run_id>run_xxx</arth_run_id> to the prompt,
 *      which IS written into the JSONL's first user message. The parser extracts it.
 *
 * Tests:
 *  1. parseClaudeCodeSession extracts run_id from first user message marker
 *  2. parseClaudeCodeSession returns null runId when no marker present
 *  3. parseClaudeCodeSession ignores marker in non-first messages (first-wins)
 *  4. Marker regex rejects malformed / injected values
 *  5. Marker stripped from summary in scanner (via ARTH_RUN_ID_MARKER_RE)
 */

import { describe, it, expect } from "vitest";
import {
  parseClaudeCodeSession,
  ARTH_RUN_ID_MARKER_RE,
} from "../parsers/claude-code-parser.js";

// ─── JSONL line builders ──────────────────────────────────────────────────────

const SESSION_ID = "d8b21fb8-1582-4a2d-9552-5da2b856e2d7";
const RUN_ID = "run_2bb5b9d367144ec0900a";
const NOW = new Date().toISOString();

function systemLine(cwd = "/tmp/proj"): string {
  return JSON.stringify({
    type: "system",
    sessionId: SESSION_ID,
    cwd,
    timestamp: NOW,
  });
}

function userLine(text: string): string {
  return JSON.stringify({
    type: "user",
    sessionId: SESSION_ID,
    timestamp: NOW,
    message: {
      role: "user",
      content: [{ type: "text", text }],
    },
  });
}

function assistantLine(model = "claude-opus-4-7"): string {
  return JSON.stringify({
    type: "assistant",
    sessionId: SESSION_ID,
    timestamp: NOW,
    message: {
      role: "assistant",
      model,
      usage: { input_tokens: 100, output_tokens: 50 },
      content: [{ type: "text", text: "Done." }],
    },
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("run-id-stamp (#80)", () => {
  it("extracts run_id from <arth_run_id> marker in first user message", () => {
    const prompt = `<arth_run_id>${RUN_ID}</arth_run_id>\n/planning Build a feature`;
    const lines = [systemLine(), userLine(prompt), assistantLine()];
    const result = parseClaudeCodeSession(lines);
    expect(result).not.toBeNull();
    expect(result?.runId).toBe(RUN_ID);
  });

  it("returns null runId when no marker is present (terminal session)", () => {
    const lines = [systemLine(), userLine("/planning Build a feature"), assistantLine()];
    const result = parseClaudeCodeSession(lines);
    expect(result).not.toBeNull();
    expect(result?.runId).toBeNull();
  });

  it("uses first occurrence (first-wins) even if later messages have markers", () => {
    const linesWithTwoMarkers = [
      systemLine(),
      userLine(`<arth_run_id>${RUN_ID}</arth_run_id>\n/planning first`),
      assistantLine(),
      userLine("<arth_run_id>run_other_id_999</arth_run_id>\n/implement second"),
      assistantLine(),
    ];
    const result = parseClaudeCodeSession(linesWithTwoMarkers);
    expect(result?.runId).toBe(RUN_ID);
  });

  it("rejects markers with invalid run_id format (must start with run_)", () => {
    const m = ARTH_RUN_ID_MARKER_RE.exec("<arth_run_id>bad-id-no-prefix</arth_run_id>");
    expect(m).toBeNull();
  });

  it("rejects empty run_id tag", () => {
    const m = ARTH_RUN_ID_MARKER_RE.exec("<arth_run_id></arth_run_id>");
    expect(m).toBeNull();
  });

  it("accepts run_id with alphanumeric and dash/underscore chars", () => {
    const m = ARTH_RUN_ID_MARKER_RE.exec(`<arth_run_id>${RUN_ID}</arth_run_id>`);
    expect(m?.[1]).toBe(RUN_ID);
  });

  it("marker stripping regex removes <arth_run_id> from prompt summary", () => {
    const raw = `<arth_run_id>${RUN_ID}</arth_run_id>\n/planning Build a feature`;
    const stripped = raw.replace(ARTH_RUN_ID_MARKER_RE, "").replace(/^\n/, "");
    expect(stripped).toBe("/planning Build a feature");
    expect(stripped).not.toContain("arth_run_id");
  });

  it("returns null for empty input", () => {
    expect(parseClaudeCodeSession([])).toBeNull();
  });

  it("returns null for lines with no sessionId", () => {
    const lines = [JSON.stringify({ type: "user", timestamp: NOW, message: { role: "user", content: [] } })];
    expect(parseClaudeCodeSession(lines)).toBeNull();
  });
});
