/**
 * Edition contract: the core edition refuses team-only settings (D6/D7/D9).
 *
 * Pure and dependency-free so the engine, the CLI and the container entrypoint
 * check can all share ONE implementation. Values are never printed: each key
 * line shows only the RULE that tripped (`(true)`, `(set)`, ...), never the
 * value, so a secret in an env var can't leak into a log.
 */

export type Edition = "core" | "team";

/** EX_CONFIG: same exit code on every surface that refuses to start. */
export const EXIT_CONFIG_REFUSED = 78;

export type Env = Readonly<Record<string, string | undefined>>;

export interface TeamKeyHit {
  key: string;
  /** Where the key was found, e.g. "docker-compose.yml: services.arth". CLI only. */
  where?: string;
}

export interface TeamKeyRule {
  key: string;
  /** Human-readable tripping rule shown in the refusal block (never the value). */
  rule: string;
  /** Receives the trimmed, non-empty value. */
  trips: (v: string) => boolean;
}

const SET = "set";

/** D7, verbatim. Empty/whitespace counts as unset. Order is the output order. */
export const TEAM_KEYS: readonly TeamKeyRule[] = [
  { key: "AUTH_ENABLED", rule: "true", trips: (v) => v.toLowerCase() === "true" },
  { key: "ARTH_ADMIN_TOKEN", rule: SET, trips: () => true },
  { key: "AUTH_JWT_SECRET", rule: SET, trips: () => true },
  { key: "AUTH_JWT_AUDIENCE", rule: SET, trips: () => true },
  { key: "AUTH_PRINCIPALS_JSON", rule: SET, trips: () => true },
  {
    key: "DEPLOYMENT",
    rule: "cloud or production",
    trips: (v) => ["cloud", "production"].includes(v.toLowerCase()),
  },
  {
    // Same truthy set as the team cloud-flag.ts isTrue().
    key: "ARTH_CLOUD_RUNS_ENABLED",
    rule: "on",
    trips: (v) => ["1", "true", "yes", "on"].includes(v.toLowerCase()),
  },
];

/** Outbound client credentials. They never trip the refusal (D7). */
export const CORE_CLIENT_KEYS = [
  "ARTH_OTEL_TOKEN",
  "ARTH_MEMORY_JWT_SECRET",
  "ENGINE_AUTH_TOKEN",
] as const;

/** Team keys present in `env`, in TEAM_KEYS order. Values are trimmed before testing. */
export function teamKeyHits(env: Env): TeamKeyHit[] {
  const hits: TeamKeyHit[] = [];
  for (const { key, trips } of TEAM_KEYS) {
    const raw: unknown = env[key];
    if (typeof raw !== "string") continue; // ignore non-string values instead of throwing
    const value = raw.trim();
    if (value !== "" && trips(value)) hits.push({ key });
  }
  return hits;
}

const RULE_BY_KEY: ReadonlyMap<string, string> = new Map(TEAM_KEYS.map((k) => [k.key, k.rule]));

const MAX_WHERE_LENGTH = 200;
// C0 (incl. \r \n \t, ESC) + DEL + C1 control characters, and the Unicode
// zero-width / bidi format characters that can reorder or hide text
// (U+200B-U+200F, U+202A-U+202E, U+2066-U+2069).
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

/** `where` can come from an untrusted repo's files: strip control chars and cap its length. */
function sanitizeWhere(where: string): string {
  const clean = where.replace(CONTROL_CHARS, "");
  return clean.length > MAX_WHERE_LENGTH ? `${clean.slice(0, MAX_WHERE_LENGTH)}...` : clean;
}

/**
 * The D6/D9 refusal block. Lists keys and their tripping rule, never values.
 * Only keys in TEAM_KEYS are printed; anything else is dropped, never echoed.
 */
export function formatTeamKeyRefusal(hits: readonly TeamKeyHit[]): string {
  const lines: string[] = [];
  for (const h of hits) {
    const rule = RULE_BY_KEY.get(h.key);
    if (rule === undefined) continue;
    const where = typeof h.where === "string" ? sanitizeWhere(h.where) : "";
    lines.push(`  ${h.key}  (${rule})${where ? `  [${where}]` : ""}`);
  }
  return [
    "error: team settings found, but this is the core edition.",
    ...lines,
    "Remove these from your environment or config, or use the team image. Your data is untouched.",
  ].join("\n");
}

/** The refusal block for `env`, or null when nothing trips. */
export function teamKeyRefusal(env: Env): string | null {
  const hits = teamKeyHits(env);
  return hits.length > 0 ? formatTeamKeyRefusal(hits) : null;
}

/** EC-6 / D2: team files are partially present. `what` should be actionable. */
export function halfInstalledMessage(what: string): string {
  return `error: team edition files are incomplete: ${what}. Reinstall the team image, or use the core image to run without team features.`;
}
