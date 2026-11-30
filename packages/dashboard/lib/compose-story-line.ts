import type { AgentNode } from "./queries-agent-dag";
import { summarizeMoves } from "./interpret-unit";

// Pure function — deterministic, no LLM.
export function composeStoryLine(node: AgentNode): string {
  // Thin/empty nodes
  const isThin =
    node.taskSubject === null &&
    node.outcomeSummary === null &&
    node.toolBreakdown.length === 0 &&
    node.filesTouched.length === 0 &&
    node.childAgents.length === 0;

  if (node.kind === "naked") {
    if (isThin) return `Conversation — ${node.spanCount} span${node.spanCount === 1 ? "" : "s"}, no skill or agent invoked.`;
    const parts: string[] = [];
    if (node.toolBreakdown.length > 0) {
      const total = node.toolBreakdown.reduce((s, t) => s + t.count, 0);
      parts.push(`${total} tool call${total === 1 ? "" : "s"}`);
    }
    if (node.filesTouched.length > 0) parts.push(`${node.filesTouched.length} file${node.filesTouched.length === 1 ? "" : "s"} touched`);
    return `Conversation${parts.length ? ` — ${parts.join(", ")}.` : "."}`;
  }

  if (isThin) return "Placeholder — no observable activity recorded.";

  // Action verb by kind
  const verb =
    node.kind === "toolkit-skill" ? `Ran /${node.slug}`
    : node.kind === "claude-skill" ? `Ran /${node.slug}`
    : node.kind === "third-party" ? `Ran /${node.slug} (3rd party)`
    : `Dispatched ${node.slug}`;

  const parts: string[] = [];

  // Top moves in plain language (shared interpreter) — NOT raw tool counts.
  const moves = summarizeMoves(node.toolCounts);
  if (moves.length > 0) {
    const phrase = moves
      .slice(0, 2)
      .map((m) => m.label.charAt(0).toLowerCase() + m.label.slice(1))
      .join(", ");
    parts.push(phrase);
  }

  // Subagents
  if (node.childAgents.length > 0) {
    const types = Array.from(new Set(node.childAgents.map((c) => c.subagentType)));
    parts.push(`dispatching ${node.childAgents.length} agent${node.childAgents.length === 1 ? "" : "s"} (${types.slice(0, 2).join(", ")}${types.length > 2 ? "…" : ""})`);
  }

  // Files
  if (node.filesTouched.length > 0) {
    parts.push(`touching ${node.filesTouched.length} file${node.filesTouched.length === 1 ? "" : "s"}`);
  }

  return `${verb}${parts.length ? " " + parts.join(", ") : ""}.`;
}
