/**
 * Canonical project identity (issue #112, integration plan F1).
 *
 * One key everywhere: when a git remote is known, the project id is the
 * LOWERCASED `owner/repo` slug (the same value arth-memory uses as
 * `scope_key` and arth-router receives as `principal.project`); otherwise it
 * falls back to the basename of the working directory. Every writer —
 * OTLP normalizer, hook-span ingest, session watcher, cloud runs — derives
 * project_id through these helpers so all key spaces agree.
 */

/**
 * Normalize any git-remote spelling into the lowercased `owner/repo` slug.
 * Accepts the already-canonical slug the toolkit sends in the
 * `project.git_remote` resource attribute, plus https/ssh/git URLs:
 *
 *   "Acme-Corp/Widget"                                → "acme-corp/widget"
 *   "https://github.com/Owner/Repo.git"               → "owner/repo"
 *   "git@github.com:Owner/Repo.git"                   → "owner/repo"
 *   "ssh://git@host:22/Owner/Repo"                    → "owner/repo"
 *
 * Returns null when no owner/repo pair can be derived.
 */
export function normalizeGitRemoteSlug(remote: string | null | undefined): string | null {
  if (!remote) return null;
  let s = String(remote).trim();
  if (!s) return null;
  // scp-like syntax: git@host:owner/repo(.git)
  const scp = s.match(/^[\w.-]+@[\w.-]+:(.+)$/);
  if (scp) s = scp[1];
  // URL syntax: scheme://host[:port]/owner/repo(.git)
  const url = s.match(/^[a-z+]+:\/\/[^/]+\/(.+)$/i);
  if (url) s = url[1];
  s = s.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  const parts = s.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  // Keep the last two segments (hosts like GitLab can nest groups; the
  // toolkit convention is the trailing owner/repo pair).
  const slug = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`.toLowerCase();
  return /^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(slug) ? slug : null;
}

/** Basename of a POSIX path (trailing slashes ignored). */
export function projectBasename(cwdOrId: string): string {
  if (!cwdOrId) return "";
  if (!cwdOrId.includes("/")) return cwdOrId;
  const trimmed = cwdOrId.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  return i >= 0 ? trimmed.slice(i + 1) : trimmed;
}

/**
 * The canonical project id: prefer the git-remote slug, fall back to the
 * cwd basename. This is THE project normalizer — every project_id writer
 * must go through it (#112).
 */
export function canonicalProjectId(opts: {
  gitRemote?: string | null;
  cwd?: string | null;
}): string {
  return normalizeGitRemoteSlug(opts.gitRemote) ?? projectBasename(opts.cwd ?? "");
}
