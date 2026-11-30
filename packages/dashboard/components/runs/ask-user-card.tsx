/**
 * ask-user-card.tsx — Inline AskUserQuestion card.
 *
 * SC-4:  NO role=dialog. Renders inline in the narration timeline.
 * EC-F:  Idempotent: after first answer, card shows "answered" state.
 *        Second submit for same question_id returns 200 already-answered.
 * DS-3:  This component is the "blocking element" that useRunStream auto-scrolls to.
 *        It carries data-testid="inline-question" (SC-4 assertion).
 */

"use client";

import { useEffect, useId, useRef, useState } from "react";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface QuestionChoice {
  value: string;
  label?: string;
}

export interface AskUserCardProps {
  runId: string;
  questionId: string;
  question: string;
  choices?: (QuestionChoice | string)[] | null;
  defaultChoice?: string | null;
  /** If already answered, show the answered state directly */
  answered?: boolean;
  answeredValue?: string | null;
  /** Override the API endpoint for tests */
  answerUrl?: (runId: string, questionId: string) => string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function defaultAnswerUrl(runId: string, questionId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/questions/${encodeURIComponent(questionId)}/answer`;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function AskUserCard({
  runId,
  questionId,
  question,
  choices,
  defaultChoice,
  answered: initialAnswered = false,
  answeredValue,
  answerUrl,
}: AskUserCardProps) {
  const [answered, setAnswered] = useState(initialAnswered);
  const [displayAnswer, setDisplayAnswer] = useState(answeredValue ?? null);
  const [freeText, setFreeText] = useState("");
  const [selectedChoice, setSelectedChoice] = useState(defaultChoice ?? "");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [staleTab, setStaleTab] = useState(false);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  // Two instances of the same question render simultaneously (run-detail sticky
  // card + story stream). A shared radio `name` would merge them into ONE browser
  // radio group and desync checked-state from each instance's React state.
  const instanceId = useId();

  // The engine persists choices as plain strings (run_questions.choices jsonb);
  // older callers pass {value,label} objects. Normalize both shapes — without
  // this, string choices rendered as EMPTY radio labels (unnamed radios, a11y
  // violation caught by e2e Scenario 7).
  const normalizedChoices: QuestionChoice[] | null | undefined = choices?.map((c) =>
    typeof c === "string" ? { value: c, label: c } : c
  );
  const hasChoices = Boolean(normalizedChoices && normalizedChoices.length > 0);

  // DS-3: listen for arth:run:awaiting event to scroll to / pulse this card
  useEffect(() => {
    function handleAwaiting(e: Event) {
      const ce = e as CustomEvent<{ runId: string }>;
      if (ce.detail?.runId !== runId) return;
      cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    window.addEventListener("arth:run:awaiting", handleAwaiting);
    return () => window.removeEventListener("arth:run:awaiting", handleAwaiting);
  }, [runId]);

  // DS-3: listen for arth:run:blocking-event to scroll/pulse
  useEffect(() => {
    function handleBlocking(e: Event) {
      const ce = e as CustomEvent<{ questionId?: string }>;
      if (ce.detail?.questionId !== questionId) return;
      cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      // A11y: move focus to the first interactive element (textarea or radio) when card opens
      const first = cardRef.current?.querySelector<HTMLElement>("textarea, input, button");
      first?.focus();
    }
    window.addEventListener("arth:run:blocking-event", handleBlocking);
    return () => window.removeEventListener("arth:run:blocking-event", handleBlocking);
  }, [questionId]);

  async function handleSubmit() {
    // Read the checked radio from THIS card's DOM rather than React state: an
    // SSE-driven remount can reset state to defaultChoice between the user's
    // click and submit (observed submitting "Cancel run" after choosing
    // Continue — e2e Scenario 7). The DOM reflects what the user actually sees.
    const domChoice = cardRef.current?.querySelector<HTMLInputElement>(
      'input[type="radio"]:checked'
    )?.value;
    const answer = hasChoices ? (domChoice ?? selectedChoice) : freeText.trim();

    if (!answer) {
      setError("An answer is required.");
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      const urlFn = answerUrl ?? defaultAnswerUrl;
      const url = urlFn(runId, questionId);
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(hasChoices ? { answer: { choice: answer } } : { answer }),
      });

      if (res.status === 409 || res.status === 200) {
        // EC-F: idempotent — 409 or 200 with already-answered body
        const data = (await res.json()) as { status?: string };
        if (data.status === "already answered") {
          setStaleTab(true);
          setAnswered(true);
          setDisplayAnswer(answer);
        } else {
          setAnswered(true);
          setDisplayAnswer(answer);
        }
        return;
      }

      if (!res.ok) {
        const body = (await res.json().catch(() => ({ message: "Unknown error" }))) as { message?: string };
        setError(body.message ?? `Error ${res.status}`);
        return;
      }

      setAnswered(true);
      setDisplayAnswer(answer);
    } catch {
      setError("Network error — please try again.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div
      ref={cardRef}
      className="border border-amber-700 bg-amber-950/20 rounded-sm overflow-hidden"
      data-testid="inline-question"
      data-question-id={questionId}
      aria-labelledby={`question-heading-${questionId}`}
      // SC-4: explicitly NO role=dialog
    >
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-amber-800">
        <span className="h-2 w-2 rounded-full bg-amber-400 animate-pulse flex-shrink-0" aria-hidden="true" />
        <span
          id={`question-heading-${questionId}`}
          className="text-xs font-medium text-amber-300 uppercase tracking-wide"
        >Question</span>
        {staleTab && (
          <span className="ml-auto text-xs text-zinc-500">Already answered in another tab</span>
        )}
      </div>

      {/* Question text */}
      <div className="px-3 py-3">
        <p className="text-sm text-zinc-200 leading-relaxed">{question}</p>
      </div>

      {/* Answer area */}
      {answered ? (
        <div className="px-3 pb-3">
          <div className="bg-zinc-900 border border-zinc-700 rounded-sm px-2 py-1.5">
            <p className="text-xs text-zinc-500 mb-0.5">Answered</p>
            <p className="text-sm text-zinc-300">{displayAnswer}</p>
          </div>
        </div>
      ) : (
        <div className="px-3 pb-3 space-y-2">
          {hasChoices ? (
            <fieldset>
              <legend className="sr-only">Choose an answer</legend>
              <div className="space-y-1">
                {normalizedChoices!.map((c, i) => (
                  <label
                    key={`${c.value || c.label || ""}-${i}`}
                    className="flex items-center gap-2 cursor-pointer group"
                  >
                    <input
                      type="radio"
                      name={`question-${questionId}-${instanceId}`}
                      value={c.value}
                      checked={selectedChoice === c.value}
                      onChange={() => setSelectedChoice(c.value)}
                      className="accent-indigo-400"
                    />
                    <span className="text-sm text-zinc-300 group-hover:text-zinc-100">
                      {c.label ?? c.value}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          ) : (
            <textarea
              ref={inputRef}
              value={freeText}
              onChange={(e) => setFreeText(e.target.value)}
              placeholder="Type your answer…"
              rows={3}
              className="w-full resize-none bg-zinc-900 border border-zinc-700 rounded-sm px-2 py-1.5 text-sm text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-indigo-600"
              disabled={isSubmitting}
              onKeyDown={(e) => {
                if (e.key === "Enter" && e.metaKey) {
                  void handleSubmit();
                }
              }}
            />
          )}

          {error && (
            <p className="text-xs text-red-400" role="alert">{error}</p>
          )}

          <div className="flex items-center justify-end">
            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={isSubmitting || (!hasChoices && !freeText.trim())}
              className="px-3 py-1.5 text-xs font-medium rounded-sm bg-amber-700 hover:bg-amber-600 text-white disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
              aria-label="Submit answer to question"
            >
              {isSubmitting ? "Submitting…" : "Submit Answer"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
