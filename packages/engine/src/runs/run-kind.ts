/**
 * Run-kind discriminator: tells cloud runs apart from ordinary runs by the
 * `runs.options.kind` jsonb field. Pure and dependency-free, so core code can
 * classify a run without importing the cloud-run machinery.
 */

export type CloudRunKind = "cloud-calibrate" | "cloud-planning";

export const CLOUD_RUN_KINDS: readonly CloudRunKind[] = [
  "cloud-calibrate",
  "cloud-planning",
] as const;

export function isCloudRunKind(v: unknown): v is CloudRunKind {
  return v === "cloud-calibrate" || v === "cloud-planning";
}

/** Read the cloud kind out of a runs.options jsonb, or null for a non-cloud run. */
export function cloudKindOf(options: Record<string, unknown> | null | undefined): CloudRunKind | null {
  const k = options?.["kind"];
  return isCloudRunKind(k) ? k : null;
}

/** True when a runs.options jsonb belongs to a cloud run. */
export function isCloudRun(options: Record<string, unknown> | null | undefined): boolean {
  return cloudKindOf(options) !== null;
}
