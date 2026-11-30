/**
 * Canonical project identity (#112 / integration plan F1) — the normalizer
 * prefers the project.git_remote resource attribute (lowercased owner/repo)
 * over directory basename, and EVERY writer derives the same id.
 */

import { describe, it, expect } from "vitest";
import {
  canonicalProjectId,
  normalizeGitRemoteSlug,
  projectBasename,
} from "@arth/shared";
import { normalizeOtlpBody, type OtlpBody } from "../ingestion/otlp-normalize.js";

describe("normalizeGitRemoteSlug", () => {
  it("lowercases the toolkit's owner/repo slug", () => {
    expect(normalizeGitRemoteSlug("Acme-Corp/widget"))
      .toBe("acme-corp/widget");
  });

  it("parses https / ssh / scp git URLs", () => {
    expect(normalizeGitRemoteSlug("https://github.com/Owner/Repo.git")).toBe("owner/repo");
    expect(normalizeGitRemoteSlug("git@github.com:Owner/Repo.git")).toBe("owner/repo");
    expect(normalizeGitRemoteSlug("ssh://git@github.com/Owner/Repo")).toBe("owner/repo");
  });

  it("returns null when no owner/repo pair exists", () => {
    expect(normalizeGitRemoteSlug("")).toBeNull();
    expect(normalizeGitRemoteSlug(null)).toBeNull();
    expect(normalizeGitRemoteSlug("just-a-name")).toBeNull();
  });
});

describe("canonicalProjectId", () => {
  it("prefers the git remote over the cwd basename", () => {
    expect(canonicalProjectId({
      gitRemote: "Acme-Corp/arth",
      cwd: "/home/dev/arth",
    })).toBe("acme-corp/arth");
  });

  it("falls back to basename without a remote", () => {
    expect(canonicalProjectId({ cwd: "/home/dev/arth" })).toBe("arth");
    expect(canonicalProjectId({ cwd: "proj_obs_abc123" })).toBe("proj_obs_abc123");
    expect(canonicalProjectId({ cwd: "" })).toBe("");
  });

  it("matches projectBasename semantics for bare ids", () => {
    expect(projectBasename("/a/b/c/")).toBe("c");
    expect(projectBasename("c")).toBe("c");
  });
});

function otlpBody(resAttrs: Array<{ key: string; value: { stringValue: string } }>): OtlpBody {
  return {
    resourceSpans: [{
      resource: { attributes: resAttrs },
      scopeSpans: [{
        spans: [{
          traceId: "t1", spanId: "s1", name: "Task",
          startTimeUnixNano: "1000000", endTimeUnixNano: "2000000",
        }],
      }],
    }],
  };
}

describe("OTLP normalizer project_id derivation (#112)", () => {
  it("prefers project.git_remote over project.cwd basename", () => {
    const { traces } = normalizeOtlpBody(otlpBody([
      { key: "service.name", value: { stringValue: "claude-agents" } },
      { key: "project.git_remote", value: { stringValue: "Acme-Corp/arth" } },
      { key: "arth.group_id", value: { stringValue: "grp_1" } },
      { key: "project.cwd", value: { stringValue: "/home/dev/arth" } },
    ]));
    expect(traces.get("t1")!.projectId).toBe("acme-corp/arth");
  });

  it("falls back to cwd basename without the attribute", () => {
    const { traces } = normalizeOtlpBody(otlpBody([
      { key: "project.cwd", value: { stringValue: "/home/dev/arth" } },
    ]));
    expect(traces.get("t1")!.projectId).toBe("arth");
  });
});
