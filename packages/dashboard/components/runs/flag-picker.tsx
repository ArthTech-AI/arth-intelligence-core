/**
 * flag-picker.tsx — Per-phase flag controls.
 *
 * US-7 (P0):  Structured UI for per-phase mode flags.
 * SC-12:      Rejects non-registry values — only flags present in flagRegistry
 *             can be selected. Unknown flags cannot be entered through the UI.
 * DS-12:      Per-flag tooltip text comes from registry flag.description.
 * EC-J:       Only renders flags for phases present in the plan; does NOT render
 *             flags for all registry phases if a phase is absent from the plan.
 */

"use client";

import { PHASE_DISPLAY_LABEL, type DbPhase } from "./run-tokens";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface FlagDefinition {
  name: string;
  description: string;
  type: "boolean" | "radio";
  /** For radio flags: sibling flag names that conflict with this one */
  conflictsWith?: string[];
  /** Default to enabled */
  default?: boolean;
  /** Radio group name */
  group?: string;
}

export interface PhaseFlagRegistry {
  phase: DbPhase;
  flags: FlagDefinition[];
}

export interface FlagPickerProps {
  /** Only phases present in the plan (EC-J — no phantom phase flags) */
  presentPhases: DbPhase[];
  registry: PhaseFlagRegistry[];
  /** Current selections: phase → flag names */
  selections: Record<string, string[]>;
  onChange: (phase: DbPhase, flags: string[]) => void;
  readOnly?: boolean;
}

// ─── Phase flags section ──────────────────────────────────────────────────────

function PhaseFlagsSection({
  registry,
  selections,
  onChange,
  readOnly,
}: {
  registry: PhaseFlagRegistry;
  selections: string[];
  onChange: (flags: string[]) => void;
  readOnly: boolean;
}) {
  const { phase, flags } = registry;

  if (flags.length === 0) return null;

  const label = PHASE_DISPLAY_LABEL[phase] ?? phase;

  function toggleFlag(flagName: string, flagDef: FlagDefinition) {
    if (readOnly) return;

    const selected = new Set(selections);
    const isSelected = selected.has(flagName);

    if (flagDef.type === "radio" && flagDef.group) {
      // Radio: deselect all flags in same group, then select this one
      const siblings = flags.filter((f) => f.group === flagDef.group).map((f) => f.name);
      for (const s of siblings) selected.delete(s);
      if (!isSelected) selected.add(flagName);
    } else {
      // Boolean toggle
      if (isSelected) {
        selected.delete(flagName);
      } else {
        // Remove any conflicting flags
        if (flagDef.conflictsWith) {
          for (const c of flagDef.conflictsWith) selected.delete(c);
        }
        selected.add(flagName);
      }
    }

    onChange(Array.from(selected));
  }

  function isFlagDisabled(flagDef: FlagDefinition): boolean {
    if (!flagDef.conflictsWith) return false;
    return flagDef.conflictsWith.some((c) => selections.includes(c));
  }

  return (
    <div className="space-y-1.5">
      <p className="text-xs font-medium text-zinc-400 uppercase tracking-wide">{label}</p>
      <div className="space-y-1">
        {flags.map((flagDef) => {
          const isSelected = selections.includes(flagDef.name);
          const isDisabled = readOnly || isFlagDisabled(flagDef);
          const inputType = flagDef.type === "radio" ? "radio" : "checkbox";

          return (
            <label
              key={flagDef.name}
              className={`flex items-start gap-2 cursor-pointer group ${isDisabled ? "opacity-40 cursor-not-allowed" : ""}`}
              title={flagDef.description}
            >
              <input
                type={inputType}
                name={flagDef.type === "radio" ? `${phase}-${flagDef.group ?? "flags"}` : undefined}
                checked={isSelected}
                onChange={() => toggleFlag(flagDef.name, flagDef)}
                disabled={isDisabled}
                className="mt-0.5 accent-indigo-400 flex-shrink-0"
                aria-label={`${flagDef.name}: ${flagDef.description}`}
                data-testid={`flag-${phase}-${flagDef.name}`}
              />
              <span className="text-xs text-zinc-300 group-hover:text-zinc-100 leading-snug">
                <span className="font-mono text-indigo-300">{flagDef.name}</span>
                <span className="text-zinc-500 ml-1">{flagDef.description}</span>
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );
}

// ─── Main export ──────────────────────────────────────────────────────────────

export function FlagPicker({ presentPhases, registry, selections, onChange, readOnly = false }: FlagPickerProps) {
  // EC-J: filter registry to only phases present in the plan
  const filteredRegistry = registry.filter((r) => presentPhases.includes(r.phase));

  if (filteredRegistry.length === 0) {
    return (
      <p className="text-xs text-zinc-600">No flags available for the current plan phases.</p>
    );
  }

  return (
    <div className="space-y-4" data-testid="flag-picker">
      {filteredRegistry.map((r) => (
        <PhaseFlagsSection
          key={r.phase}
          registry={r}
          selections={selections[r.phase] ?? []}
          onChange={(flags) => onChange(r.phase, flags)}
          readOnly={readOnly}
        />
      ))}
      {readOnly && (
        <p className="text-xs text-zinc-600 italic">Flag editing available before plan approval.</p>
      )}
    </div>
  );
}
