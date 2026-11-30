/**
 * slash-command-derivation.test.ts
 *
 * Unit tests for the slash-command fallback derivation introduced in
 * normalizeOtlpBody — specifically the UserPromptSubmit span path.
 *
 * skillName is canonicalised to the single bare form persisted in the column and
 * read by every view: derivation prefixes are stripped ("toolkit:pr" → "pr") and
 * the 'freeform' sentinel resolves to null so naked prompts stay /naked.
 * Toolkit-vs-builtin is determined downstream by isToolkitSkill() (registry), not
 * by a name prefix.
 */

import { describe, it, expect } from "vitest";
import { normalizeOtlpBody } from "../ingestion/otlp-normalize.js";
import type { OtlpBody } from "../ingestion/otlp-normalize.js";

// Helper to build a minimal OTLP body with a single UserPromptSubmit span.
function buildBody(
  messageContent: string,
  extraAttrs: Record<string, { stringValue?: string; boolValue?: boolean }> = {},
): OtlpBody {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "claude-code" } },
            { key: "session.id", value: { stringValue: "sess-test-123" } },
          ],
        },
        scopeSpans: [
          {
            spans: [
              {
                traceId: "aabbccddeeff00112233445566778899",
                spanId: "0011223344556677",
                name: "UserPromptSubmit",
                startTimeUnixNano: "1700000000000000000",
                endTimeUnixNano: "1700000001000000000",
                attributes: [
                  { key: "message.content", value: { stringValue: messageContent } },
                  ...Object.entries(extraAttrs).map(([key, val]) => ({ key, value: val })),
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

describe("slash-command derivation (UserPromptSubmit spans)", () => {
  // ─── SC-7: toolkit prefix ────────────────────────────────────────────────────

  it("SC-7: /pr with arth.toolkit=true → pr (canonical)", () => {
    const body = buildBody("/pr please review", { "arth.toolkit": { boolValue: true } });
    const { spans } = normalizeOtlpBody(body);
    expect(spans).toHaveLength(1);
    expect(spans[0].skillName).toBe("pr");
  });

  it("SC-7: /planning with arth.toolkit=true → planning", () => {
    const body = buildBody("/planning new epic", { "arth.toolkit": { boolValue: true } });
    const { spans } = normalizeOtlpBody(body);
    expect(spans[0].skillName).toBe("planning");
  });

  it("SC-7: /implement without arth.toolkit → implement", () => {
    const body = buildBody("/implement the feature");
    const { spans } = normalizeOtlpBody(body);
    expect(spans[0].skillName).toBe("implement");
  });

  it("SC-7: /qa without arth.toolkit → qa", () => {
    const body = buildBody("/qa run tests");
    const { spans } = normalizeOtlpBody(body);
    expect(spans[0].skillName).toBe("qa");
  });

  // ─── EC-6: freeform cases canonicalise to null (naked stays naked) ───────────

  it("EC-6: double-slash // → null (naked)", () => {
    const body = buildBody("// some comment");
    const { spans } = normalizeOtlpBody(body);
    expect(spans[0].skillName).toBeNull();
  });

  it("EC-6: /3 leading digit → null (naked)", () => {
    const body = buildBody("/3 please explain");
    const { spans } = normalizeOtlpBody(body);
    expect(spans[0].skillName).toBeNull();
  });

  it("EC-6: /0abc leading digit → null (naked)", () => {
    const body = buildBody("/0abc something");
    const { spans } = normalizeOtlpBody(body);
    expect(spans[0].skillName).toBeNull();
  });

  it("EC-6: no leading slash → null (naked)", () => {
    const body = buildBody("just a regular message");
    const { spans } = normalizeOtlpBody(body);
    expect(spans[0].skillName).toBeNull();
  });

  it("EC-6: leading whitespace before valid slash command → still matches", () => {
    const body = buildBody("  /pr with leading space", { "arth.toolkit": { boolValue: true } });
    const { spans } = normalizeOtlpBody(body);
    expect(spans[0].skillName).toBe("pr");
  });

  // ─── Hyphen/underscore in command word ───────────────────────────────────────

  it("slash command with hyphen → ci-fix", () => {
    const body = buildBody("/ci-fix broken build", { "arth.toolkit": { boolValue: true } });
    const { spans } = normalizeOtlpBody(body);
    expect(spans[0].skillName).toBe("ci-fix");
  });

  it("slash command with underscore → my_cmd", () => {
    const body = buildBody("/my_cmd do something", { "arth.toolkit": { boolValue: true } });
    const { spans } = normalizeOtlpBody(body);
    expect(spans[0].skillName).toBe("my_cmd");
  });

  // ─── skill.name already set wins ─────────────────────────────────────────────

  it("skill.name already present — no override", () => {
    const body: OtlpBody = {
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "aabbccddeeff00112233445566778899",
                  spanId: "0011223344556678",
                  name: "UserPromptSubmit",
                  startTimeUnixNano: "1700000000000000000",
                  endTimeUnixNano: "1700000001000000000",
                  attributes: [
                    { key: "message.content", value: { stringValue: "/pr do stuff" } },
                    { key: "skill.name", value: { stringValue: "existing-skill" } },
                    { key: "arth.toolkit", value: { boolValue: true } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const { spans } = normalizeOtlpBody(body);
    // Pre-existing skill.name must not be overridden
    expect(spans[0].skillName).toBe("existing-skill");
  });

  // ─── Non-UserPromptSubmit span — no derivation ───────────────────────────────

  it("tool.use span — no slash-command derivation even with /pr content", () => {
    const body: OtlpBody = {
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "aabbccddeeff00112233445566778899",
                  spanId: "0011223344556679",
                  name: "tool.use",
                  startTimeUnixNano: "1700000000000000000",
                  endTimeUnixNano: "1700000001000000000",
                  attributes: [
                    { key: "message.content", value: { stringValue: "/pr do stuff" } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const { spans } = normalizeOtlpBody(body);
    // Not a UserPromptSubmit — should be null, not derived
    expect(spans[0].skillName).toBeNull();
  });

  // ─── Alternate content attribute keys ────────────────────────────────────────

  it("content in 'content' attr key (no message.content) → still derived", () => {
    const body: OtlpBody = {
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "aabbccddeeff00112233445566778899",
                  spanId: "001122334455667a",
                  name: "UserPromptSubmit",
                  startTimeUnixNano: "1700000000000000000",
                  endTimeUnixNano: "1700000001000000000",
                  attributes: [
                    { key: "content", value: { stringValue: "/deploy to prod" } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const { spans } = normalizeOtlpBody(body);
    expect(spans[0].skillName).toBe("deploy");
  });

  it("no content attr at all → skillName remains null", () => {
    const body: OtlpBody = {
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "aabbccddeeff00112233445566778899",
                  spanId: "001122334455667b",
                  name: "UserPromptSubmit",
                  startTimeUnixNano: "1700000000000000000",
                  endTimeUnixNano: "1700000001000000000",
                  attributes: [],
                },
              ],
            },
          ],
        },
      ],
    };
    const { spans } = normalizeOtlpBody(body);
    // No content available — derivation produces null
    expect(spans[0].skillName).toBeNull();
  });
});
