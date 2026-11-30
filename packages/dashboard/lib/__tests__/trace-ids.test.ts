import { describe, it, expect } from "vitest";
import { parseTraceIdsCsv } from "../trace-ids";

describe("parseTraceIdsCsv", () => {
  it("returns empty array for null", () => expect(parseTraceIdsCsv(null)).toEqual([]));
  it("returns empty array for undefined", () => expect(parseTraceIdsCsv(undefined)).toEqual([]));
  it("returns empty array for blank string", () => expect(parseTraceIdsCsv("")).toEqual([]));
  it("parses single id", () => expect(parseTraceIdsCsv("abc")).toEqual(["abc"]));
  it("parses multiple ids", () => expect(parseTraceIdsCsv("a,b,c")).toEqual(["a", "b", "c"]));
  it("trims whitespace", () => expect(parseTraceIdsCsv(" a , b , c ")).toEqual(["a", "b", "c"]));
  it("filters empty entries", () => expect(parseTraceIdsCsv("a,,b")).toEqual(["a", "b"]));
});
