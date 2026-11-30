import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildQuality, computeAudit, RATE_STALE_DAYS } from "../run-explorer/quality-audit.js";
import { buildTimelineFromTranscripts } from "../run-explorer/read-model.js";

const here = dirname(fileURLToPath(import.meta.url));
const fx = (name: string) => ({
  path: name,
  text: readFileSync(join(here, "fixtures", "run-explorer", name), "utf8"),
  mtimeMs: 0,
});
const NOW = new Date("2026-11-29T00:00:00Z");
const clean = {
  proxyMismatches: 0,
  evalArmMainLoopClaudeTurns: 0,
  unregisteredModelCount: 0,
  unrecognizedAssistantLines: 0,
  chainBreaks: 0,
  now: NOW,
  rateDate: "2026-11-29",
};

describe("audit: stale rate", () => {
  it("fresh card, all ids registered -> not stale", () => {
    expect(computeAudit(clean).staleRate).toBe(false);
  });

  it(`card older than ${RATE_STALE_DAYS} days -> stale`, () => {
    expect(computeAudit({ ...clean, rateDate: "2026-08-01" }).staleRate).toBe(true);
    expect(computeAudit({ ...clean, rateDate: "2026-09-10" }).staleRate).toBe(false);
  });

  it("any unregistered id -> stale", () => {
    expect(computeAudit({ ...clean, unregisteredModelCount: 1 }).staleRate).toBe(true);
  });

  it("unparseable rate date is treated as stale, not fresh", () => {
    expect(computeAudit({ ...clean, rateDate: "not-a-date" }).staleRate).toBe(true);
  });
});

describe("audit: mislabelled and missing", () => {
  it("sums proxy mismatches and EC-2 main-loop Claude turns", () => {
    expect(computeAudit({ ...clean, proxyMismatches: 2, evalArmMainLoopClaudeTurns: 3 }).mislabelledModels).toBe(5);
  });

  it("missingTurns = unrecognized assistant lines + chain breaks", () => {
    expect(computeAudit({ ...clean, unrecognizedAssistantLines: 3, chainBreaks: 1 }).missingTurns).toBe(4);
  });
});

describe("recorded verdicts", () => {
  const audit = computeAudit(clean);

  it("a fixture with a recorded verdict renders all three fields, no gap", () => {
    const { quality, qualityGap } = buildQuality(
      { outcome: "completed", tests: "completed", reviewVerdict: "completed" },
      audit,
    );
    expect(quality).toEqual({ outcome: "completed", tests: "completed", reviewVerdict: "completed", audit });
    expect(qualityGap).toBe(false);
  });

  it("a fixture without a run linkage is all not_recorded and flagged as a gap", () => {
    const { quality, qualityGap } = buildQuality(null, audit);
    expect(quality).toMatchObject({ outcome: "not_recorded", tests: "not_recorded", reviewVerdict: "not_recorded" });
    expect(qualityGap).toBe(true);
  });

  it("partial linkage: only the missing field is not_recorded", () => {
    const { quality } = buildQuality({ outcome: "failed", tests: null, reviewVerdict: null }, audit);
    expect(quality).toMatchObject({ outcome: "failed", tests: "not_recorded", reviewVerdict: "not_recorded" });
  });
});

describe("audit through the read model fixtures", () => {
  it("a fixture with a dropped turn (bad usage lines) and a chain break", () => {
    const tl = buildTimelineFromTranscripts({ sessionId: "s", transcripts: [fx("malformed.jsonl")], now: NOW });
    expect(tl.quality.audit.missingTurns).toBe(4);
    expect(tl.quality.audit.mislabelledModels).toBe(0);
  });

  it("a fixture with a stale card (now far past the rate date)", () => {
    const tl = buildTimelineFromTranscripts({
      sessionId: "s",
      transcripts: [fx("plain-multiline.jsonl")],
      now: new Date("2027-06-01T00:00:00Z"),
    });
    expect(tl.quality.audit.staleRate).toBe(true);
  });

  it("a clean fixture passes every check", () => {
    const tl = buildTimelineFromTranscripts({ sessionId: "s", transcripts: [fx("plain-multiline.jsonl")], now: NOW });
    expect(tl.quality.audit).toEqual({
      mislabelledModels: 0,
      staleRate: false,
      missingTurns: 0,
      unrecognizedLines: 0,
      apiErrorLines: 1,
      usageDisagreements: 0,
      cacheAnomalies: 0,
    });
  });

  it("an EC-2 fixture counts mislabelled turns", () => {
    const tl = buildTimelineFromTranscripts({
      sessionId: "s",
      transcripts: [fx("eval-arm-main-on-claude.jsonl")],
      now: NOW,
      evalLabel: "qwen-lmstudio",
    });
    expect(tl.quality.audit.mislabelledModels).toBe(3);
  });
});
