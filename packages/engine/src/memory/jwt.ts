/**
 * Arth service JWTs — the "Service Auth" recipe from arth-memory docs/mcp.md.
 *
 * HS256 over the shared AUTH_JWT_SECRET (ARTH_MEMORY_JWT_SECRET on our side),
 * claims: sub, arth_role, arth_group_ids, arth_scope_keys (+ iat/exp).
 * Implemented on node:crypto — no dependency, and the same few lines the
 * acceptance round-trip in that doc verifies.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export interface ArthJwtClaims {
  sub: string;
  arth_role: "reader" | "writer" | "admin";
  arth_group_ids: string[];
  /** Lowercased owner/repo slugs (F1) the token is scoped to. */
  arth_scope_keys: string[];
  iat: number;
  exp: number;
  [claim: string]: unknown;
}

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

function signHs256(signingInput: string, secret: string): string {
  return createHmac("sha256", secret).update(signingInput).digest("base64url");
}

export interface MintOptions {
  sub: string;
  role?: "reader" | "writer" | "admin";
  groupIds?: string[];
  scopeKeys?: string[];
  /** Token lifetime; sandbox tokens stay short-lived. */
  ttlSeconds?: number;
  secret: string;
  now?: number;
}

/** Mint an Arth-dialect service JWT (HS256). */
export function mintArthJwt(opts: MintOptions): string {
  const nowSec = Math.floor((opts.now ?? Date.now()) / 1000);
  const claims: ArthJwtClaims = {
    sub: opts.sub,
    arth_role: opts.role ?? "reader",
    arth_group_ids: opts.groupIds ?? [],
    arth_scope_keys: (opts.scopeKeys ?? []).map((k) => k.toLowerCase()),
    iat: nowSec,
    exp: nowSec + (opts.ttlSeconds ?? 1800),
  };
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify(claims));
  const signature = signHs256(`${header}.${payload}`, opts.secret);
  return `${header}.${payload}.${signature}`;
}

/**
 * Verify an Arth JWT: HS256 signature on the shared secret + expiry.
 * Returns the claims, or null when invalid — the acceptance round-trip.
 */
export function verifyArthJwt(
  token: string,
  secret: string,
  now: number = Date.now(),
): ArthJwtClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  try {
    const alg = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as {
      alg?: string;
    };
    if (alg.alg !== "HS256") return null;
    const expected = signHs256(`${header}.${payload}`, secret);
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    const claims = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as ArthJwtClaims;
    if (typeof claims.exp === "number" && claims.exp * 1000 < now) return null;
    return claims;
  } catch {
    return null;
  }
}
