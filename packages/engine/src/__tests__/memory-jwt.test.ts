/**
 * Arth service JWT — the "Service Auth" recipe from arth-memory docs/mcp.md:
 * HS256 on the shared AUTH_JWT_SECRET, claims sub/arth_role/arth_group_ids/
 * arth_scope_keys. The acceptance round-trip: mint → verify → same claims.
 */

import { describe, it, expect } from "vitest";
import { mintArthJwt, verifyArthJwt } from "../memory/jwt.js";

const SECRET = "shared-platform-secret";

describe("mintArthJwt / verifyArthJwt", () => {
  it("round-trips the Arth dialect claims", () => {
    const token = mintArthJwt({
      sub: "svc:arth-intelligence",
      role: "writer",
      groupIds: ["grp_platform"],
      scopeKeys: ["Acme-Corp/widget"],
      secret: SECRET,
    });
    expect(token.split(".")).toHaveLength(3);

    const claims = verifyArthJwt(token, SECRET);
    expect(claims).not.toBeNull();
    expect(claims!.sub).toBe("svc:arth-intelligence");
    expect(claims!.arth_role).toBe("writer");
    expect(claims!.arth_group_ids).toEqual(["grp_platform"]);
    // F1: scope keys are lowercased owner/repo slugs
    expect(claims!.arth_scope_keys).toEqual(["acme-corp/widget"]);
    expect(claims!.exp).toBeGreaterThan(claims!.iat);
  });

  it("uses HS256 with the standard JWT header", () => {
    const token = mintArthJwt({ sub: "x", secret: SECRET });
    const header = JSON.parse(
      Buffer.from(token.split(".")[0], "base64url").toString("utf8"),
    );
    expect(header).toEqual({ alg: "HS256", typ: "JWT" });
  });

  it("rejects a token signed with a different secret", () => {
    const token = mintArthJwt({ sub: "x", secret: "not-the-shared-secret" });
    expect(verifyArthJwt(token, SECRET)).toBeNull();
  });

  it("rejects a tampered payload", () => {
    const token = mintArthJwt({ sub: "x", secret: SECRET });
    const [h, , s] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ sub: "evil", arth_role: "admin" }),
    ).toString("base64url");
    expect(verifyArthJwt(`${h}.${forged}.${s}`, SECRET)).toBeNull();
  });

  it("rejects an expired token (short-lived sandbox tokens)", () => {
    const token = mintArthJwt({ sub: "x", secret: SECRET, ttlSeconds: 60 });
    const later = Date.now() + 120_000;
    expect(verifyArthJwt(token, SECRET, later)).toBeNull();
    expect(verifyArthJwt(token, SECRET)).not.toBeNull();
  });

  it("defaults to reader role and empty scopes", () => {
    const claims = verifyArthJwt(mintArthJwt({ sub: "x", secret: SECRET }), SECRET);
    expect(claims!.arth_role).toBe("reader");
    expect(claims!.arth_group_ids).toEqual([]);
    expect(claims!.arth_scope_keys).toEqual([]);
  });
});
