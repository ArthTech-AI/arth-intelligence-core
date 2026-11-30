/**
 * Engine auth seam, CORE edition (ee-seams Phase 2c). The core engine has no
 * credential resolver: the JWT / static-principal / admin-token resolver moved
 * to ee/packages/cloud/src/auth (its tests: ee/packages/cloud/src/__tests__/auth.test.ts).
 *
 * DB-free, like before: a minimal Hono app with dummy handlers, and the REAL
 * server `app` on DB-free routes only (/health, /api/health (never 401; readiness needs a DB since #283), /v1/logs with an
 * EMPTY OTLP batch). Guarded assertions short-circuit (401) before any handler.
 *
 * Covered here: the DEFAULT-OFF pass-through, the core fail-secure floor
 * (AUTH_ENABLED=true with no resolver ⇒ every guarded route 401s, whatever the
 * token), the boot warning for that case, project scoping, and the #233 posture
 * guard that stays in core until Phase 4a.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import {
  __resetAuthExtensionForTests,
  assertSecurePosture,
  authEnforced,
  coreAuthWarning,
  PRINCIPAL_CONTEXT_KEY,
  principalCanAccessProject,
  requireRole,
} from "../server/auth.js";
import { app } from "../server.js";

// A syntactically valid HS256 JWT (header.payload.signature) built from readable JSON at
// runtime; the signature is a fixed fake string. Core never verifies it.
const b64url = (s: string): string => Buffer.from(s).toString("base64url");
const SOME_JWT = [
  b64url(JSON.stringify({ alg: "HS256" })),
  b64url(JSON.stringify({ sub: "a", arth_role: "admin" })),
  b64url("signature-not-checked"),
].join(".");

function bearer(token: string): { headers: Record<string, string> } {
  return { headers: { Authorization: `Bearer ${token}` } };
}

/** An empty OTLP logs batch: valid for /v1/logs and performs no database I/O. */
function emptyLogs(): { headers: Record<string, string>; body: string } {
  return { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ resourceLogs: [] }) };
}

// Snapshot + restore the env this module reads, so tests never leak state.
const ENV_KEYS = [
  "AUTH_ENABLED",
  "AUTH_JWT_SECRET",
  "AUTH_JWT_AUDIENCE",
  "AUTH_PRINCIPALS_JSON",
  "ARTH_ADMIN_TOKEN",
] as const;

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  __resetAuthExtensionForTests();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  __resetAuthExtensionForTests();
});

// ── A minimal app mirroring the real guard wiring, but with DB-free handlers ──
function miniApp(): Hono {
  const a = new Hono();
  a.get("/open", (c) => c.json({ ok: true })); // no guard (like /health)
  a.use("/read", requireRole("reader"));
  a.get("/read", (c) => c.json({ hit: "read" }));
  a.use("/principal", requireRole("reader"));
  a.get("/principal", (c) => c.json(c.get(PRINCIPAL_CONTEXT_KEY)));
  a.use("/write", requireRole("writer"));
  a.post("/write", (c) => c.json({ hit: "write" }));
  a.use("/admin", requireRole("admin"));
  a.post("/admin", (c) => c.json({ hit: "admin" }));
  return a;
}

describe("project scope enforcement", () => {
  const principal = { name: "writer", role: "writer" as const, group_ids: ["tenant-a"], scope_keys: ["tenant-a/acme-app"], authenticated: true };

  it("allows only an exact project scope, case-insensitively", () => {
    expect(principalCanAccessProject(principal, "tenant-a/ACME-APP")).toBe(true);
    expect(principalCanAccessProject(principal, "tenant-b/acme-app")).toBe(false);
  });

  it("accepts the explicit global scope only", () => {
    expect(principalCanAccessProject({ ...principal, scope_keys: ["*"] }, "any/project")).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("requireRole — DEFAULT-OFF pass-through (AUTH_ENABLED unset/false)", () => {
  it("passes through with no token when AUTH_ENABLED is unset", async () => {
    const a = miniApp();
    expect((await a.request("/read")).status).toBe(200);
    expect((await a.request("/write", { method: "POST" })).status).toBe(200);
    expect((await a.request("/admin", { method: "POST" })).status).toBe(200);
  });

  it("passes through when AUTH_ENABLED is any value other than 'true'", async () => {
    process.env.AUTH_ENABLED = "false";
    const a = miniApp();
    expect((await a.request("/read")).status).toBe(200);
    process.env.AUTH_ENABLED = "1"; // still not exactly "true"
    expect((await a.request("/write", { method: "POST" })).status).toBe(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("core fail-secure floor (AUTH_ENABLED=true, no resolver registered)", () => {
  beforeEach(() => {
    process.env.AUTH_ENABLED = "true";
  });

  it("authEnforced() is true", () => {
    expect(authEnforced()).toBe(true);
  });

  it("401s with no token, on every role tier", async () => {
    const a = miniApp();
    expect((await a.request("/read")).status).toBe(401);
    expect((await a.request("/write", { method: "POST" })).status).toBe(401);
    expect((await a.request("/admin", { method: "POST" })).status).toBe(401);
  });

  it("401s whatever the token: a JWT, the ARTH_ADMIN_TOKEN, a static principal", async () => {
    process.env.AUTH_JWT_SECRET = "core-has-no-verifier";
    process.env.ARTH_ADMIN_TOKEN = "core-admin-token";
    process.env.AUTH_PRINCIPALS_JSON = JSON.stringify([{ name: "svc", role: "admin", token: "core-static" }]);
    const a = miniApp();
    for (const t of [SOME_JWT, "core-admin-token", "core-static"]) {
      const res = await a.request("/read", bearer(t));
      expect(res.status, t).toBe(401);
      expect(await res.json()).toEqual({ error: "invalid or missing credentials" });
    }
  });

  it("never binds a principal", async () => {
    expect((await miniApp().request("/principal", bearer(SOME_JWT))).status).toBe(401);
  });

  it("leaves an unguarded route open", async () => {
    expect((await miniApp().request("/open")).status).toBe(200);
  });
});

describe("coreAuthWarning (boot)", () => {
  it("is silent with no team settings", () => {
    expect(coreAuthWarning({})).toBeNull();
    expect(coreAuthWarning({ AUTH_ENABLED: "false", ARTH_OTEL_TOKEN: "client-cred" })).toBeNull();
  });

  it("AUTH_ENABLED=true: says every guarded route answers 401", () => {
    expect(coreAuthWarning({ AUTH_ENABLED: "true" })).toMatch(/core edition has no auth resolver.*answers 401/);
  });

  it("team keys without the exact AUTH_ENABLED=true: says core does NOT authenticate (ATTACK-5)", () => {
    for (const env of [{ AUTH_ENABLED: "True" }, { AUTH_ENABLED: "TRUE", AUTH_JWT_SECRET: "x" }, { ARTH_ADMIN_TOKEN: "t" }, { AUTH_JWT_SECRET: "s" }]) {
      expect(coreAuthWarning(env), JSON.stringify(env)).toMatch(/does NOT authenticate/);
    }
  });

  it("names the keys, never a value", () => {
    const w = coreAuthWarning({ AUTH_ENABLED: "true", AUTH_JWT_SECRET: "s3cr3t-value" }) ?? "";
    expect(w).toContain("AUTH_ENABLED, AUTH_JWT_SECRET");
    expect(w).not.toContain("s3cr3t-value");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("real server wiring, core (DB-free routes only)", () => {
  it("health is OPEN regardless of AUTH_ENABLED", async () => {
    expect((await app.request("/health")).status).toBe(200);
    expect((await app.request("/api/health")).status).not.toBe(401); // readiness (#283): DB-dependent, never auth-gated
    process.env.AUTH_ENABLED = "true";
    expect((await app.request("/health")).status).toBe(200);
    expect((await app.request("/api/health")).status).not.toBe(401); // readiness (#283): DB-dependent, never auth-gated
  });

  it("with AUTH_ENABLED unset, guarded routes pass through (no 401)", async () => {
    // /v1/logs is writer-guarded and, for an empty OTLP batch, does no database I/O — a DB-free probe.
    const res = await app.request("/v1/logs", { method: "POST", ...emptyLogs() });
    expect(res.status).toBe(202);
  });

  it("with AUTH_ENABLED=true, reads and ingest are 401 even with a token (short-circuits before DB)", async () => {
    process.env.AUTH_ENABLED = "true";
    process.env.ARTH_ADMIN_TOKEN = "core-admin-token";
    expect((await app.request("/api/traces")).status).toBe(401);
    expect((await app.request("/api/traces", bearer("core-admin-token"))).status).toBe(401);
    const res = await app.request("/v1/logs", {
      method: "POST",
      ...emptyLogs(),
      headers: { ...emptyLogs().headers, ...bearer(SOME_JWT).headers },
    });
    expect(res.status).toBe(401);
  });
});

// ─── Phase 3: fail-closed posture guard ───────────────────────────────────────

describe("assertSecurePosture (#233 Phase 3)", () => {
  it("throws for DEPLOYMENT=cloud with auth disabled (unset)", () => {
    expect(() => assertSecurePosture({ DEPLOYMENT: "cloud" })).toThrow(/refusing to boot/);
  });

  it("throws for DEPLOYMENT=production with AUTH_ENABLED=false", () => {
    expect(() =>
      assertSecurePosture({ DEPLOYMENT: "production", AUTH_ENABLED: "false" }),
    ).toThrow(/AUTH_ENABLED=true/);
  });

  it("deployment value is case-insensitive", () => {
    expect(() => assertSecurePosture({ DEPLOYMENT: "Cloud" })).toThrow(/refusing to boot/);
  });

  it("passes for cloud with AUTH_ENABLED=true", () => {
    expect(() =>
      assertSecurePosture({ DEPLOYMENT: "cloud", AUTH_ENABLED: "true" }),
    ).not.toThrow();
  });

  it("passes for local/dev deployments regardless of auth flag", () => {
    expect(() => assertSecurePosture({})).not.toThrow();
    expect(() => assertSecurePosture({ DEPLOYMENT: "local" })).not.toThrow();
    expect(() =>
      assertSecurePosture({ DEPLOYMENT: "dev", AUTH_ENABLED: "false" }),
    ).not.toThrow();
  });

  it("only the literal string \"true\" enables auth (\"1\"/\"yes\" still fail closed)", () => {
    expect(() => assertSecurePosture({ DEPLOYMENT: "cloud", AUTH_ENABLED: "1" })).toThrow();
    expect(() => assertSecurePosture({ DEPLOYMENT: "cloud", AUTH_ENABLED: "yes" })).toThrow();
  });
});
