/**
 * quality-audit.ts — deterministic data audit + recorded verdicts (plan B6c).
 *
 * No model judgment of turn content. Three checks:
 *  - mislabelledModels: turns whose transcript model != the proxy-log model for
 *    an exact/window match, plus, for an eval arm whose main loop ran on Claude
 *    (EC-2), every main-loop Claude turn.
 *  - staleRate: RATE_CARD date older than RATE_STALE_DAYS, or any unregistered id.
 *  - missingTurns: assistant lines the extractor could not turn into a turn,
 *    plus parentUuid chain breaks, plus transcript message.ids absent from turn_facts.
 * Recorded outcome / tests / review verdict come from the run linkage only;
 * every absent field is "not_recorded" (never guessed).
 */
import { RATE_CARD_DATE } from "@arth/shared";
import type { RunTimeline } from "./types.js";

export const RATE_STALE_DAYS = 90;
const DAY_MS = 86_400_000;

export interface RecordedQuality {
  outcome: string | null;
  tests: string | null;
  reviewVerdict: string | null;
}

export interface AuditInput {
  /** Count of proxy-log matches where transcript model != proxy `model=`. 0 until B5. */
  proxyMismatches: number;
  /** Main-loop (non-sidechain) turns answered by a Claude model, when evalArm.mainLoopOnClaude. */
  evalArmMainLoopClaudeTurns: number;
  unregisteredModelCount: number;
  unrecognizedAssistantLines: number;
  chainBreaks: number;
  /** Transcript turns (by message.id) absent from persisted turn_facts. Omit when facts are not in use. */
  missingFromFacts?: number;
  unrecognizedLines?: number;
  apiErrorLines?: number;
  usageDisagreements?: number;
  cacheAnomalies?: number;
  now: Date;
  /** Override for tests; defaults to RATE_CARD_DATE. */
  rateDate?: string;
}

function n(v: number | undefined): number {
  return v === undefined ? 0 : v;
}

export function computeAudit(input: AuditInput): RunTimeline["quality"]["audit"] {
  const rateMs = Date.parse(`${input.rateDate ?? RATE_CARD_DATE}T00:00:00Z`);
  const ageDays = (input.now.getTime() - rateMs) / DAY_MS;
  return {
    mislabelledModels: input.proxyMismatches + input.evalArmMainLoopClaudeTurns,
    staleRate: Number.isNaN(rateMs) || ageDays > RATE_STALE_DAYS || input.unregisteredModelCount > 0,
    missingTurns: input.unrecognizedAssistantLines + input.chainBreaks + n(input.missingFromFacts),
    unrecognizedLines: n(input.unrecognizedLines),
    apiErrorLines: n(input.apiErrorLines),
    usageDisagreements: n(input.usageDisagreements),
    cacheAnomalies: n(input.cacheAnomalies),
  };
}

export function buildQuality(
  recorded: RecordedQuality | null,
  audit: RunTimeline["quality"]["audit"],
): { quality: RunTimeline["quality"]; qualityGap: boolean } {
  const nr = "not_recorded" as const;
  return {
    quality: {
      outcome: recorded?.outcome ?? nr,
      tests: recorded?.tests ?? nr,
      reviewVerdict: recorded?.reviewVerdict ?? nr,
      audit,
    },
    qualityGap: recorded === null,
  };
}
