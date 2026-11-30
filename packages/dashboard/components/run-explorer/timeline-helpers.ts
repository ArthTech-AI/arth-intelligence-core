import type { RunTimeline } from "@arth/engine";

export function plural(n: number, one: string, many: string = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function auditFlags(timeline: RunTimeline): string[] {
  const a = timeline.quality.audit;
  return [
    a.unrecognizedLines > 0 && `${plural(a.unrecognizedLines, "unrecognized transcript line")}`,
    a.apiErrorLines > 0 && `${plural(a.apiErrorLines, "API error line")} in the transcript`,
    a.mislabelledModels > 0 &&
      `${plural(a.mislabelledModels, "turn")} whose model or mode label does not match what answered`,
    a.missingTurns > 0 && `${plural(a.missingTurns, "missing turn")}`,
    a.usageDisagreements > 0 && `${plural(a.usageDisagreements, "message")} with disagreeing usage`,
    a.cacheAnomalies > 0 && `${plural(a.cacheAnomalies, "turn")} with cache usage anomalies`,
    a.staleRate && "rate table is stale",
  ].filter((x): x is string => typeof x === "string");
}

// "0 errors" is only honest when error data exists for the session (backend
// `errorDataPresent`); a turn with an error is itself proof of a source.
export function hasErrorSource(timeline: RunTimeline): boolean {
  return (
    timeline.errorDataPresent || timeline.unmatchedErrors.length > 0 || timeline.turns.some((t) => t.error !== null)
  );
}
