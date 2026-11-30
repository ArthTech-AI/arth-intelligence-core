// ─── UnitNarrative ────────────────────────────────────────────────────────────
// The single, shared "story format" for a work unit: Summary + agents → Ask →
// Outcome → How it navigated → Sub-agents → Status. Used by BOTH the DAG detail
// pane and the Story skill reports so the two are identical by construction — a
// change here propagates everywhere (the cross-tab consistency requirement).
//
// Raw detail (tools/files/tokens/insights) lives in <NodeReport>, rendered
// separately and collapsed beneath this narrative by each caller.

"use client";

import { useState } from "react";
import type { AgentNode, ChildAgentInvocation, ConversationTurn } from "@/lib/queries-agent-dag";
import { interpretUnit, type NavigationMove } from "@/lib/interpret-unit";

function formatDuration(ms: number): string {
  if (ms === 0) return "instant";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

const MATCH_LABEL: Record<AgentNode["status"], { label: string; tone: string; detail: string }> = {
  done:    { label: "Completed", tone: "text-emerald-400", detail: "Finished without a terminal error." },
  error:   { label: "Errored",   tone: "text-red-400",     detail: "Ended in a failed state." },
  active:  { label: "Running",   tone: "text-blue-400",    detail: "Still in progress." },
  pending: { label: "Pending",   tone: "text-zinc-400",    detail: "Has not started yet." },
};

function ChildAgentCard({ child }: { child: ChildAgentInvocation }) {
  const highlights = child.messages ?? [];
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? highlights : highlights.slice(0, 2);
  const hidden = highlights.length - visible.length;
  return (
    <div className="rounded border border-zinc-800 bg-zinc-900/40 px-3 py-2.5 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium text-violet-400 bg-violet-500/10 border-violet-500/20">
          <span aria-hidden="true">◈</span>
          {child.subagentType}
        </span>
        <span className="text-[10px] text-zinc-400 tabular-nums">{formatDuration(child.durationMs)}</span>
      </div>
      {(child.prompt ?? child.description) && (
        <p className="text-[12px] text-zinc-300 leading-relaxed italic">
          &ldquo;{child.prompt ?? child.description}&rdquo;
        </p>
      )}
      {highlights.length > 0 ? (
        <>
          <ul className="space-y-0.5 pt-0.5">
            {visible.map((h, i) => (
              <li key={i} className="text-[11px] text-zinc-300 leading-relaxed flex gap-1.5">
                <span className="text-violet-500/70 flex-shrink-0" aria-hidden="true">→</span>
                <span>{h}</span>
              </li>
            ))}
          </ul>
          {highlights.length > 2 && (
            <button
              onClick={() => setExpanded((e) => !e)}
              className="text-[10px] font-medium text-violet-400 hover:text-violet-300 transition-colors mt-0.5"
            >
              {expanded ? "Show less ▲" : `+${hidden} more ▼`}
            </button>
          )}
        </>
      ) : child.outcome ? (
        <p className="text-[11px] text-zinc-400 leading-relaxed">
          <span className="text-zinc-600">→ </span>{child.outcome}
        </p>
      ) : (
        <p className="text-[11px] text-zinc-600 italic leading-relaxed">
          Ran in a separate trace — internal steps not linked (claude-agents#345).
        </p>
      )}
    </div>
  );
}

// Claude's own progress updates, in order — the real narration of the session.
// A clean timeline; collapses past 3 so it stays scannable.
const UPDATES_VISIBLE = 2;
function UpdatesTimeline({ updates }: { updates: string[] }) {
  const [expanded, setExpanded] = useState(false);
  // Default to the LATEST few (not the first) so a long session shows its recent
  // arc; compact footprint, toggle at the top so collapsing stays in view.
  const visible = expanded ? updates : updates.slice(-UPDATES_VISIBLE);
  const hidden = updates.length - visible.length;
  return (
    <div className="space-y-1.5">
      {updates.length > UPDATES_VISIBLE && (
        <button
          onClick={() => setExpanded((e) => !e)}
          className="text-[10px] font-medium text-indigo-400 hover:text-indigo-300 transition-colors ml-4"
        >
          {expanded ? "Show less ▲" : `▾ +${hidden} earlier update${hidden === 1 ? "" : "s"}`}
        </button>
      )}
      <ol className="relative space-y-2 pl-4 border-l border-zinc-800">
        {visible.map((u, i) => (
          <li key={i} className="relative text-[12px] text-zinc-300 leading-relaxed">
            <span className="absolute -left-[1.30rem] top-1 h-1.5 w-1.5 rounded-full bg-indigo-400/70 ring-2 ring-zinc-950" aria-hidden="true" />
            {u}
          </li>
        ))}
      </ol>
    </div>
  );
}

// Questions Claude weighed WITH the user — the most human-readable signal of how
// it navigated an ask (not a "asked for input 4×" tool count). Clean, scannable
// cards; shows up to 4, furls the rest so it never overwhelms.
function QuestionsWeighed({ questions }: { questions: string[] }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? questions : questions.slice(0, 4);
  const hidden = questions.length - visible.length;
  return (
    <div className="space-y-1.5">
      <ul className="space-y-1.5">
        {visible.map((q, i) => (
          <li
            key={i}
            className="flex items-start gap-2.5 rounded-md border border-sky-500/15 bg-sky-500/[0.04] px-3 py-2"
          >
            <span
              className="mt-px flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-full bg-sky-500/15 text-[10px] font-bold text-sky-300"
              aria-hidden="true"
            >
              ?
            </span>
            <span className="text-[12px] leading-relaxed text-zinc-200">{q}</span>
          </li>
        ))}
      </ul>
      {questions.length > 4 && (
        <button
          onClick={() => setExpanded((e) => !e)}
          className="ml-1 text-[10px] font-medium text-sky-400 hover:text-sky-300 transition-colors"
        >
          {expanded ? "Show less ▲" : `+${hidden} more question${hidden === 1 ? "" : "s"} ▼`}
        </button>
      )}
    </div>
  );
}

// "How it navigated" moves — collapses past 3 to stay scannable (the tool-error
// line and the show-more toggle always stay visible).
function NavigationMoves({ moves, toolErrorCount, status }: {
  moves: NavigationMove[];
  toolErrorCount: number;
  status: AgentNode["status"];
}) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? moves : moves.slice(0, 3);
  const hidden = moves.length - visible.length;
  return (
    <ul className="space-y-1.5">
      {visible.map((m, i) => (
        <li key={i} className="text-[12px] text-zinc-300 leading-relaxed flex items-baseline gap-2">
          <span className="text-indigo-400/70 flex-shrink-0" aria-hidden="true">→</span>
          <span className="flex-1">{m.label}</span>
          <span className="text-[10px] text-zinc-500 tabular-nums flex-shrink-0">{m.count}×</span>
        </li>
      ))}
      {toolErrorCount > 0 && (
        <li className="text-[12px] text-amber-400/90 leading-relaxed flex items-baseline gap-2">
          <span className="flex-shrink-0" aria-hidden="true">⚠</span>
          <span>{toolErrorCount} tool failure{toolErrorCount === 1 ? "" : "s"}{status === "done" ? " (recovered)" : ""}</span>
        </li>
      )}
      {moves.length > 3 && (
        <li>
          <button
            onClick={() => setExpanded((e) => !e)}
            className="text-[10px] font-medium text-indigo-400 hover:text-indigo-300 transition-colors ml-6"
          >
            {expanded ? "Show less ▲" : `+${hidden} more ▼`}
          </button>
        </li>
      )}
    </ul>
  );
}

// A single conversation bubble — clamps long text to a few lines with its own
// "more / less" so nothing is cut off, just folded. Reused for both speakers.
function BubbleText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 320;
  const shown = expanded || !long ? text : `${text.slice(0, 320).trimEnd()}…`;
  return (
    <>
      <span className="whitespace-pre-wrap">{shown}</span>
      {long && (
        <button
          onClick={() => setExpanded((e) => !e)}
          className="ml-1 text-[10px] font-medium opacity-70 hover:opacity-100 transition-opacity underline underline-offset-2"
        >
          {expanded ? "less" : "more"}
        </button>
      )}
    </>
  );
}

// The conversation thread — interleaved you↔Claude turns in true order, as aligned
// chat bubbles (you = right/indigo, Claude = left/zinc). The thread furls to the
// latest N turns with a "show earlier" toggle; each bubble furls its own long text.
const THREAD_VISIBLE = 6;
function ConversationThread({ turns }: { turns: ConversationTurn[] }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? turns : turns.slice(-THREAD_VISIBLE);
  const hidden = turns.length - visible.length;
  return (
    <div className="space-y-2">
      {/* Single toggle at the TOP — collapsing a long thread shouldn't send you to
          the bottom of the list to find the "show less" control. */}
      {turns.length > THREAD_VISIBLE && (
        <button
          onClick={() => setExpanded((e) => !e)}
          className="text-[10px] font-medium text-zinc-400 hover:text-zinc-200 transition-colors"
        >
          {expanded ? "Show less ▲" : `▾ Show ${hidden} earlier turn${hidden === 1 ? "" : "s"}`}
        </button>
      )}
      <ol className="space-y-2">
        {visible.map((t, i) => {
          const you = t.speaker === "you";
          return (
            <li key={i} className={`flex ${you ? "justify-end" : "justify-start"}`}>
              <div className={`max-w-[85%] rounded-lg border px-3 py-2 ${
                you
                  ? "bg-indigo-500/10 border-indigo-500/25 text-indigo-50"
                  : "bg-zinc-800/60 border-zinc-700 text-zinc-200"
              }`}>
                <div className={`mb-0.5 text-[9px] font-semibold uppercase tracking-[0.14em] ${
                  you ? "text-indigo-300/80 text-right" : "text-zinc-500"
                }`}>
                  {you ? "You" : "Claude"}
                </div>
                <div className="text-[12px] leading-relaxed">
                  <BubbleText text={t.text} />
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

// Outcome is the unit's FINAL result (last-wins) — a single blob, not a sequence
// (the sequence of intermediate results is the Progress timeline). Long finals get
// clamped to a few lines with a "Show more" furl, mirroring Progress / How it
// navigated, so the result is never cut off mid-thought yet stays scannable.
const OUTCOME_CLAMP = 280;
function OutcomeText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > OUTCOME_CLAMP;
  const shown = expanded || !long ? text : `${text.slice(0, OUTCOME_CLAMP).trimEnd()}…`;
  return (
    <div className="space-y-1.5">
      <p className="text-[13px] text-zinc-200 leading-relaxed whitespace-pre-wrap">{shown}</p>
      {long && (
        <button
          onClick={() => setExpanded((e) => !e)}
          className="text-[10px] font-medium text-indigo-400 hover:text-indigo-300 transition-colors"
        >
          {expanded ? "Show less ▲" : "Show more ▼"}
        </button>
      )}
    </div>
  );
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-[10px] font-semibold text-zinc-400 uppercase tracking-[0.18em]">{label}</h3>
      {children}
    </section>
  );
}

export function UnitNarrative({ node }: { node: AgentNode }) {
  const interp = interpretUnit(node);
  const usedAgents = Array.from(new Set(node.childAgents.map((c) => c.subagentType)));
  // Model(s) for this unit — trace.model is often empty, so derive from the
  // per-model cost split (native correlation). Surfaced in the detail card so the
  // model is visible per unit, not only in the node summary / cost panels.
  const models = Array.from(new Set(
    (node.perModelCost && node.perModelCost.length > 0
      ? node.perModelCost.map((m) => m.modelTier)
      : node.model ? [node.model] : []
    ).filter((m): m is string => !!m),
  ));
  const match = MATCH_LABEL[node.status];
  const hasConversation = (node.conversation?.length ?? 0) > 0;
  const isThin =
    !interp.ask && !interp.outcome &&
    node.toolBreakdown.length === 0 && node.filesTouched.length === 0 && node.childAgents.length === 0;

  return (
    <div className="space-y-5">
      {/* Summary + agents/skills used */}
      <Section label="Summary">
        <p className="text-[13px] text-zinc-200 leading-relaxed">{interp.headline}</p>
        {(models.length > 0 || usedAgents.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1.5">
            {models.map((m) => (
              <span key={m} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium text-zinc-300 bg-zinc-800 border-zinc-700">
                <span aria-hidden="true">⊙</span>{m}
              </span>
            ))}
            {usedAgents.map((t) => (
              <span key={t} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium text-violet-300 bg-violet-500/10 border-violet-500/25">
                <span aria-hidden="true">◈</span>{t}
              </span>
            ))}
          </div>
        )}
      </Section>

      {hasConversation ? (
        /* The interleaved you↔Claude thread subsumes the standalone Ask (the first
           "You" bubble) and Progress (Claude's turns) — one clear "who said what". */
        <Section label="Conversation">
          <ConversationThread turns={node.conversation} />
        </Section>
      ) : (
        <>
          <Section label="Ask">
            {interp.ask ? (
              <p className="text-[13px] text-zinc-200 leading-relaxed whitespace-pre-wrap">&ldquo;{interp.ask}&rdquo;</p>
            ) : (
              <p className="text-[12px] text-zinc-600 italic">No prompt or task subject captured.</p>
            )}
          </Section>

          {node.updates && node.updates.length > 0 && (
            <Section label="Progress — what Claude reported">
              <UpdatesTimeline updates={node.updates} />
            </Section>
          )}
        </>
      )}

      {node.questions && node.questions.length > 0 && (
        <Section label={`Questions it weighed with you (${node.questions.length})`}>
          <QuestionsWeighed questions={node.questions} />
        </Section>
      )}

      <Section label={node.status === "active" ? "Latest" : "Outcome"}>
        {interp.outcome ? (
          <OutcomeText text={interp.outcome} />
        ) : (
          <p className="text-[12px] text-zinc-600 italic">No outcome summary recorded.</p>
        )}
      </Section>

      <Section label="How it navigated">
        {interp.navigation.length > 0 ? (
          <NavigationMoves moves={interp.navigation} toolErrorCount={node.toolErrorCount} status={node.status} />
        ) : (
          <p className="text-[12px] text-zinc-600 italic">
            {node.kind === "naked"
              ? "Session setup / lifecycle — no skill or tool activity."
              : isThin
              ? "Minimal activity — likely a sub-agent that ran in a separate trace (claude-agents#345)."
              : "No tool activity recorded."}
          </p>
        )}
      </Section>

      {node.childAgents.length > 0 && (
        <Section label="Sub-agents dispatched">
          <div className="space-y-2">
            {node.childAgents.map((child, i) => <ChildAgentCard key={i} child={child} />)}
          </div>
        </Section>
      )}

      <Section label="Status">
        <div className="flex items-baseline gap-2 flex-wrap">
          <span className={`text-[13px] font-medium ${match.tone}`}>{match.label}</span>
          <span className="text-[11px] text-zinc-400">— {match.detail}</span>
        </div>
      </Section>
    </div>
  );
}
