/**
 * Auth extension seam (setPrincipalResolver / authEnforced / requireRole).
 * DB-free: a minimal Hono app with a dummy handler.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import {
  __resetAuthExtensionForTests,
  authEnforced,
  sealAuthRegistration,
  PRINCIPAL_CONTEXT_KEY,
  requireRole,
  setPrincipalResolver,
  type ArthRole,
  type AuthExtension,
  type Principal,
} from "../server/auth.js";

const PRINCIPAL: Principal = { name: "seam-user", role: "writer", group_ids: ["*"], scope_keys: ["*"], authenticated: true };

function guarded(role: ArthRole): Hono {
  const app = new Hono();
  app.get("/g", requireRole(role), (c) => c.json({ who: (c.get(PRINCIPAL_CONTEXT_KEY) as Principal | undefined)?.name ?? null }));
  return app;
}

function ext(enforced: boolean, resolve: (t: string) => Principal | null): AuthExtension {
  return { enforced: () => enforced, resolve: async (t) => resolve(t) };
}

const bearer = (t: string): { headers: Record<string, string> } => ({ headers: { Authorization: `Bearer ${t}` } });

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.AUTH_ENABLED;
  delete process.env.AUTH_ENABLED;
  __resetAuthExtensionForTests();
});
afterEach(() => {
  if (saved === undefined) delete process.env.AUTH_ENABLED;
  else process.env.AUTH_ENABLED = saved;
  __resetAuthExtensionForTests();
});

describe("core: nothing registered", () => {
  it("AUTH_ENABLED unset: authEnforced() is false and requireRole passes through", async () => {
    expect(authEnforced()).toBe(false);
    const res = await guarded("admin").request("/g");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ who: null });
  });

  it("AUTH_ENABLED=true: enforces with no resolver (401 without a token, 401 with one)", async () => {
    process.env.AUTH_ENABLED = "true";
    expect(authEnforced()).toBe(true);
    expect((await guarded("reader").request("/g")).status).toBe(401);
    expect((await guarded("reader").request("/g", bearer("nope"))).status).toBe(401);
  });

  it("AUTH_ENABLED=true: core has no resolver, so even ARTH_ADMIN_TOKEN gets 401 (fail secure)", async () => {
    process.env.AUTH_ENABLED = "true";
    const savedTok = process.env.ARTH_ADMIN_TOKEN;
    process.env.ARTH_ADMIN_TOKEN = "seam-admin-token";
    try {
      const res = await guarded("admin").request("/g", bearer("seam-admin-token"));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "invalid or missing credentials" });
    } finally {
      if (savedTok === undefined) delete process.env.ARTH_ADMIN_TOKEN;
      else process.env.ARTH_ADMIN_TOKEN = savedTok;
    }
  });
});

describe("core then register (the registerTeam path)", () => {
  const team = ext(true, (t) => (t === "team-good" ? PRINCIPAL : null));

  it("registers once, routes through the team extension, then rejects a second call", async () => {
    // 1. core behaviour: AUTH_ENABLED unset means pass-through
    expect((await guarded("admin").request("/g")).status).toBe(200);
    // 2. first registration succeeds and takes over (enforced even with AUTH_ENABLED unset)
    expect(() => setPrincipalResolver(team)).not.toThrow();
    expect(authEnforced()).toBe(true);
    expect((await guarded("reader").request("/g")).status).toBe(401);
    expect((await guarded("reader").request("/g", bearer("team-good"))).status).toBe(200);
    // 3. second registration throws and the team extension stays
    expect(() => setPrincipalResolver(ext(false, () => null))).toThrow(/already registered/);
    expect(authEnforced()).toBe(true);
  });

  it("reset removes the extension (core again: no resolver) and re-opens registration", async () => {
    setPrincipalResolver(team);
    expect(authEnforced()).toBe(true);
    __resetAuthExtensionForTests();
    // core again: unset env => not enforced; enforced env => no resolver, so the team token gets 401
    expect(authEnforced()).toBe(false);
    process.env.AUTH_ENABLED = "true";
    expect(authEnforced()).toBe(true);
    expect((await guarded("reader").request("/g", bearer("team-good"))).status).toBe(401);
    expect(() => setPrincipalResolver(team)).not.toThrow();
  });
});

describe("extension that does not enforce", () => {
  it("passes through without checking credentials when the core floor does not enforce either", async () => {
    setPrincipalResolver(ext(false, () => null));
    expect(authEnforced()).toBe(false);
    expect((await guarded("admin").request("/g")).status).toBe(200);
  });

  it("fail-secure: cannot switch auth OFF while AUTH_ENABLED=true (an extension only ADDS enforcement)", async () => {
    process.env.AUTH_ENABLED = "true";
    setPrincipalResolver(ext(false, () => null));
    expect(authEnforced()).toBe(true);
    expect((await guarded("reader").request("/g")).status).toBe(401);
    expect((await guarded("reader").request("/g", bearer("anything"))).status).toBe(401);
  });
});

describe("sealed after boot", () => {
  it("registration after sealAuthRegistration() throws and keeps the current extension", () => {
    sealAuthRegistration();
    expect(() => setPrincipalResolver(ext(true, () => PRINCIPAL))).toThrow(/closed after server start/);
    expect(authEnforced()).toBe(false);
  });

  it("an extension registered before the seal stays in effect after it", async () => {
    setPrincipalResolver(ext(true, (t) => (t === "good" ? PRINCIPAL : null)));
    sealAuthRegistration();
    expect((await guarded("reader").request("/g")).status).toBe(401);
    expect((await guarded("reader").request("/g", bearer("good"))).status).toBe(200);
  });

  it("startServer() seals registration after the posture check and before listening", () => {
    const src = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
    const start = src.indexOf("export function startServer(");
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start);
    const posture = body.indexOf("assertSecurePosture();");
    const seal = body.indexOf("sealAuthRegistration();");
    const listen = body.indexOf("serve(");
    expect(posture).toBeGreaterThan(-1);
    expect(seal).toBeGreaterThan(posture);
    expect(listen).toBeGreaterThan(seal);
  });

  it("reset re-opens a sealed registration (tests only)", () => {
    sealAuthRegistration();
    __resetAuthExtensionForTests();
    expect(() => setPrincipalResolver(ext(true, () => PRINCIPAL))).not.toThrow();
  });
});

describe("extension that enforces", () => {
  beforeEach(() => setPrincipalResolver(ext(true, (t) => (t === "good" ? PRINCIPAL : null))));

  it("authEnforced() is true", () => {
    expect(authEnforced()).toBe(true);
  });

  it("401 when the Authorization header is missing", async () => {
    const res = await guarded("reader").request("/g");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid or missing credentials" });
  });

  it("401 when the header is not a Bearer token", async () => {
    expect((await guarded("reader").request("/g", { headers: { Authorization: "Basic abc" } })).status).toBe(401);
  });

  it("401 when the resolver rejects the token", async () => {
    expect((await guarded("reader").request("/g", bearer("bad"))).status).toBe(401);
  });

  it("403 when the role rank is too low", async () => {
    const res = await guarded("admin").request("/g", bearer("good"));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "role 'admin' required" });
  });

  it("200 and sets the principal when the role is sufficient", async () => {
    const res = await guarded("writer").request("/g", bearer("good"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ who: "seam-user" });
  });

  it("receives process.env, so enforcement tracks the environment", async () => {
    let seen: unknown;
    __resetAuthExtensionForTests();
    setPrincipalResolver({ enforced: (env) => ((seen = env), env.AUTH_ENABLED === "true"), resolve: async () => PRINCIPAL });
    expect(authEnforced()).toBe(false);
    process.env.AUTH_ENABLED = "true";
    expect(authEnforced()).toBe(true);
    expect(seen).toBe(process.env);
  });
});

describe("defense in depth: only a real principal with a known role passes (ATTACK-1)", () => {
  it.each([
    ["an inherited prototype value", Object as unknown as Principal],
    ["an unknown role", { ...PRINCIPAL, role: "superuser" as ArthRole }],
    ["an inherited role name", { ...PRINCIPAL, role: "constructor" as ArthRole }],
    ["a missing role", { ...PRINCIPAL, role: undefined as unknown as ArthRole }],
  ])("%s → 401 on every tier", async (_why, bad) => {
    setPrincipalResolver(ext(true, () => bad));
    for (const role of ["reader", "writer", "admin"] as const) {
      expect((await guarded(role).request("/g", bearer("t"))).status).toBe(401);
    }
  });
});

describe("call-once", () => {
  it("a second setPrincipalResolver throws and keeps the first extension", async () => {
    setPrincipalResolver(ext(true, () => PRINCIPAL));
    expect(() => setPrincipalResolver(ext(false, () => null))).toThrow(/already registered/);
    expect(authEnforced()).toBe(true);
  });

  it("reset re-opens registration", () => {
    setPrincipalResolver(ext(true, () => PRINCIPAL));
    __resetAuthExtensionForTests();
    expect(() => setPrincipalResolver(ext(false, () => null))).not.toThrow();
  });
});
