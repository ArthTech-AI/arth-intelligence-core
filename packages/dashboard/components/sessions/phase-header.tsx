import type { SessionAgentDag } from "@/lib/queries-agent-dag";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PhaseHeaderProps {
  phases: SessionAgentDag["phases"];
}

type PhaseStatus = "pending" | "active" | "done" | "error";

// ─── Helpers ──────────────────────────────────────────────────────────────────

const STATUS_STYLES: Record<PhaseStatus, { dot: string; label: string; text: string }> = {
  done:    { dot: "bg-emerald-500",  label: "Done",    text: "text-emerald-400"  },
  active:  { dot: "bg-blue-400 animate-throb-dot shadow-[0_0_8px_rgba(96,165,250,0.6)]", label: "Active",  text: "text-blue-400"    },
  pending: { dot: "bg-zinc-600",     label: "Pending", text: "text-zinc-500"     },
  error:   { dot: "bg-red-500",      label: "Error",   text: "text-red-400"      },
};

const PHASE_LABELS: Record<string, string> = {
  discover: "Discover",
  plan:     "Plan",
  build:    "Build",
  test:     "Test",
  review:   "Review",
  other:    "Other",
};

function PhaseColumn({ name, status, agentCount }: { name: string; status: PhaseStatus; agentCount: number }) {
  const styles = STATUS_STYLES[status];
  return (
    <div className="flex items-center gap-2 px-3 py-1.5 rounded-sm bg-zinc-900 border border-zinc-800">
      <span className={`inline-block h-2 w-2 rounded-full flex-shrink-0 ${styles.dot}`} />
      <span className="text-xs font-medium text-zinc-300">{PHASE_LABELS[name] ?? name}</span>
      <span className={`text-xs ${styles.text}`}>• {styles.label}</span>
      {agentCount > 0 && (
        <span className="text-[10px] text-zinc-600 ml-1">{agentCount}</span>
      )}
    </div>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────

export function PhaseHeader({ phases }: PhaseHeaderProps) {
  const orderedPhases: Array<keyof typeof phases> = ["discover", "plan", "build", "test", "review"];

  return (
    <div className="flex items-center gap-2 flex-wrap" role="list" aria-label="Phase status">
      {orderedPhases.map((phase) => {
        const summary = phases[phase];
        if (!summary) return null;
        return (
          <div key={phase} role="listitem">
            <PhaseColumn
              name={phase}
              status={summary.status}
              agentCount={summary.agentCount}
            />
          </div>
        );
      })}
      {phases.other && phases.other.agentCount > 0 && (
        <div role="listitem">
          <PhaseColumn
            name="other"
            status={phases.other.status}
            agentCount={phases.other.agentCount}
          />
        </div>
      )}
    </div>
  );
}
