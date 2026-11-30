/**
 * Privacy-safe normalization of the small subset of a GitHub pull response
 * needed to attest delivery.  API retrieval is intentionally separate: this
 * function makes no network calls and never sees a token or PR body.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export interface GithubPullState {
  html_url: string;
  state: "open" | "closed";
  merged_at: string | null;
  merge_commit_sha: string | null;
  updated_at: string;
}

export interface GithubMergedOutcome {
  outcome: "merged";
  evidenceUrl: string;
  evidenceSha: string | null;
  observedAt: string;
}

const ATTEMPT_MARKER = /<!--\s*arth-eval-attempt:([a-f0-9]{64})\s*-->/ig;

/** Extract exactly one immutable attempt correlation marker from a PR body. */
export function githubAttemptIdFromPrBody(body: string | null): string | null {
  if (!body) return null;
  const ids = [...body.matchAll(ATTEMPT_MARKER)].map((match) => match[1]!.toLowerCase());
  if (ids.length === 0) return null;
  if (ids.length !== 1) throw new Error("PR contains multiple evaluation attempt markers");
  return ids[0]!;
}

/** Verify GitHub's sha256 webhook signature without leaking timing information. */
export function verifyGithubWebhookSignature(secret: string, rawBody: string, signature: string | undefined): boolean {
  if (!signature?.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
  const received = Buffer.from(signature);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/**
 * Only GitHub's explicit merge timestamp produces an automatic outcome.
 * Closed-but-unmerged PRs require human/CI attestation rather than being
 * guessed as rework, reverted, or abandoned.
 */
export function githubMergedOutcome(pr: GithubPullState): GithubMergedOutcome | null {
  if (pr.state !== "closed" || !pr.merged_at) return null;
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/i.test(pr.html_url)) {
    throw new Error("GitHub pull URL is invalid");
  }
  if (Number.isNaN(Date.parse(pr.merged_at))) throw new Error("GitHub merged_at is invalid");
  return { outcome: "merged", evidenceUrl: pr.html_url, evidenceSha: pr.merge_commit_sha, observedAt: pr.merged_at };
}
