/**
 * ask-arth-panel.tsx — Side panel chat with the Ask-Arth meta-agent (DS-13).
 *
 * GET  /api/runs/:id/context — read-only context bundle (plan, state, narration, spans).
 * POST /api/runs/:id/ask-arth { question, threadId? } — Sonnet meta-agent responds.
 * Renders propose_amendment suggestions as actionable cards → DS-14 flow.
 *
 * Read-only tools only — no write tools for this agent.
 */

"use client";

import { useState, useRef, useEffect } from "react";

// ─── Types ────────────────────────────────────────────────────────────────────

interface AskArthMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  proposedAmendment?: ProposedAmendment | null;
}

interface ProposedAmendment {
  diff: string;
  summary: string;
}

export interface AskArthPanelProps {
  runId: string;
  /** Called when user accepts a proposed amendment (DS-14) */
  onAmendProposed?: (diff: string, summary: string) => void;
  /** Override URLs for tests */
  contextUrl?: (runId: string) => string;
  askUrl?: (runId: string) => string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function defaultContextUrl(runId: string) { return `/api/runs/${encodeURIComponent(runId)}/context`; }
function defaultAskUrl(runId: string) { return `/api/runs/${encodeURIComponent(runId)}/ask-arth`; }

// ─── Proposed amendment card ──────────────────────────────────────────────────

function AmendmentCard({
  amendment,
  onAccept,
}: {
  amendment: ProposedAmendment;
  onAccept: () => void;
}) {
  const [showDiff, setShowDiff] = useState(false);

  return (
    <div className="border border-indigo-700 bg-indigo-950/20 rounded-sm overflow-hidden mt-2">
      <div className="flex items-center gap-2 px-2 py-1.5 border-b border-indigo-800">
        <span className="text-xs font-medium text-indigo-300 uppercase tracking-wide">Proposed amendment</span>
      </div>
      <div className="px-2 py-2">
        <p className="text-xs text-zinc-300 mb-2">{amendment.summary}</p>
        <button
          type="button"
          className="text-xs text-zinc-500 hover:text-zinc-300 underline mb-2 block"
          onClick={() => setShowDiff((v) => !v)}
        >
          {showDiff ? "Hide diff" : "Show diff"}
        </button>
        {showDiff && (
          <pre className="text-xs font-mono text-zinc-400 bg-zinc-950 p-2 rounded-sm overflow-x-auto whitespace-pre-wrap max-h-40">
            {amendment.diff}
          </pre>
        )}
        <button
          type="button"
          onClick={onAccept}
          className="mt-2 px-2 py-1 text-xs font-medium rounded-sm bg-indigo-700 hover:bg-indigo-600 text-white focus-visible:outline focus-visible:outline-indigo-500 transition-colors"
          aria-label="Apply this amendment"
        >
          Open in plan editor
        </button>
      </div>
    </div>
  );
}

// ─── Main ─────────────────────────────────────────────────────────────────────

export function AskArthPanel({ runId, onAmendProposed, contextUrl, askUrl }: AskArthPanelProps) {
  const [messages, setMessages] = useState<AskArthMessage[]>([]);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [contextLoaded, setContextLoaded] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  // Pre-load context on mount
  useEffect(() => {
    const urlFn = contextUrl ?? defaultContextUrl;
    fetch(urlFn(runId))
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data) setContextLoaded(true);
      })
      .catch(() => { /* non-fatal */ });
  }, [runId, contextUrl]);

  // Auto-scroll
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);

  async function sendMessage() {
    const q = input.trim();
    if (!q || isLoading) return;

    const userMsg: AskArthMessage = {
      id: `user-${Date.now()}`,
      role: "user",
      content: q,
    };
    setMessages((prev) => [...prev, userMsg]);
    setInput("");
    setIsLoading(true);
    setError(null);

    try {
      const urlFn = askUrl ?? defaultAskUrl;
      const res = await fetch(urlFn(runId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: q, threadId }),
      });

      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string };
        setError(data.message ?? `Error ${res.status}`);
        return;
      }

      const data = (await res.json()) as {
        answer: string;
        threadId: string;
        proposedAmendment?: ProposedAmendment | null;
      };

      if (data.threadId) setThreadId(data.threadId);

      const assistantMsg: AskArthMessage = {
        id: `assistant-${Date.now()}`,
        role: "assistant",
        content: data.answer,
        proposedAmendment: data.proposedAmendment ?? null,
      };
      setMessages((prev) => [...prev, assistantMsg]);
    } catch {
      setError("Network error — could not reach Ask-Arth.");
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <div
      className="flex flex-col h-full min-h-0 bg-zinc-950 border border-zinc-800 rounded-sm overflow-hidden"
      data-testid="ask-arth-panel"
    >
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-zinc-800 flex-shrink-0">
        <span className="text-xs font-medium text-zinc-300 uppercase tracking-wide">Ask Arth</span>
        {contextLoaded && (
          <span className="text-xs text-zinc-600">· has run context</span>
        )}
      </div>

      {/* Messages */}
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3 min-h-0">
        {messages.length === 0 && (
          <p className="text-xs text-zinc-600 italic">
            Ask anything about this run — "what&apos;s going on?", "why this approach?", "will this break X?"
          </p>
        )}

        {messages.map((msg) => (
          <div key={msg.id} className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}>
            <div
              className={`max-w-[85%] rounded-sm px-2.5 py-1.5 text-xs leading-relaxed ${
                msg.role === "user"
                  ? "bg-indigo-900/50 text-indigo-200 border border-indigo-800"
                  : "bg-zinc-800 text-zinc-300"
              }`}
            >
              {msg.content}
              {msg.role === "assistant" && msg.proposedAmendment && (
                <AmendmentCard
                  amendment={msg.proposedAmendment}
                  onAccept={() => onAmendProposed?.(msg.proposedAmendment!.diff, msg.proposedAmendment!.summary)}
                />
              )}
            </div>
          </div>
        ))}

        {isLoading && (
          <div className="flex justify-start">
            <div className="bg-zinc-800 rounded-sm px-2.5 py-1.5 text-xs text-zinc-500 italic">
              Arth is thinking&hellip;
            </div>
          </div>
        )}

        {error && (
          <p className="text-xs text-red-400" role="alert">{error}</p>
        )}

        <div ref={bottomRef} aria-hidden="true" />
      </div>

      {/* Input */}
      <div className="flex-shrink-0 border-t border-zinc-800 px-3 py-2 flex items-end gap-2">
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Ask about this run…"
          rows={2}
          className="flex-1 resize-none bg-zinc-900 border border-zinc-700 rounded-sm px-2 py-1.5 text-xs text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-indigo-600"
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.metaKey) {
              void sendMessage();
            }
          }}
          aria-label="Ask Arth a question"
          disabled={isLoading}
        />
        <button
          type="button"
          onClick={() => void sendMessage()}
          disabled={isLoading || !input.trim()}
          className="px-2.5 py-1.5 text-xs font-medium rounded-sm bg-indigo-700 hover:bg-indigo-600 text-white disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-indigo-500 transition-colors flex-shrink-0"
          aria-label="Send question to Ask Arth"
        >
          Send
        </button>
      </div>
    </div>
  );
}
