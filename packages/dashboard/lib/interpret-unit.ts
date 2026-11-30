// ─── interpret-unit ───────────────────────────────────────────────────────────
// Deterministic interpretation layer (Approach A). Turns a work unit's raw tool
// counts into plain-language "how it navigated the ask" phrases.
//
// ACCURACY GUARANTEE: every phrase is derived from real counts on the node — this
// module never invents activity. Tools with no recognised category fall through to
// a literal "Used <tool>" so nothing is silently dropped or fabricated. This is the
// grounded fact-set that the optional LLM narrative (Approach B) is constrained to.

import type { AgentNode } from "./queries-agent-dag";

export interface UnitInterpretation {
  /** One-line "what this was" — kind + slug + agent count. */
  headline: string;
  /** Plain-language moves, ordered by call volume (most significant first). */
  navigation: NavigationMove[];
  /** The ask (verbatim user prompt / task subject), if any. */
  ask: string | null;
  /** The outcome (final response / summary), if any. */
  outcome: string | null;
}

export interface NavigationMove {
  /** Human-readable move, e.g. "Searched the web". */
  label: string;
  /** Total tool calls behind this move (real count). */
  count: number;
  /** The underlying tool names (for the raw drill-down / tooltip). */
  tools: string[];
}

// Tool → intent category. Order of categories here is the display priority when
// counts tie. Names matched case-insensitively; prefix/substring rules cover
// plugin-namespaced and KB tools without an exhaustive list (scale/reliability).
interface Category {
  key: string;
  label: string;
  match: (tool: string) => boolean;
}

const CATEGORIES: Category[] = [
  { key: "kb",       label: "Consulted the knowledge base", match: (t) => /(^|[:_-])kb($|[:_-])|knowledge|graph-?rag|memory/i.test(t) },
  { key: "web",      label: "Searched the web",             match: (t) => /^web(search|fetch)$/i.test(t) },
  { key: "explore",  label: "Explored the codebase",        match: (t) => /^(read|glob|grep|ls)$/i.test(t) },
  { key: "edit",     label: "Edited files",                 match: (t) => /^(edit|write|multiedit|notebookedit)$/i.test(t) },
  { key: "shell",    label: "Ran shell commands",           match: (t) => /^bash$/i.test(t) },
  { key: "team",     label: "Coordinated a sub-agent team", match: (t) => /^(sendmessage|team(create|delete)|task(create|update|list|get)|asksubagent)$/i.test(t) },
  { key: "dispatch", label: "Dispatched sub-agents",        match: (t) => /^(agent|task)$/i.test(t) },
  { key: "toolsearch", label: "Searched available tools",   match: (t) => /^toolsearch$/i.test(t) },
  { key: "plan",     label: "Planned / asked for input",    match: (t) => /^(exitplanmode|enterplanmode|askuserquestion)$/i.test(t) },
  { key: "schedule", label: "Scheduled follow-ups",         match: (t) => /^(schedulewakeup|cron(create|delete|list)|remotetrigger)$/i.test(t) },
];

function categorize(tool: string): Category | null {
  for (const c of CATEGORIES) if (c.match(tool)) return c;
  return null;
}

function fmtHeadline(node: AgentNode): string {
  const n = node.childAgents.length || node.childNodeIds.length;
  const agentPhrase =
    n > 0 ? ` with ${n} sub-agent${n === 1 ? "" : "s"}` : "";
  switch (node.kind) {
    case "toolkit-skill": return `Ran the /${node.slug} toolkit skill${agentPhrase}.`;
    case "claude-skill":  return `Ran the /${node.slug} skill${agentPhrase}.`;
    case "third-party":   return `Ran the /${node.slug} third-party plugin skill${agentPhrase}.`;
    case "agent":         return `The ${node.slug} sub-agent ran${agentPhrase}.`;
    case "naked":
      // A pure-lifecycle unit (session start + instruction loading, no prompt/tools)
      // is session bootstrap, not a conversation — label it honestly.
      return node.toolCounts.length === 0 && !node.userPromptText
        ? `Session start — bootstrap only (no skill, prompt, or tools).`
        : `Direct conversation — no skill invoked.`;
  }
}

/**
 * Categorise raw tool counts into plain-language moves, ordered by call volume.
 * Pure + reusable — used both by the detail pane and the DAG node box so the
 * "what it did" language is identical everywhere. No hallucination: unknown tools
 * surface literally as "Used <tool>".
 */
export function summarizeMoves(toolCounts: ReadonlyArray<{ tool: string; n: number }>): NavigationMove[] {
  const byCat = new Map<string, NavigationMove>();
  const uncategorized: NavigationMove[] = [];

  for (const { tool, n } of toolCounts) {
    if (!tool || n <= 0) continue;
    const cat = categorize(tool);
    if (cat) {
      const m = byCat.get(cat.key);
      if (m) {
        m.count += n;
        m.tools.push(tool);
      } else {
        byCat.set(cat.key, { label: cat.label, count: n, tools: [tool] });
      }
    } else {
      uncategorized.push({ label: `Used ${tool}`, count: n, tools: [tool] });
    }
  }

  return [...byCat.values(), ...uncategorized].sort((a, b) => b.count - a.count);
}

/**
 * Deterministically interpret a work unit into plain-language moves.
 * Pure function — no I/O, fully testable, no hallucination possible.
 */
export function interpretUnit(node: AgentNode): UnitInterpretation {
  const navigation = summarizeMoves(node.toolCounts);

  // Append a files move when files were touched but no edit category captured it
  // (e.g. read-only inspection that still touched files).
  if (node.filesTouched.length > 0 && !navigation.some((m) => m.label === "Edited files")) {
    navigation.push({
      label: `Inspected ${node.filesTouched.length} file${node.filesTouched.length === 1 ? "" : "s"}`,
      count: node.filesTouched.length,
      tools: [],
    });
  }

  return {
    headline: fmtHeadline(node),
    navigation,
    ask: node.userPromptText ?? node.taskSubject ?? null,
    outcome: node.responseText ?? node.assistantText ?? node.outcomeSummary ?? null,
  };
}
