import type { SessionAgentDag } from "@/lib/queries-agent-dag";
import type { OwnerFilterContext } from "@/lib/use-owner-filter";
import type { RunQAItem } from "@/lib/queries-runs";
import { SessionReport } from "./session-report";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SessionStoryProps {
  dag: SessionAgentDag;
  onOpenInDag: (nodeId: string) => void;
  /** US-9: shared owner-filter state — dims non-matching story rows */
  ownerFilter?: OwnerFilterContext;
  /** #27: the run's interactive Q&A (AskUserQuestion never lands as spans, so the
   *  story has no other source for it) — shown as a dedicated panel. */
  qa?: RunQAItem[];
}

// ─── Interactive Q&A panel ──────────────────────────────────────────────────────

function QAPanel({ qa }: { qa: RunQAItem[] }) {
  return (
    <div className="mb-4 rounded-lg border border-zinc-800 bg-zinc-900/40 p-4">
      <h3 className="mb-3 text-[11px] font-medium uppercase tracking-widest text-indigo-400">
        Interactive Q&amp;A · {qa.length}
      </h3>
      <ol className="space-y-3">
        {qa.map((item, i) => (
          <li key={i} className="text-sm">
            <p className="text-zinc-300">{item.question}</p>
            <p className="mt-1 flex items-start gap-1.5">
              <span className="text-emerald-400">↳</span>
              {item.answered ? (
                <span className="text-zinc-100">{item.answer}</span>
              ) : (
                <span className="italic text-zinc-500">unanswered</span>
              )}
              {item.multiSelect ? <span className="text-[10px] text-zinc-500">(multi-select)</span> : null}
            </p>
          </li>
        ))}
      </ol>
    </div>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────

export function SessionStory({ dag, onOpenInDag, ownerFilter, qa }: SessionStoryProps) {
  const hasQa = !!qa && qa.length > 0;

  if (dag.nodes.length === 0) {
    return hasQa ? (
      <QAPanel qa={qa!} />
    ) : (
      <div className="flex items-center justify-center py-16">
        <p className="text-sm text-zinc-400">No work units recorded for this session.</p>
      </div>
    );
  }

  // SessionReport is the single Story container: Timeline + Narrative full-width,
  // then a side-by-side grid of Skill reports (DAG pivot) + Trace timeline (waterfall pivot).
  return (
    <>
      {hasQa && <QAPanel qa={qa!} />}
      <SessionReport dag={dag} onOpenInDag={onOpenInDag} ownerFilter={ownerFilter} />
    </>
  );
}
