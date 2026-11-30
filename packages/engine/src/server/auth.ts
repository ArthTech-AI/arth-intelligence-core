/**
 * Engine auth seam (core). ee-seams Phase 2c (A2.3): the core edition has NO
 * credential resolver. The team edition (ee/packages/cloud/src/auth) supplies
 * one, once, at startup through setPrincipalResolver().
 *
 * Enforcement is gated behind AUTH_ENABLED, which DEFAULTS TO FALSE: when it is
 * not exactly "true" and no extension enforces, requireRole() is a transparent
 * pass-through, so the default posture is unchanged.
 *
 * FAIL-SECURE: AUTH_ENABLED === "true" always enforces, whatever is (or is not)
 * registered. With no resolver registered (a core build), every guarded route
 * then answers 401: a core image given team auth settings never falls open.
 *
 * assertSecurePosture() (the #233 Phase 3 boot guard) stays here until Phase 4a
 * replaces it with the core edition's team-key refusal.
 */

import type { MiddlewareHandler } from "hono";
import { teamKeyHits, type Env } from "@arth/shared";

// ─── Principal + role hierarchy (mirrors arth-memory principals.py) ───────────

export type ArthRole = "reader" | "writer" | "admin";

export interface Principal {
  name: string;
  role: ArthRole;
  group_ids: string[];
  scope_keys: string[];
  authenticated: boolean;
}

declare module "hono" {
  interface ContextVariableMap {
    "arth.principal": Principal;
  }
}

/** Context key set only after an authenticated role check succeeds. */
export const PRINCIPAL_CONTEXT_KEY = "arth.principal";

/** Scope keys are project identifiers; `*` is the explicit global grant. */
export function principalCanAccessProject(principal: Principal, projectId: string): boolean {
  const target = projectId.toLowerCase();
  return principal.scope_keys.some((scope) => scope === "*" || scope.toLowerCase() === target);
}

/** Role hierarchy: a principal satisfies a requirement when its rank >= required. */
export const ROLE_RANK: Record<ArthRole, number> = { reader: 0, writer: 1, admin: 2 };
// ─── Auth extension seam ─────────────────────────────────────────────────────

/**
 * The single hook through which an edition supplies authentication. Core
 * registers nothing; the team entry registers its extension once, before
 * startServer() seals registration.
 */
export interface AuthExtension {
  /** Whether requests must carry credentials (team: env.AUTH_ENABLED === "true"). */
  enforced(env: Env): boolean;
  /** Resolve a bearer token to a Principal, or null (caller 401s). */
  resolve(token: string): Promise<Principal | null>;
}

/** The core floor: AUTH_ENABLED === "true" (exact, as before the seam) always enforces. */
function coreEnforced(env: Env): boolean {
  return env.AUTH_ENABLED === "true";
}

let extension: AuthExtension | null = null;
let registrationSealed = false;

/**
 * Register the auth extension. Call-once: a second call throws (no silent
 * override), and so does any call after startServer() sealed registration.
 */
export function setPrincipalResolver(ext: AuthExtension): void {
  if (registrationSealed) {
    throw new Error("setPrincipalResolver: registration is closed after server start");
  }
  if (extension) {
    throw new Error("setPrincipalResolver: an auth extension is already registered");
  }
  extension = ext;
}

/** Called once by startServer(): no auth extension can be registered after boot. */
export function sealAuthRegistration(): void {
  registrationSealed = true;
}

/**
 * Fail-secure: an extension can only ADD enforcement. Whenever the core floor
 * enforces (AUTH_ENABLED === "true"), auth stays enforced whatever the
 * registered extension says, and whether or not one is registered.
 */
function enforcedFor(ext: AuthExtension | null): boolean {
  return coreEnforced(process.env) || (ext !== null && ext.enforced(process.env));
}

/** True when auth is enforced for the current environment (core floor OR extension). */
export function authEnforced(): boolean {
  return enforcedFor(extension);
}

/** @internal Tests only: removes any registered extension and re-opens the latch and the seal. */
export function __resetAuthExtensionForTests(): void {
  extension = null;
  registrationSealed = false;
}

/**
 * Middleware guard requiring at least `role`.
 *
 * DEFAULT-OFF: when nothing enforces (AUTH_ENABLED !== "true" and no enforcing
 * extension), this is a transparent pass-through (await next(), no credential
 * check), identical to the pre-auth behaviour.
 *
 * When enforced: read `Authorization: Bearer <token>`, resolve a Principal
 * through the registered extension, 401 on missing/invalid, 403 when the
 * principal's role rank is below `role`. Enforced with NO extension registered
 * (core + AUTH_ENABLED=true): nothing can authenticate, so always 401.
 */
export function requireRole(role: ArthRole): MiddlewareHandler {
  return async (c, next) => {
    const ext = extension;
    if (!enforcedFor(ext)) {
      return next();
    }

    const header = c.req.header("Authorization") ?? c.req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
    if (!token || ext === null) {
      return c.json({ error: "invalid or missing credentials" }, 401);
    }

    const principal = await ext.resolve(token);
    // Defense in depth (red team ATTACK-1): only a real principal object with a
    // known role passes. Anything else (e.g. an inherited prototype value) is 401,
    // never "undefined < n" slipping past the rank check below.
    if (
      !principal ||
      typeof principal !== "object" ||
      typeof principal.role !== "string" ||
      !Object.hasOwn(ROLE_RANK, principal.role)
    ) {
      return c.json({ error: "invalid or missing credentials" }, 401);
    }

    if (ROLE_RANK[principal.role] < ROLE_RANK[role]) {
      return c.json({ error: `role '${role}' required` }, 403);
    }

    // Route handlers that operate on tenant/project data read this after the
    // role gate. Do not derive identity again from request headers.
    c.set(PRINCIPAL_CONTEXT_KEY, principal);

    return next();
  };
}

/**
 * Boot warning for a core build (no auth extension registered) given any team
 * setting (D7 team keys, the shared teamKeyHits parser, red team ATTACK-5).
 * Key names only, never values. Enforcement itself is unchanged: only the exact
 * AUTH_ENABLED === "true" enforces (then every guarded route answers 401); the
 * shared AUTH_ENABLED parser and the boot refusal (exit 78) are Phase 4a.
 * Returns null when nothing is set or a team extension is registered.
 */
export function coreAuthWarning(env: Env = process.env): string | null {
  if (extension !== null) return null;
  const keys = teamKeyHits(env).map((h) => h.key);
  if (keys.length === 0) return null;
  const effect = coreEnforced(env)
    ? "auth is enforced with no resolver, so every guarded route answers 401"
    : "core ignores them: the engine does NOT authenticate requests";
  return (
    `[arth-engine] WARNING: team settings found (${keys.join(", ")}), but this core edition has no auth resolver: ` +
    `${effect}. Remove them, or run the team image.`
  );
}

/**
 * Phase 3 fail-closed posture guard (parity with arth-router's
 * assert_secure_posture): a cloud/production deployment with auth disabled
 * refuses to boot, so the flag can never silently regress once flipped.
 *
 * ⚠️ DEPLOYMENT COUPLING: the live task def sets DEPLOYMENT=cloud, so this
 * throw crash-loops production UNLESS the same deploy sets AUTH_ENABLED=true
 * (and AUTH_JWT_SECRET, and producers carry ARTH_OTEL_TOKEN — Phase 2, already
 * shipped). Called from startServer() (boot-time), NOT at module import — unit
 * tests that import `app` are unaffected.
 *
 * Rollback stays trivial the wrong way ONLY: to disable auth you must unset
 * BOTH AUTH_ENABLED and DEPLOYMENT (or run a build without this guard) — by
 * design, unsetting AUTH_ENABLED alone on a cloud deployment fails the boot.
 */
export function assertSecurePosture(env: NodeJS.ProcessEnv = process.env): void {
  const deployment = (env.DEPLOYMENT ?? "").toLowerCase();
  if ((deployment === "cloud" || deployment === "production") && env.AUTH_ENABLED !== "true") {
    throw new Error(
      `refusing to boot: DEPLOYMENT=${deployment} requires AUTH_ENABLED=true ` +
        "(fail-closed posture guard — arth-intelligence#233 Phase 3)",
    );
  }
}
