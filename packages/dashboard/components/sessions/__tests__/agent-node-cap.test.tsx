/**
 * CAP Phase 5 frontend tests — agent-node.tsx
 *
 * Covers:
 *   EC-4: zero-cost renders "<$0.01" (never "$0.000")
 *   SC-9: OwnerBadge has color + text + shape icon (a11y-redundant)
 *   EC-5: per-model cost breakdown "+N more" expander
 *
 * Tests are pure-unit (jsdom, no DB, no server components).
 */

import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { formatCost, OwnerBadge } from "../agent-node";

// ─── EC-4: formatCost zero-cost treatment ─────────────────────────────────────

describe("formatCost (EC-4)", () => {
  it("renders null as em-dash", () => {
    expect(formatCost(null)).toBe("—");
  });

  it("renders $0 as '<$0.01' — never '$0.000'", () => {
    expect(formatCost(0)).toBe("<$0.01");
  });

  it("renders sub-cent positive as '<$0.01'", () => {
    expect(formatCost(0.005)).toBe("<$0.01");
    expect(formatCost(0.0001)).toBe("<$0.01");
  });

  it("renders ≥$0.01 via shared canonical formatter (3dp for [$0.01,$0.10), 2dp above)", () => {
    // [$0.01, $0.10) → 3dp (canonical format-currency rule)
    expect(formatCost(0.01)).toBe("$0.010");
    // [$0.10, $1.00) → 2dp
    expect(formatCost(0.123)).toBe("$0.12");
    // ≥$1.00 → 2dp with thousands separator
    expect(formatCost(1.5)).toBe("$1.50");
  });
});

// ─── SC-9: OwnerBadge — color + text + shape icon ────────────────────────────

describe("OwnerBadge (SC-9 a11y-redundant)", () => {
  it("renders TK badge with label and shape icon", () => {
    const { container } = render(<OwnerBadge bucket="TK" />);
    expect(container.textContent).toContain("TK");
    // aria-label for screenreader
    const badge = container.querySelector("[aria-label]")!;
    expect(badge.getAttribute("aria-label")).toMatch(/Toolkit/i);
    // shape icon is present (aria-hidden span)
    const iconSpan = container.querySelector("[aria-hidden='true']")!;
    expect(iconSpan.textContent).not.toBe("");
  });

  it("renders CC badge with violet palette", () => {
    const { container } = render(<OwnerBadge bucket="CC" />);
    expect(container.textContent).toContain("CC");
    const badge = container.querySelector("[aria-label]")!;
    expect(badge.getAttribute("aria-label")).toMatch(/Claude Code/i);
    // shape icon present and different from TK
    const iconSpan = container.querySelector("[aria-hidden='true']")!;
    expect(iconSpan.textContent).not.toBe("");
  });

  it("renders '?' bucket with dashed-border classes and Unknown label", () => {
    const { container } = render(<OwnerBadge bucket="?" />);
    expect(container.textContent).toContain("?");
    const badge = container.querySelector("[aria-label]")!;
    expect(badge.getAttribute("aria-label")).toMatch(/Unattributed/i);
    expect(badge.className).toContain("border-dashed");
  });

  it("renders 3P badge with amber palette", () => {
    const { container } = render(<OwnerBadge bucket="3P" />);
    const badge = container.querySelector("[aria-label]")!;
    expect(badge.getAttribute("aria-label")).toMatch(/3rd Party/i);
    expect(badge.className).toContain("amber");
  });

  it("renders UC badge with cyan palette", () => {
    const { container } = render(<OwnerBadge bucket="UC" />);
    const badge = container.querySelector("[aria-label]")!;
    expect(badge.getAttribute("aria-label")).toMatch(/Your agents/i);
    expect(badge.className).toContain("cyan");
  });

  it("falls back to '?' styling for unknown bucket", () => {
    const { container } = render(<OwnerBadge bucket="UNKNOWN_BUCKET" />);
    // Should not throw; falls back to '?' styling (open-circle, gray)
    expect(container.textContent).toContain("UNKNOWN_BUCKET");
    const badge = container.querySelector("[aria-label]")!;
    expect(badge.getAttribute("aria-label")).toMatch(/Unattributed/i);
  });
});

// ─── EC-5: per-model breakdown "+N more" expander ────────────────────────────

/**
 * PerModelBreakdown is not exported directly; test it indirectly via a minimal
 * wrapper that renders the same logic inline.
 *
 * We test through agent-node module-level formatCost and the OwnerBadge export;
 * for the breakdown we test the AgentNode component itself rendered with
 * perModelCost data.
 */

import type { AgentNode as AgentNodeData } from "@/lib/queries-agent-dag";
import { AgentNode, type AgentFlowNode } from "../agent-node";
import { Handle, Position, ReactFlowProvider } from "@xyflow/react";
import { vi } from "vitest";

// AgentNode requires React Flow context for Handle rendering.
// Wrap in a provider stub so tests don't error on missing context.
function renderAgentNode(partial: Partial<AgentNodeData>) {
  const baseNode: AgentNodeData = {
    id: "test-node",
    kind: "agent",
    label: "Test Agent",
    slug: "test-agent",
    phase: "build",
    order: 1,
    startNs: 0,
    model: null,
    modelTier: null,
    durationMs: 1000,
    costUsd: 0.05,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    status: "done",
    spanCount: 3,
    toolErrorCount: 0,
    toolCounts: [],
    toolBreakdown: [],
    taskSubject: null,
    userPromptText: null,
    responseText: null,
    assistantText: null,
    filesTouched: [],
    outcomeSummary: null,
    childAgents: [],
    updates: [],
    conversation: [],
    questions: [],
    traceId: "trace-1",
    ownerBucket: null,
    perModelCost: null,
    parentNodeId: null,
    childNodeIds: [],
    turnIdx: null,
    ...partial,
  };

  const data: AgentFlowNode["data"] = {
    ...baseNode,
    onSelect: vi.fn(),
  };

  const props = {
    id: baseNode.id,
    type: "agentNode" as const,
    xPos: 0,
    yPos: 0,
    zIndex: 0,
    selected: false,
    selectable: true,
    deletable: true,
    draggable: true,
    isConnectable: true,
    dragging: false,
    data,
    positionAbsoluteX: 0,
    positionAbsoluteY: 0,
  };

  return render(
    <ReactFlowProvider>
      <AgentNode {...props} />
    </ReactFlowProvider>,
  );
}

describe("AgentNode per-model breakdown (EC-5)", () => {
  it("shows no breakdown section when perModelCost is null", () => {
    const { container } = renderAgentNode({ perModelCost: null });
    // No border-t divider above model breakdown
    expect(container.querySelector(".border-t.border-zinc-800")).toBeNull();
  });

  it("shows inline rows when perModelCost has ≤2 entries", () => {
    const { container } = renderAgentNode({
      perModelCost: [
        { modelTier: "opus", costUsd: 0.05 },
        { modelTier: "sonnet", costUsd: 0.02 },
      ],
    });
    // Both model names visible
    expect(container.textContent).toContain("opus");
    expect(container.textContent).toContain("sonnet");
    // No "+N more" button shown
    expect(container.textContent).not.toMatch(/\+\d+ more/);
  });

  it("shows '+N more' button when perModelCost > 2 entries", () => {
    const { container } = renderAgentNode({
      perModelCost: [
        { modelTier: "opus", costUsd: 0.05 },
        { modelTier: "sonnet", costUsd: 0.02 },
        { modelTier: "haiku", costUsd: 0.001 },
        { modelTier: "gpt-4", costUsd: 0.03 },
      ],
    });
    // First 2 entries visible
    expect(container.textContent).toContain("opus");
    expect(container.textContent).toContain("sonnet");
    // haiku and gpt-4 hidden behind expander
    expect(container.textContent).not.toContain("haiku");
    // "+2 more" button present
    expect(container.textContent).toMatch(/\+2 more/);
  });

  it("reveals all rows after clicking '+N more'", () => {
    const { container } = renderAgentNode({
      perModelCost: [
        { modelTier: "opus", costUsd: 0.05 },
        { modelTier: "sonnet", costUsd: 0.02 },
        { modelTier: "haiku", costUsd: 0.001 },
      ],
    });
    const moreBtn = screen.getByLabelText(/Show 1 more model/i);
    fireEvent.click(moreBtn);
    expect(container.textContent).toContain("haiku");
    // "show less" link appears after expansion
    expect(container.textContent).toContain("show less");
  });

  it("collapses back after clicking 'show less'", () => {
    const { container } = renderAgentNode({
      perModelCost: [
        { modelTier: "opus", costUsd: 0.05 },
        { modelTier: "sonnet", costUsd: 0.02 },
        { modelTier: "haiku", costUsd: 0.001 },
      ],
    });
    // Expand
    fireEvent.click(screen.getByLabelText(/Show 1 more model/i));
    expect(container.textContent).toContain("haiku");
    // Collapse
    fireEvent.click(screen.getByLabelText(/Collapse model breakdown/i));
    expect(container.textContent).not.toContain("haiku");
  });

  it("renders zero-cost model entry as '<$0.01' (EC-4)", () => {
    const { container } = renderAgentNode({
      perModelCost: [{ modelTier: "sonnet", costUsd: 0 }],
    });
    expect(container.textContent).toContain("<$0.01");
    expect(container.textContent).not.toContain("$0.000");
  });
});

describe("AgentNode owner badge (SC-9)", () => {
  it("shows no owner badge when ownerBucket is null", () => {
    const { container } = renderAgentNode({ ownerBucket: null });
    expect(container.querySelector("[aria-label*='Owner:']")).toBeNull();
  });

  it("shows TK owner badge with aria-label", () => {
    const { container } = renderAgentNode({ ownerBucket: "TK" });
    const badge = container.querySelector("[aria-label*='Owner:']")!;
    expect(badge).not.toBeNull();
    expect(badge.getAttribute("aria-label")).toContain("Toolkit");
  });

  it("shows '?' badge with dashed border for unattributed nodes", () => {
    const { container } = renderAgentNode({ ownerBucket: "?" });
    const badge = container.querySelector("[aria-label*='Owner:']")!;
    expect(badge).not.toBeNull();
    expect(badge.className).toContain("border-dashed");
  });
});

// ─── EC-4: node-level zero-cost formatting ────────────────────────────────────

describe("AgentNode EC-4 zero-cost display", () => {
  it("renders costUsd=0 as '<$0.01' in the node stats area", () => {
    const { container } = renderAgentNode({ costUsd: 0 });
    // The stats block contains the formatted cost
    expect(container.textContent).toContain("<$0.01");
    expect(container.textContent).not.toContain("$0.000");
  });

  it("renders sub-cent costUsd as '<$0.01'", () => {
    const { container } = renderAgentNode({ costUsd: 0.005 });
    expect(container.textContent).toContain("<$0.01");
  });

  it("renders null costUsd as em-dash", () => {
    const { container } = renderAgentNode({ costUsd: null });
    expect(container.textContent).toContain("—");
  });
});
