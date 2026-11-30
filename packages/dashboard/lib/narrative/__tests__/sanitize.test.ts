import { describe, it, expect } from "vitest";
import { sanitizeString, sanitizeNumber, truncate } from "../sanitize";

describe("sanitizeString", () => {
  it("returns null for null", () => {
    expect(sanitizeString(null)).toBeNull();
  });

  it("returns null for undefined", () => {
    expect(sanitizeString(undefined)).toBeNull();
  });

  it("returns null for plain objects", () => {
    expect(sanitizeString({})).toBeNull();
    expect(sanitizeString({ foo: "bar" })).toBeNull();
  });

  it("returns null for arrays (objects)", () => {
    expect(sanitizeString([])).toBeNull();
  });

  it("returns null for NaN (as string)", () => {
    expect(sanitizeString("NaN")).toBeNull();
  });

  it("returns null for [object Object] literal", () => {
    expect(sanitizeString("[object Object]")).toBeNull();
  });

  it("returns null for empty string", () => {
    expect(sanitizeString("")).toBeNull();
  });

  it("returns null for whitespace-only string", () => {
    expect(sanitizeString("   ")).toBeNull();
  });

  it("returns null for 'undefined' string", () => {
    expect(sanitizeString("undefined")).toBeNull();
  });

  it("returns null for 'null' string", () => {
    expect(sanitizeString("null")).toBeNull();
  });

  it("returns the string for a valid value", () => {
    expect(sanitizeString("hello")).toBe("hello");
  });

  it("trims whitespace from valid strings", () => {
    expect(sanitizeString("  hello  ")).toBe("hello");
  });

  it("converts numbers to strings", () => {
    expect(sanitizeString(42)).toBe("42");
  });

  it("returns null for Infinity (as number)", () => {
    expect(sanitizeString(Infinity)).toBeNull();
  });

  it("returns null for NaN (as number)", () => {
    expect(sanitizeString(NaN)).toBeNull();
  });

  it("converts booleans to strings", () => {
    expect(sanitizeString(true)).toBe("true");
  });
});

describe("sanitizeNumber", () => {
  it("returns null for null", () => {
    expect(sanitizeNumber(null)).toBeNull();
  });

  it("returns null for undefined", () => {
    expect(sanitizeNumber(undefined)).toBeNull();
  });

  it("returns null for booleans", () => {
    expect(sanitizeNumber(true)).toBeNull();
    expect(sanitizeNumber(false)).toBeNull();
  });

  it("returns null for NaN", () => {
    expect(sanitizeNumber(NaN)).toBeNull();
  });

  it("returns null for Infinity", () => {
    expect(sanitizeNumber(Infinity)).toBeNull();
    expect(sanitizeNumber(-Infinity)).toBeNull();
  });

  it("returns null for 'unknown' string", () => {
    expect(sanitizeNumber("unknown")).toBeNull();
  });

  it("coerces numeric strings", () => {
    expect(sanitizeNumber("42")).toBe(42);
  });

  it("returns numbers as-is", () => {
    expect(sanitizeNumber(0)).toBe(0);
    expect(sanitizeNumber(3.14)).toBe(3.14);
  });

  // Regression — red team ATTACK-7: sanitizeNumber(0) is FALSY under JS
  // truthiness rules. Callers MUST use explicit `n !== null && n > 0`
  // checks for "should I render this?" — never `if (n)`. This test pins
  // the contract so future callers don't fall into the trap.
  it("returns falsy 0 for zero — callers must gate with explicit > 0", () => {
    const n = sanitizeNumber(0);
    expect(n).toBe(0);
    // Falsy under truthiness — `if (n)` would silently drop a legitimate 0.
    expect(Boolean(n)).toBe(false);
    // Correct gating pattern:
    expect(n !== null && n > 0).toBe(false);
    // Distinguishes "not present" (null) from "present with zero value" (0):
    expect(n !== null).toBe(true);
  });
});

describe("truncate", () => {
  it("returns null when sanitizeString returns null", () => {
    expect(truncate(null, 80)).toBeNull();
    expect(truncate(undefined, 80)).toBeNull();
    expect(truncate({}, 80)).toBeNull();
  });

  it("returns the full string when it fits", () => {
    expect(truncate("hello", 10)).toBe("hello");
  });

  it("truncates and appends ellipsis when too long", () => {
    expect(truncate("hello world!", 5)).toBe("hello…");
  });

  it("returns exactly maxLen characters + ellipsis on overflow", () => {
    const result = truncate("abcde", 3);
    expect(result).toBe("abc…");
  });
});
