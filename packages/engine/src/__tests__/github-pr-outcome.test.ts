import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { githubAttemptIdFromPrBody, githubMergedOutcome, verifyGithubWebhookSignature } from "../evaluation/github-pr-outcome.js";

const merged = { html_url: "https://github.com/acme-corp/acme-app/pull/701", state: "closed" as const,
  merged_at: "2026-09-19T19:00:00Z", merge_commit_sha: "abc123", updated_at: "2026-09-19T19:00:01Z" };

describe("githubMergedOutcome", () => {
  it("attests only GitHub's explicit merged state", () => {
    expect(githubMergedOutcome(merged)).toEqual({ outcome: "merged", evidenceUrl: merged.html_url, evidenceSha: "abc123", observedAt: merged.merged_at });
    expect(githubMergedOutcome({ ...merged, merged_at: null })).toBeNull();
    expect(githubMergedOutcome({ ...merged, state: "open" })).toBeNull();
  });

  it("rejects malformed proof fields rather than persisting them", () => {
    expect(() => githubMergedOutcome({ ...merged, html_url: "https://example.com/pr/1" })).toThrow(/URL/i);
    expect(() => githubMergedOutcome({ ...merged, merged_at: "unknown" })).toThrow(/merged_at/i);
  });

  it("uses one hidden immutable attempt marker rather than guessing from a branch", () => {
    const id = "a".repeat(64);
    expect(githubAttemptIdFromPrBody(`Ship it.\n<!-- arth-eval-attempt:${id} -->`)).toBe(id);
    expect(githubAttemptIdFromPrBody("Ship it.")).toBeNull();
    expect(() => githubAttemptIdFromPrBody(`<!-- arth-eval-attempt:${id} --><!-- arth-eval-attempt:${"b".repeat(64)} -->`)).toThrow(/multiple/i);
  });

  it("requires GitHub's exact sha256 webhook signature", () => {
    const body = '{"action":"closed"}', secret = "test-secret";
    const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    expect(verifyGithubWebhookSignature(secret, body, signature)).toBe(true);
    expect(verifyGithubWebhookSignature(secret, body, "sha256=bad")).toBe(false);
    expect(verifyGithubWebhookSignature(secret, body, undefined)).toBe(false);
  });
});
