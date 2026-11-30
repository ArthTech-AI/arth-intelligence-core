// Legacy cost labelling (F4). The Run Explorer's list-price figure is the
// headline. Every dollar figure derived from the legacy tier-rate table
// (MODEL_COSTS / native cost metrics / turn_cost_facts) is secondary and must
// say so. Two helpers keep that uniform:
//   <LegacyCost>{formatted}</LegacyCost>  - JSX text; adds an sr-only label and a
//                                           visible marker (or full label).
//   legacyText(formatted)                 - strings used in title/aria-label/sentences.
// <LegacyCost> labels its content whether or not it contains a "$" (a bare "—" next to
// a legacy column is still a legacy-rate figure that is absent).

export const LEGACY_LABEL = "legacy tier rate";

const hasDollar = (s: string): boolean => s.includes("$");

export function legacyText(formatted: string): string {
  return hasDollar(formatted) ? `${formatted} (${LEGACY_LABEL})` : formatted;
}

export function LegacyCost({
  children,
  variant = "compact",
}: {
  children: string;
  /** "full" prints the label; "compact" prints a marker with the label in sr-only text and title. */
  variant?: "compact" | "full";
}) {
  return (
    <span data-legacy-cost="true">
      {children}
      <span className="sr-only"> ({LEGACY_LABEL})</span>
      {variant === "full" ? (
        <span aria-hidden="true" className="ml-1 text-[10px] font-normal text-zinc-400">
          {LEGACY_LABEL}
        </span>
      ) : (
        <span aria-hidden="true" title={LEGACY_LABEL} className="ml-0.5 text-[9px] font-normal text-zinc-400">
          †
        </span>
      )}
    </span>
  );
}

/**
 * For free-form strings that MAY embed a legacy dollar figure (server-built insight
 * text, an LLM explanation): label the whole string when it contains a "$", else
 * render it unchanged.
 */
export function LegacyIfCost({ children }: { children: string }) {
  return children.includes("$") ? <LegacyCost>{children}</LegacyCost> : <>{children}</>;
}
