/**
 * check-personal-paths.ts
 *
 * Guard: no tracked file may contain a real person's home-directory path.
 * These leaked into shipped code, comments and the public image before
 * (owner-registry.ts carried a developer's absolute path into
 * packages/shared/src, which the Dockerfile copied).
 *
 * 1. Path forms (always on), matched case-insensitively:
 *      /Users/<name>   C:\Users\<name>   C:\\Users\\<name> (escaped)
 *      \/Users\/<name> (JSON-escaped)    %2FUsers%2F<name> (URL-encoded)
 *      -Users-<name>-  (Claude Code's ~/.claude/projects directory names)
 *    and the same for /home/<name> (where the segment before /home must not
 *    be a word, so /mock/home/... in tests is not a user directory).
 *    Names in FAKE_NAMES are placeholders and allowed; any other name,
 *    including a dot-prefixed one, is a hit.
 * 2. Owner tokens (optional): when PERSONAL_DENYLIST is set (a CI secret,
 *    newline-separated), every token, and its base64 encodings, is searched
 *    for case-insensitively. Hits are reported by token number, never by
 *    value. Without the secret (forks, local runs) this step is skipped.
 *
 * scripts/check-image-layers.py applies the same pattern, names and tokens to
 * every image layer; personal-paths.test.ts checks the two stay identical.
 *
 * Usage: pnpm paths:check   (exit 1 + hit list on any violation)
 */

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
export const REPO_ROOT = join(dirname(__filename), "..");

/**
 * Placeholder user names allowed in example paths (compared lower-case).
 * Keep in sync with FAKE_NAMES in scripts/check-image-layers.py.
 */
export const FAKE_NAMES: ReadonlySet<string> = new Set([
  "you", "me", "foo", "bar", "someone", "test", "testuser", "user", "u",
  "dev", "example", "runner", "node", "...",
]);

/**
 * The path pattern, as regex source shared verbatim with
 * scripts/check-image-layers.py (PERSONAL_PATH_PATTERN). Three branches, each
 * capturing the name: Users with any separator; home with any separator and
 * no word before it; the dashed -Users-/-home- form.
 */
export const PERSONAL_PATH_PATTERN = String.raw`(?:\\\\|\\/|\\|/|%2F)Users(?:\\\\|\\/|\\|/|%2F)([A-Za-z0-9._-]+)|(?<![A-Za-z0-9_.-])(?:\\\\|\\/|\\|/|%2F)home(?:\\\\|\\/|\\|/|%2F)([A-Za-z0-9._-]+)|(?<![A-Za-z0-9_.])-(?:Users|home)-([A-Za-z0-9._]+)`;

/**
 * Files exempt from the OWNER-TOKEN check only (never from the path check),
 * each with its reason.
 */
export const TOKEN_EXEMPT: ReadonlyArray<{ prefix: string; reason: string }> = [
  { prefix: "AGENTS.md", reason: "team table maps names to GitHub handles for /issue assignment; scrubbed by the public export" },
  { prefix: ".claude/", reason: "internal agent state; never exported" },
];

export interface Hit {
  file: string;
  line: number;
  text: string;
}

export function isFakeName(name: string): boolean {
  return FAKE_NAMES.has(name.toLowerCase());
}

/**
 * Text shown for a path hit. The name is never printed in full: a name that is
 * one of the owner tokens becomes "owner token #k", any other name keeps only
 * its first character (e.g. "j***"). Logs of a public repo are public.
 */
export function redactHit(match: string, name: string, tokens: string[] = []): string {
  const prefix = match.slice(0, match.length - name.length);
  const k = tokens.findIndex((t) => t.toLowerCase() === name.toLowerCase());
  return k >= 0 ? `${prefix}<owner token #${k + 1}>` : `${prefix}${name.slice(0, 1)}***`;
}

export function scanText(file: string, content: string, tokens: string[] = []): Hit[] {
  const re = new RegExp(PERSONAL_PATH_PATTERN, "gi");
  const hits: Hit[] = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i].matchAll(re)) {
      const name = m[1] ?? m[2] ?? m[3] ?? "";
      if (!isFakeName(name)) {
        hits.push({ file, line: i + 1, text: redactHit(m[0], name, tokens) });
      }
    }
  }
  return hits;
}

/** Plain token plus its base64 encodings at the three byte alignments. */
export function tokenNeedles(token: string): string[] {
  const t = token.trim();
  if (!t) return [];
  const needles = [t.toLowerCase()];
  for (let pad = 0; pad < 3; pad++) {
    const b64 = Buffer.from("\0".repeat(pad) + t, "utf8").toString("base64");
    // Drop the characters that depend on the padding prefix or the suffix.
    const start = pad === 0 ? 0 : Math.ceil((pad * 4) / 3) + 1;
    const core = b64.replace(/=+$/, "").slice(start, -2);
    if (core.length >= 6) needles.push(core);
  }
  return needles;
}

export function parseDenylist(raw: string | undefined): string[] {
  return (raw ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

/** Token hits, reported as "token #k" so the log never prints a token. */
export function scanTokens(file: string, content: string, tokens: string[]): Hit[] {
  if (TOKEN_EXEMPT.some((e) => file === e.prefix || file.startsWith(e.prefix))) return [];
  const hits: Hit[] = [];
  const lines = content.split("\n");
  tokens.forEach((tok, k) => {
    const needles = tokenNeedles(tok);
    for (let i = 0; i < lines.length; i++) {
      const lower = lines[i].toLowerCase();
      if (needles.some((n, j) => (j === 0 ? lower.includes(n) : lines[i].includes(n)))) {
        hits.push({ file, line: i + 1, text: `owner token #${k + 1}` });
      }
    }
  });
  return hits;
}

export function listTrackedFiles(root: string = REPO_ROOT): string[] {
  return execSync("git ls-files -z", { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean);
}

export function scanRepo(root: string = REPO_ROOT, tokens: string[] = []): Hit[] {
  const hits: Hit[] = [];
  for (const file of listTrackedFiles(root)) {
    let buf: Buffer;
    try {
      buf = readFileSync(join(root, file));
    } catch {
      continue; // tracked but deleted in the working tree
    }
    if (buf.subarray(0, 8192).includes(0)) continue; // binary
    const text = buf.toString("utf8");
    hits.push(...scanText(file, text, tokens));
    if (tokens.length) hits.push(...scanTokens(file, text, tokens));
  }
  return hits;
}

export function formatHits(hits: Hit[]): string {
  return hits.map((h) => `  ${h.file}:${h.line}: ${h.text}`).join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const tokens = parseDenylist(process.env.PERSONAL_DENYLIST);
  console.log(
    tokens.length
      ? `Owner-token check: ON (${tokens.length} token(s) from PERSONAL_DENYLIST)`
      : "Owner-token check: SKIPPED (PERSONAL_DENYLIST not set, e.g. a fork or a local run)",
  );
  const hits = scanRepo(REPO_ROOT, tokens);
  if (hits.length > 0) {
    console.error(`FAIL: ${hits.length} personal path(s) or owner token(s) in tracked files:`);
    console.error(formatHits(hits));
    console.error("Use a repo-relative path or a placeholder name (see FAKE_NAMES).");
    process.exit(1);
  }
  console.log("OK: no personal home-directory paths in tracked files");
}
