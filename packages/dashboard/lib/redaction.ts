/**
 * redaction.ts — pure-function redactor for the diagnostic bundle export.
 *
 * Scope (per plan/spec):
 *   1. Strip values from span attribute keys matching /^(content|message|prompt|text)$/i
 *   2. Replace API key patterns in all string values with [REDACTED]
 *   3. Produce a RedactionManifest listing which keys/patterns fired and row counts.
 *
 * Limitation (accepted, documented in PR): span data emitted under non-standard
 * keys (e.g. "user_input", "chat") will not be caught by the key-list pass.
 * This is single-user local-dev tooling; a full allowlist mode is a follow-up.
 */

// ─── Types ────────────────────────────────────────────────────────────────────

export interface RedactionManifest {
  /** Keys whose entire value was replaced with "[REDACTED]" (key-list pass). */
  redactedKeys: Array<{ key: string; rowCount: number }>;
  /** API-key-pattern hits found in text values (value-level pass). */
  redactedPatterns: Array<{ pattern: string; hitCount: number }>;
  totalRowsAffected: number;
}

export interface RedactionResult<T> {
  data: T;
  manifest: RedactionManifest;
}

// ─── Internals ────────────────────────────────────────────────────────────────

/** Keys whose entire value should be replaced. Case-insensitive. */
const SENSITIVE_KEY_RE = /^(content|message|prompt|text)$/i;

/**
 * FIX-3: Secret-bearing key names — DATABASE_URL, tokens, secrets, passwords, etc.
 * Matched against the full key name, case-insensitive.
 * Catches:
 *   - Exact env var names: DATABASE_URL, ENGINE_URL, REDIS_URL, ARTH_ADMIN_TOKEN
 *   - Standalone: password, secret, token
 *   - Suffix patterns: *_token, *_secret, *_password, *_api_key, *_private_key,
 *     *_access_key, *_secret_key (narrowed — generic "_key" suffix excluded to
 *     avoid false positives on e.g. "other_key", "primary_key").
 */
const SECRET_KEY_RE =
  /^(database_url|engine_url|engine_otlp_url|redis_url|arth_admin_token|password|secret|token|.*_token|.*_secret|.*_password|.*_api_key|.*_private_key|.*_access_key|.*_secret_key|private_key|api_key|access_key|secret_key)$/i;

/** API key value patterns (partial list — catches the most common secrets). */
const API_KEY_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "openai-sk", re: /sk-[A-Za-z0-9]{20,}/g },
  { name: "github-pat", re: /ghp_[A-Za-z0-9]{36}/g },
  { name: "slack-bot", re: /xoxb-[A-Za-z0-9-]+/g },
  { name: "anthropic-sk", re: /sk-ant-[A-Za-z0-9-_]{20,}/g },
  { name: "aws-access-key", re: /AKIA[A-Z0-9]{16}/g },
  { name: "generic-bearer", re: /Bearer\s+[A-Za-z0-9\-._~+/]{20,}/g },
];

/**
 * FIX-3: Connection-string value regex — redacts the userinfo portion (user:pass@host)
 * from postgres://, postgresql://, redis://, mysql:// URLs.
 * Also catches standalone passwords/credentials embedded in DSNs.
 */
const CONNECTION_STRING_RE = /(?:postgresql?|redis|mysql):\/\/[^@\s]*:[^@\s]*@/gi;

/**
 * Scrub a single string value for API key patterns and connection strings.
 * Returns [scrubbed, hitCount].
 */
function scrubApiKeys(value: string): [string, number] {
  let result = value;
  let hits = 0;

  // FIX-3: Redact connection-string userinfo (user:pass@) before other patterns.
  CONNECTION_STRING_RE.lastIndex = 0;
  result = result.replace(CONNECTION_STRING_RE, (m) => {
    hits++;
    // Preserve the scheme prefix up to ://, replace credentials with [REDACTED]@
    const schemeEnd = m.indexOf("://") + 3;
    return m.slice(0, schemeEnd) + "[REDACTED]@";
  });
  CONNECTION_STRING_RE.lastIndex = 0;

  for (const { re } of API_KEY_PATTERNS) {
    // Reset lastIndex in case the regex was reused.
    re.lastIndex = 0;
    const before = result;
    result = result.replace(re, (m) => {
      hits++;
      return "[REDACTED]".padEnd(m.length, " ").trimEnd();
    });
    re.lastIndex = 0;
    if (result !== before) {
      // count is already accumulated by the replace callback above
    }
  }
  return [result, hits];
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Redact an array of span attribute records in-place (returns new deep copies).
 *
 * Each element is a `Record<string, unknown>` as stored in spans.attributes JSONB.
 * Three passes applied recursively at every nesting depth:
 *   Pass 1 — sensitive key-list: keys matching SENSITIVE_KEY_RE → "[REDACTED]"
 *   Pass 1b — secret key-list (FIX-3): keys matching SECRET_KEY_RE → "[REDACTED]"
 *   Pass 2 — value text scan: remaining string values scanned for API key patterns.
 *
 * FIX-8: previously did a shallow { ...attrs } copy and typeof === "string" check,
 * so nested objects like { tool_input: { api_key: "sk-..." } } leaked.
 * Now recursively walks every nested object at all depths.
 */
export function redactSpanAttributes(
  rows: Array<Record<string, unknown>>,
): RedactionResult<Array<Record<string, unknown>>> {
  const keyCountMap = new Map<string, number>();
  const patternHitMap = new Map<string, number>();
  let totalRowsAffected = 0;

  function walkAttrs(obj: Record<string, unknown>): { result: Record<string, unknown>; affected: boolean } {
    const out: Record<string, unknown> = {};
    let affected = false;

    for (const [key, value] of Object.entries(obj)) {
      // Pass 1: sensitive key-list redaction (content, message, prompt, text)
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
        keyCountMap.set(key, (keyCountMap.get(key) ?? 0) + 1);
        affected = true;
        continue;
      }

      // Pass 1b: FIX-3 secret key-list (DATABASE_URL, *_token, *_secret, *_password, *_key)
      if (SECRET_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
        keyCountMap.set(key, (keyCountMap.get(key) ?? 0) + 1);
        affected = true;
        continue;
      }

      // Pass 2: API-key pattern scan over string values (including connection strings)
      if (typeof value === "string") {
        const [scrubbed, hits] = scrubApiKeys(value);
        if (hits > 0) {
          out[key] = scrubbed;
          affected = true;
          for (const { name, re } of API_KEY_PATTERNS) {
            re.lastIndex = 0;
            const matchCount = (value.match(re) ?? []).length;
            re.lastIndex = 0;
            if (matchCount > 0) {
              patternHitMap.set(name, (patternHitMap.get(name) ?? 0) + matchCount);
            }
          }
          // Also count connection string hits
          CONNECTION_STRING_RE.lastIndex = 0;
          const connHits = (value.match(CONNECTION_STRING_RE) ?? []).length;
          CONNECTION_STRING_RE.lastIndex = 0;
          if (connHits > 0) {
            patternHitMap.set("connection-string", (patternHitMap.get("connection-string") ?? 0) + connHits);
          }
        } else {
          out[key] = value;
        }
        continue;
      }

      // FIX-8: Recurse into nested objects
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        const { result: nested, affected: nestedAffected } = walkAttrs(value as Record<string, unknown>);
        out[key] = nested;
        if (nestedAffected) affected = true;
        continue;
      }

      out[key] = value;
    }

    return { result: out, affected };
  }

  const redacted = rows.map((attrs) => {
    const { result, affected } = walkAttrs(attrs);
    if (affected) totalRowsAffected++;
    return result;
  });

  const manifest: RedactionManifest = {
    redactedKeys: Array.from(keyCountMap.entries()).map(([key, rowCount]) => ({ key, rowCount })),
    redactedPatterns: Array.from(patternHitMap.entries()).map(([pattern, hitCount]) => ({ pattern, hitCount })),
    totalRowsAffected,
  };

  return { data: redacted, manifest };
}

/**
 * Redact a settings object — same two passes but over a flat/nested settings record.
 * Returns the scrubbed settings JSON string and a partial manifest.
 */
export function redactSettings(
  settings: Record<string, unknown>,
): RedactionResult<Record<string, unknown>> {
  const keyCountMap = new Map<string, number>();
  const patternHitMap = new Map<string, number>();
  let totalRowsAffected = 0;

  function walk(obj: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    let affected = false;
    for (const [key, value] of Object.entries(obj)) {
      if (SENSITIVE_KEY_RE.test(key) || SECRET_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
        keyCountMap.set(key, (keyCountMap.get(key) ?? 0) + 1);
        affected = true;
      } else if (typeof value === "string") {
        const [scrubbed, hits] = scrubApiKeys(value);
        out[key] = scrubbed;
        if (hits > 0) {
          affected = true;
          for (const { name, re } of API_KEY_PATTERNS) {
            re.lastIndex = 0;
            const matchCount = (value.match(re) ?? []).length;
            re.lastIndex = 0;
            if (matchCount > 0) {
              patternHitMap.set(name, (patternHitMap.get(name) ?? 0) + matchCount);
            }
          }
        }
      } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        out[key] = walk(value as Record<string, unknown>);
      } else {
        out[key] = value;
      }
    }
    if (affected) totalRowsAffected++;
    return out;
  }

  const data = walk(settings);
  return {
    data,
    manifest: {
      redactedKeys: Array.from(keyCountMap.entries()).map(([key, rowCount]) => ({ key, rowCount })),
      redactedPatterns: Array.from(patternHitMap.entries()).map(([pattern, hitCount]) => ({ pattern, hitCount })),
      totalRowsAffected,
    },
  };
}

/**
 * Merge two RedactionManifests into one (used when combining span + settings passes).
 */
export function mergeManifests(a: RedactionManifest, b: RedactionManifest): RedactionManifest {
  const keyMap = new Map<string, number>();
  for (const { key, rowCount } of [...a.redactedKeys, ...b.redactedKeys]) {
    keyMap.set(key, (keyMap.get(key) ?? 0) + rowCount);
  }
  const patternMap = new Map<string, number>();
  for (const { pattern, hitCount } of [...a.redactedPatterns, ...b.redactedPatterns]) {
    patternMap.set(pattern, (patternMap.get(pattern) ?? 0) + hitCount);
  }
  return {
    redactedKeys: Array.from(keyMap.entries()).map(([key, rowCount]) => ({ key, rowCount })),
    redactedPatterns: Array.from(patternMap.entries()).map(([pattern, hitCount]) => ({ pattern, hitCount })),
    totalRowsAffected: a.totalRowsAffected + b.totalRowsAffected,
  };
}

/**
 * Render a redaction manifest as a human-readable text for inclusion in the zip.
 */
export function renderManifest(manifest: RedactionManifest): string {
  const lines: string[] = [
    "arth diagnostic bundle — redaction manifest",
    `Generated: ${new Date().toISOString()}`,
    "",
    `Total rows affected: ${manifest.totalRowsAffected}`,
    "",
  ];

  if (manifest.redactedKeys.length > 0) {
    lines.push("Redacted attribute keys (full value replaced):");
    for (const { key, rowCount } of manifest.redactedKeys) {
      lines.push(`  ${key}: ${rowCount} row(s)`);
    }
    lines.push("");
  }

  if (manifest.redactedPatterns.length > 0) {
    lines.push("Redacted API key patterns (value-level scrub):");
    for (const { pattern, hitCount } of manifest.redactedPatterns) {
      lines.push(`  ${pattern}: ${hitCount} occurrence(s)`);
    }
    lines.push("");
  }

  lines.push("Redacted key rules:");
  lines.push("  • SENSITIVE_KEY_RE: /^(content|message|prompt|text)$/i");
  lines.push("  • SECRET_KEY_RE: /^(database_url|engine_url|...|*_token|*_secret|*_password|*_key)$/i");
  lines.push("  • Connection strings: postgres(ql)?://, redis://, mysql:// user:pass@ portion");
  lines.push("LIMITATION: Span data under non-standard keys (e.g. user_input, chat) is NOT");
  lines.push("fully redacted. This is an accepted limitation for single-user local-dev use.");

  return lines.join("\n");
}
