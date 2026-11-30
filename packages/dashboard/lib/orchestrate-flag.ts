/**
 * Two feature flags for the orchestrate tab:
 *
 *   ARTH_ORCHESTRATE_ENABLED       — gates the UI surface (defaults OFF)
 *   ARTH_ORCHESTRATE_OTEL_BRIDGE   — kill switch for spans/traces synthesis (defaults ON)
 *
 * When ARTH_ORCHESTRATE_ENABLED is off (default), the dashboard renders
 * exactly like main today: Hub, sessions, traces, DAG, Story pages —
 * no sidebar 'New Run' button, no /runs nav, no orchestrate tab on
 * project pages, no orchestrate chip on Hub session rows.
 *
 * ARTH_ORCHESTRATE_OTEL_BRIDGE is the kill switch for the in-runner OTel
 * bridge that synthesizes spans/traces/segments/sessions_v1 rows for
 * orchestrate runs (#97). The in-process SDK never exports OTel via OTLP,
 * so without this bridge the run is invisible in Hub/DAG/Story. The bridge
 * is ON by default whenever the runner has a db reference; set
 * ARTH_ORCHESTRATE_OTEL_BRIDGE=0 to disable (e.g., for DB-write debugging).
 *
 * Truthy values: '1', 'true', 'yes', 'on' (case-insensitive).
 * Anything else (including empty string and unset) is false.
 * For the bridge kill switch, the falsy values '0', 'false', 'no', 'off'
 * explicitly disable; anything else (including unset) leaves it enabled.
 */

function isTrue(v: string | undefined): boolean {
  if (!v) return false;
  const s = v.toLowerCase().trim();
  return s === "1" || s === "true" || s === "yes" || s === "on";
}

function isFalse(v: string | undefined): boolean {
  if (!v) return false;
  const s = v.toLowerCase().trim();
  return s === "0" || s === "false" || s === "no" || s === "off";
}

export function orchestrateUiEnabled(): boolean {
  return isTrue(process.env["ARTH_ORCHESTRATE_ENABLED"]);
}

export function orchestrateOtelBridgeEnabled(): boolean {
  return !isFalse(process.env["ARTH_ORCHESTRATE_OTEL_BRIDGE"]);
}
