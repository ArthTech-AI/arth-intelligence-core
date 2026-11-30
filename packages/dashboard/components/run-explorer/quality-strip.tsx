import type { RunTimeline } from "@arth/engine";
import { auditFlags } from "./timeline-helpers";

// Quality strip under the header (F2 / B6c): outcome, tests and review verdict,
// each "not recorded" when absent, token totals so far, and the data-audit
// flags as text. Nothing here is inferred: absent data says so.

const NOT_RECORDED = "not recorded";

function fmtInt(v: number): string {
  return v.toLocaleString("en-US");
}

export interface TokenTotals {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** Turns whose cache usage field was missing: excluded from the sums, never counted as 0. */
  cacheReadMissing: number;
  cacheWriteMissing: number;
}

export function tokenTotals(turns: RunTimeline["turns"]): TokenTotals {
  const acc: TokenTotals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cacheReadMissing: 0, cacheWriteMissing: 0 };
  for (const t of turns) {
    acc.input += t.tokens.input;
    acc.output += t.tokens.output;
    if (t.tokens.cacheRead === null) acc.cacheReadMissing += 1;
    else acc.cacheRead += t.tokens.cacheRead;
    if (t.tokens.cacheCreation === null) acc.cacheWriteMissing += 1;
    else acc.cacheWrite += t.tokens.cacheCreation;
  }
  return acc;
}

function missingNote(n: number): string {
  return n > 0 ? ` (not recorded in ${n} ${n === 1 ? "turn" : "turns"})` : "";
}

function Item({ label, value, testId }: { label: string; value: string; testId: string }) {
  const absent = value === NOT_RECORDED;
  return (
    <div className="flex flex-col gap-0.5" data-testid={testId}>
      <dt className="text-[10px] uppercase tracking-wider text-zinc-400">{label}</dt>
      <dd className={absent ? "text-zinc-400 italic" : "text-zinc-200"}>{value}</dd>
    </div>
  );
}

export function TimelineNotices({ notices, className = "" }: { notices: string[]; className?: string }) {
  if (notices.length === 0) return null;
  return (
    <ul className={`m-0 list-none space-y-0.5 p-0 text-[11px] text-amber-200 ${className}`} data-testid="timeline-notices">
      {notices.map((n) => (
        <li key={n}>
          <span aria-hidden="true">⚠ </span>
          {n}
        </li>
      ))}
    </ul>
  );
}

export function QualityStrip({ timeline }: { timeline: RunTimeline }) {
  const q = timeline.quality;
  const totals = tokenTotals(timeline.turns);
  const flags = auditFlags(timeline);
  const val = (v: string) => (v === "not_recorded" || v === "" ? NOT_RECORDED : v);
  return (
    <section
      aria-label="Run quality and totals"
      className="rounded-md border border-zinc-800 bg-zinc-900/40 px-3 py-2 text-[11px]"
      data-testid="quality-strip"
    >
      <dl className="m-0 flex flex-wrap gap-x-6 gap-y-2">
        <Item label="Outcome" value={val(q.outcome)} testId="quality-outcome" />
        <Item label="Tests" value={val(q.tests)} testId="quality-tests" />
        <Item label="Review" value={val(q.reviewVerdict)} testId="quality-review" />
        <Item
          label={timeline.live ? "Tokens so far" : "Tokens"}
          value={`in ${fmtInt(totals.input)} · cache read ${fmtInt(totals.cacheRead)}${missingNote(totals.cacheReadMissing)} · cache write ${fmtInt(totals.cacheWrite)}${missingNote(totals.cacheWriteMissing)} · out ${fmtInt(totals.output)}`}
          testId="quality-tokens"
        />
      </dl>
      <TimelineNotices notices={timeline.notices} className="mt-2" />
      <p className="mt-2 text-zinc-400" data-testid="run-explorer-audit-text">
        Data audit: {flags.length === 0 ? "no flags" : flags.join(" · ")}
      </p>
    </section>
  );
}
