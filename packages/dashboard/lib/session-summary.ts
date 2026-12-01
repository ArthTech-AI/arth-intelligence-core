import "server-only";

import type { SessionAgentDag, AgentNode } from "./queries-agent-dag";

// Compose a one-line "what happened" summary for the session header.
// Deterministic, no LLM. Uses only data already in the DAG.

function fmtDur(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const m = Math.floor(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

function totalSpans(nodes: AgentNode[]): number {
  return nodes.reduce((s, n) => s + n.spanCount, 0);
}

function topToolPhrase(nodes: AgentNode[]): string | null {
  const totals = new Map<string, number>();
  for (const n of nodes) {
    for (const t of n.toolBreakdown) {
      totals.set(t.tool, (totals.get(t.tool) ?? 0) + t.count);
    }
  }
  const top = [...totals.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!top || top[1] < 10) return null;
  return `${top[1]}× ${top[0]}`;
}

function totalFilesTouched(nodes: AgentNode[]): number {
  const set = new Set<string>();
  for (const n of nodes) for (const f of n.filesTouched) set.add(f);
  return set.size;
}

function totalToolErrors(nodes: AgentNode[]): number {
  return nodes.reduce((s, n) => s + n.toolErrorCount, 0);
}

// Classify the session's actual artifact. Returns a tagged value so the caller
// can pick the right verb ("shipped", "modified", "answered", "investigated").
type Artifact =
  | { kind: "commit"; text: string }
  | { kind: "edits"; text: string }
  | { kind: "answer"; text: string }
  | { kind: "investigation"; text: string }
  | null;

function findArtifact(dag: SessionAgentDag): Artifact {
  const nodes = dag.nodes;
  const reversed = [...nodes].reverse();

  // 1. Commit message — outcomeSummary that isn't an "Edited" stub
  for (const n of reversed) {
    const o = n.outcomeSummary;
    if (o && !o.startsWith("Edited ")) {
      return { kind: "commit", text: o };
    }
  }

  // 2. File edits — count Write/Edit/MultiEdit operations across all nodes
  let editOps = 0;
  for (const n of nodes) {
    for (const t of n.toolBreakdown) {
      if (t.tool === "Edit" || t.tool === "Write" || t.tool === "MultiEdit") {
        editOps += t.count;
      }
    }
  }
  if (editOps > 0) {
    const filesN = totalFilesTouched(nodes);
    const filesPhrase = `${filesN} file${filesN === 1 ? "" : "s"}`;
    const editsPhrase = `${editOps} edit${editOps === 1 ? "" : "s"}`;
    return { kind: "edits", text: `${editsPhrase} across ${filesPhrase}` };
  }

  // 3. Final response teaser — Q&A or investigation that yielded a textual answer
  for (const n of reversed) {
    const text = n.responseText ?? n.assistantText;
    if (text && text.length > 10) {
      return { kind: "answer", text: text.length > 90 ? `${text.slice(0, 90).trimEnd()}…` : text };
    }
  }

  // 4. Read-only investigation — files touched but no edits and no answer text
  const filesN = totalFilesTouched(nodes);
  if (filesN > 0) {
    return { kind: "investigation", text: `${filesN} file${filesN === 1 ? "" : "s"} inspected` };
  }

  return null;
}

function artifactPhrase(a: Artifact): string | null {
  if (!a) return null;
  switch (a.kind) {
    case "commit":        return `shipped: "${a.text}"`;
    case "edits":         return a.text;
    case "answer":        return `answered: "${a.text}"`;
    case "investigation": return a.text;
  }
}

export function composeSessionSummary(dag: SessionAgentDag): string {
  const nodes = dag.nodes;
  if (nodes.length === 0) return "No work units recorded.";

  const topLevel = nodes.filter((n) => n.parentNodeId === null);
  const skills = topLevel.filter(
    (n) => n.kind === "toolkit-skill" || n.kind === "claude-skill",
  );
  const totalChildren = topLevel.reduce((s, n) => s + n.childNodeIds.length, 0);
  const errored = dag.status === "errored";

  // While still running — don't compose a post-hoc "what was built" line.
  // Once the session ends (completed or errored), the full narrative below renders.
  if (dag.status === "active") {
    const skillPhrase = skills.length > 0
      ? `${skills.length} skill${skills.length === 1 ? "" : "s"} so far`
      : "no skill yet";
    return `Session in progress — ${skillPhrase}, ${totalSpans(nodes)} spans recorded.`;
  }

  // ─── Lead phrase: how the session ran ──────────────────────────────────────
  let lead: string;

  // Sub-agents dispatched outside any skill are top-level agent nodes.
  const topLevelAgents = topLevel.filter((n) => n.kind === "agent").length;
  const subAgents = totalChildren + topLevelAgents;

  if (skills.length === 0 && subAgents === 0) {
    return `Conversation only — ${totalSpans(nodes)} spans, no skill or agent invoked.`;
  }

  if (skills.length === 0) {
    lead = `Conversation with ${subAgents} sub-agent${subAgents === 1 ? "" : "s"}`;
  } else if (skills.length === 1) {
    const s = skills[0];
    const sub = s.childNodeIds.length > 0
      ? ` with ${s.childNodeIds.length} sub-agent${s.childNodeIds.length === 1 ? "" : "s"}`
      : "";
    lead = `Ran /${s.slug}${sub}`;
  } else if (skills.length === 2) {
    lead = `Ran /${skills[0].slug} then /${skills[1].slug}`;
  } else {
    // 3+ skills — don't list them all, anchor on the entry point
    const subPhrase = totalChildren > 0
      ? `, ${totalChildren} sub-agent${totalChildren === 1 ? "" : "s"}`
      : "";
    lead = `Started with /${skills[0].slug} — ${skills.length} skills${subPhrase}`;
  }

  // ─── Tail phrase: what was built (or what failed) ──────────────────────────
  let tail: string;

  if (errored) {
    const errs = totalToolErrors(nodes);
    const errPhrase = errs > 0 ? `, ${errs} tool failure${errs === 1 ? "" : "s"}` : "";
    tail = `errored after ${fmtDur(dag.totalDurationMs)}${errPhrase}`;
  } else {
    const artifactText = artifactPhrase(findArtifact(dag));
    if (artifactText) {
      tail = artifactText;
    } else {
      const tool = topToolPhrase(nodes);
      tail = tool ?? `${totalSpans(nodes)} spans recorded, no code change`;
    }
  }

  return `${lead} — ${tail}.`;
}

// Extract the project basename from a project_id path. Returns the path
// unchanged if it's already short / not a path.
export function projectBasename(projectId: string | null | undefined): string | null {
  if (!projectId) return null;
  const trimmed = projectId.replace(/[/\\]+$/, "");
  const parts = trimmed.split(/[/\\]/);
  const last = parts[parts.length - 1];
  return last && last.length > 0 ? last : trimmed;
}
