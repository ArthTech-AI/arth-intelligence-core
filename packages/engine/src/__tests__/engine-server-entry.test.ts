/**
 * R2 A1: the team entry (`@arth/engine/server`) and core (`@arth/engine`) must
 * share ONE `server/auth` module instance, or setPrincipalResolver() called
 * through one would not affect the `app` exported by the other. The dist half
 * needs a build and is skipped when dist/ is absent.
 */
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { describe, it, expect, afterEach } from "vitest";
import * as indexSrc from "../index.js";
import * as authSrc from "../server/auth.js";
import { app as appSrc } from "../server.js";

const distDir = new URL("../../dist/", import.meta.url);
const distBuilt = existsSync(new URL("index.js", distDir)) && existsSync(new URL("server.js", distDir));

describe("package exports", () => {
  it("declares a ./server export with types + import", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      exports: Record<string, { types: string; import: string }>;
    };
    expect(pkg.exports["./server"]).toEqual({ types: "./dist/server.d.ts", import: "./dist/server.js" });
  });
});

describe("src: one auth instance", () => {
  afterEach(() => authSrc.__resetAuthExtensionForTests());

  it("the barrel re-exports the same functions as server/auth", () => {
    expect(indexSrc.setPrincipalResolver).toBe(authSrc.setPrincipalResolver);
    expect(indexSrc.authEnforced).toBe(authSrc.authEnforced);
  });

  it("registering through the barrel changes the app's behaviour (401)", async () => {
    const req = async (): Promise<Response> =>
      appSrc.request("/v1/logs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ resourceLogs: [] }) });
    authSrc.__resetAuthExtensionForTests();
    expect((await req()).status).toBe(202);
    indexSrc.setPrincipalResolver({ enforced: () => true, resolve: async () => null });
    expect((await req()).status).toBe(401);
  });
});

describe("src: the public barrel cannot switch auth off (review repro)", () => {
  afterEach(() => {
    authSrc.__resetAuthExtensionForTests();
    delete process.env.AUTH_ENABLED;
  });

  it("AUTH_ENABLED=true + a non-enforcing extension from the barrel: GET /api/traces stays 401", async () => {
    process.env.AUTH_ENABLED = "true";
    authSrc.__resetAuthExtensionForTests();
    expect((await appSrc.request("/api/traces")).status).toBe(401);
    indexSrc.setPrincipalResolver({ enforced: () => false, resolve: async () => null });
    expect(indexSrc.authEnforced()).toBe(true);
    expect((await appSrc.request("/api/traces")).status).toBe(401);
  });
});

describe.skipIf(!distBuilt)("dist: index and server share one auth instance", () => {
  it("setPrincipalResolver from dist/index.js takes effect in dist/server.js app (401)", async () => {
    const core = (await import(pathToFileURL(new URL("index.js", distDir).pathname).href)) as typeof indexSrc;
    const team = (await import(pathToFileURL(new URL("server.js", distDir).pathname).href)) as { app: typeof appSrc };
    core.setPrincipalResolver({ enforced: () => true, resolve: async () => null });
    expect(core.authEnforced()).toBe(true);
    const res = await team.app.request("/v1/logs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resourceLogs: [] }),
    });
    expect(res.status).toBe(401);
  });
});
