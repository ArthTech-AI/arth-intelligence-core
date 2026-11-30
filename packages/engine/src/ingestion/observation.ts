/** Observational hook receipts carry activity, not execution or outcome proof. */
export function isObserveOnly(attributes: Record<string, unknown> | null | undefined): boolean {
  const value = attributes?.["arth.observe_only"];
  return value === true || value === "true";
}
