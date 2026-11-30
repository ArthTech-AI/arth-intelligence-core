import { createHash } from "node:crypto";
import type { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { githubAttemptIdFromPrBody, githubMergedOutcome, verifyGithubWebhookSignature } from "../evaluation/github-pr-outcome.js";
import { evaluationAttempts, evaluationOutcomes } from "../state/schema.js";
import { getDb } from "./utils.js";

type GithubPullPayload = { action?: string; pull_request?: { body?: string | null; html_url?: string; state?: "open" | "closed"; merged_at?: string | null; merge_commit_sha?: string | null; updated_at?: string } };

function id(projectId: string, attemptId: string): string {
  return createHash("sha256").update(`${projectId}:github-outcome\0${attemptId}`).digest("hex");
}

/** GitHub webhook ingress for marker-backed, immutable evaluation outcomes. */
export function registerGithubEvaluationWebhookRoutes(app: Hono): void {
  app.post("/webhooks/github/evaluation-outcomes", async (c) => {
    const secret = process.env.GITHUB_EVALUATION_WEBHOOK_SECRET;
    if (!secret) return c.json({ error: "GitHub evaluation webhook is not configured" }, 503);
    const raw = await c.req.text();
    if (!verifyGithubWebhookSignature(secret, raw, c.req.header("x-hub-signature-256"))) return c.json({ error: "invalid signature" }, 401);
    if (c.req.header("x-github-event") !== "pull_request") return c.json({ ignored: "unsupported event" }, 202);
    let payload: GithubPullPayload;
    try { payload = JSON.parse(raw) as GithubPullPayload; } catch { return c.json({ error: "invalid JSON" }, 400); }
    if (payload.action !== "closed" || !payload.pull_request) return c.json({ ignored: "not a closed pull request" }, 202);
    const pr = payload.pull_request;
    if (typeof pr.html_url !== "string" || (pr.state !== "open" && pr.state !== "closed") ||
      (pr.merged_at !== null && typeof pr.merged_at !== "string") ||
      (pr.merge_commit_sha !== null && typeof pr.merge_commit_sha !== "string") || typeof pr.updated_at !== "string") {
      return c.json({ error: "invalid pull request payload" }, 400);
    }
    try {
      const proof = githubMergedOutcome({ html_url: pr.html_url, state: pr.state, merged_at: pr.merged_at ?? null,
        merge_commit_sha: pr.merge_commit_sha ?? null, updated_at: pr.updated_at });
      if (!proof) return c.json({ ignored: "PR not merged" }, 202);
      const attemptId = githubAttemptIdFromPrBody(pr.body ?? null);
      if (!attemptId) return c.json({ ignored: "missing evaluation marker" }, 202);
      const matches = await getDb().select({ projectId: evaluationAttempts.projectId, attemptId: evaluationAttempts.attemptId })
        .from(evaluationAttempts).where(eq(evaluationAttempts.attemptId, attemptId)).limit(2);
      if (matches.length !== 1) return c.json({ error: matches.length ? "ambiguous evaluation attempt" : "evaluation attempt not found" }, matches.length ? 409 : 404);
      const match = matches[0]!;
      const inserted = await getDb().insert(evaluationOutcomes).values({ id: id(match.projectId, match.attemptId), projectId: match.projectId,
        attemptId: match.attemptId, outcome: "merged", evidenceUrl: proof.evidenceUrl, evidenceSha: proof.evidenceSha,
        observedAt: proof.observedAt, attestedBy: "github-webhook" })
        .onConflictDoNothing({ target: [evaluationOutcomes.projectId, evaluationOutcomes.attemptId] }).returning({ id: evaluationOutcomes.id });
      return c.json({ accepted: true, inserted: inserted.length === 1, duplicate: inserted.length === 0 }, inserted.length ? 201 : 200);
    } catch (err) { return c.json({ error: err instanceof Error ? err.message : "webhook processing failed" }, 400); }
  });
}
