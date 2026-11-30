import { afterEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { app } from "../server.js";

const originalSecret = process.env.GITHUB_EVALUATION_WEBHOOK_SECRET;
afterEach(() => { process.env.GITHUB_EVALUATION_WEBHOOK_SECRET = originalSecret; });

function signed(body: string, secret = "webhook-test-secret") {
  return { "content-type": "application/json", "x-github-event": "pull_request",
    "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}` };
}

describe("GitHub evaluation outcome webhook", () => {
  it("fails closed when no webhook secret is configured", async () => {
    delete process.env.GITHUB_EVALUATION_WEBHOOK_SECRET;
    const response = await app.request("/webhooks/github/evaluation-outcomes", { method: "POST", body: "{}" });
    expect(response.status).toBe(503);
  });

  it("rejects unsigned events before parsing or querying evidence", async () => {
    process.env.GITHUB_EVALUATION_WEBHOOK_SECRET = "webhook-test-secret";
    const response = await app.request("/webhooks/github/evaluation-outcomes", { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
  });

  it("accepts a signed but unmerged event as a no-op", async () => {
    const secret = "webhook-test-secret";
    process.env.GITHUB_EVALUATION_WEBHOOK_SECRET = secret;
    const body = JSON.stringify({ action: "closed", pull_request: { html_url: "https://github.com/acme-corp/acme-app/pull/1", state: "closed", merged_at: null, merge_commit_sha: null, updated_at: "2026-09-19T00:00:00Z" } });
    const response = await app.request("/webhooks/github/evaluation-outcomes", { method: "POST", body, headers: signed(body, secret) });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ ignored: "PR not merged" });
  });
});
