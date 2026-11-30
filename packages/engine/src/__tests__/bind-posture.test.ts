/**
 * Engine bind posture (PR #268). R7, owner decision 2026-11-29: no LAN access
 * at launch, so outside the Docker image a non-loopback ENGINE_HOST /
 * ARTH_DASHBOARD_HOST refuses to start. Does NOT require a database.
 */

import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { HOST_BIND_VARS, LAN_NOT_SUPPORTED, containerClaimWarning, hostBindRefusal } from "@arth/shared";
import { engineBindRefusal, engineContainerClaimWarning, exposureWarning } from "../server/bind-posture.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const engineDir = path.resolve(here, "../..");
const dashboardScript = path.resolve(engineDir, "../dashboard/scripts/assert-loopback-host.mjs");

const NON_LOOPBACK = ["0.0.0.0", "::", "192.168.1.5", "localhost.evil.com", "127.0.0.100", " "];
const LOOPBACK = ["127.0.0.1", "::1", "localhost"];

describe("hostBindRefusal (R7)", () => {
  it("refuses every non-loopback value outside a container, for both variables, with the SSH-tunnel line", () => {
    for (const name of HOST_BIND_VARS) {
      for (const v of NON_LOOPBACK) {
        const m = hostBindRefusal(name, { [name]: v });
        expect(m, `${name}=${JSON.stringify(v)}`).toContain(`Refusing to start: ${name}=`);
        expect(m).toContain(LAN_NOT_SUPPORTED);
      }
    }
  });

  it("allows each loopback form, and treats unset or empty as loopback", () => {
    for (const name of HOST_BIND_VARS) {
      for (const v of LOOPBACK) expect(hostBindRefusal(name, { [name]: v }), v).toBeNull();
      expect(hostBindRefusal(name, {})).toBeNull();
      expect(hostBindRefusal(name, { [name]: "" })).toBeNull();
    }
  });

  it("refuses the bracketed [::1] with a hint (servers do not bind it); ::1 itself binds", async () => {
    expect(hostBindRefusal("ENGINE_HOST", { ENGINE_HOST: "[::1]" })).toContain("write ::1 without brackets");
    for (const hostname of ["::1", "127.0.0.1"]) {
      const addr = await new Promise<string>((resolve, reject) => {
        const s = serve({ fetch: () => new Response("ok"), port: 0, hostname }, (info) => {
          s.close();
          resolve(info.address);
        });
        s.on("error", reject);
      });
      expect(addr).toBe(hostname);
    }
  });

  it("warns (never refuses) when ARTH_IN_CONTAINER=1 is set outside a recognisable container", () => {
    const w = containerClaimWarning({ ARTH_IN_CONTAINER: "1" }, () => false);
    expect(w).toContain("ARTH_IN_CONTAINER is set by the Docker image only; setting it on a host disables the loopback check");
    expect(containerClaimWarning({ ARTH_IN_CONTAINER: "1" }, (p) => p === "/.dockerenv")).toBeNull();
    expect(containerClaimWarning({ ARTH_IN_CONTAINER: "1" }, (p) => p === "/run/.containerenv")).toBeNull();
    expect(containerClaimWarning({}, () => false)).toBeNull();
    expect(engineContainerClaimWarning({ ARTH_IN_CONTAINER: "1" }, () => false)).toMatch(/^\[arth-engine\] WARNING/);
  });

  it("allows 0.0.0.0 inside the Docker image (ARTH_IN_CONTAINER=1 exactly), and AUTH_ENABLED changes nothing", () => {
    expect(hostBindRefusal("ENGINE_HOST", { ENGINE_HOST: "0.0.0.0", ARTH_IN_CONTAINER: "1" })).toBeNull();
    expect(hostBindRefusal("ENGINE_HOST", { ENGINE_HOST: "0.0.0.0", ARTH_IN_CONTAINER: "true" })).not.toBeNull();
    expect(hostBindRefusal("ENGINE_HOST", { ENGINE_HOST: "0.0.0.0", AUTH_ENABLED: "true", ARTH_ADMIN_TOKEN: "t" })).not.toBeNull();
    expect(engineBindRefusal({ ENGINE_HOST: "0.0.0.0" })).toMatch(/^\[arth-engine\] Refusing to start/);
  });
});

describe("the engine process refuses to start (R7)", () => {
  it("exits non-zero before binding when ENGINE_HOST is non-loopback outside a container", () => {
    const r = spawnSync(path.join(engineDir, "node_modules/.bin/tsx"), ["src/server-main.ts"], {
      cwd: engineDir,
      encoding: "utf-8",
      timeout: 30_000,
      // 192.0.2.1 (TEST-NET-1) is non-loopback but not on this host: if the
      // refusal ever regressed, the bind fails instead of opening a LAN port.
      env: { ...process.env, ENGINE_HOST: "192.0.2.1", ARTH_IN_CONTAINER: "", ENGINE_PORT: "0", DISABLE_SESSION_WATCHER: "1" },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("[arth-engine] Refusing to start: ENGINE_HOST=192.0.2.1");
    expect(r.stderr).toContain("ssh -L 4319:127.0.0.1:4319 host");
    expect(r.stdout).not.toContain("listening on");
  });

  it("prints the ARTH_IN_CONTAINER warning on a host (192.0.2.1 then fails to bind, so nothing listens)", () => {
    const r = spawnSync(path.join(engineDir, "node_modules/.bin/tsx"), ["src/server-main.ts"], {
      cwd: engineDir,
      encoding: "utf-8",
      timeout: 30_000,
      env: { ...process.env, ENGINE_HOST: "192.0.2.1", ARTH_IN_CONTAINER: "1", ENGINE_PORT: "0", DISABLE_SESSION_WATCHER: "1" },
    });
    expect(r.stderr).toContain("[arth-engine] WARNING: ARTH_IN_CONTAINER=1 but no /.dockerenv or /run/.containerenv");
    expect(r.stdout).not.toContain("listening on");
    expect(r.status).not.toBe(0);
  });
});

describe("dashboard pnpm dev / start guard (scripts/assert-loopback-host.mjs) agrees with hostBindRefusal", () => {
  it("exits 1 exactly when hostBindRefusal refuses", () => {
    for (const v of [...NON_LOOPBACK, ...LOOPBACK, "[::1]", "", undefined]) {
      for (const inContainer of [undefined, "1"]) {
        const env: Record<string, string | undefined> = { ARTH_DASHBOARD_HOST: v, ARTH_IN_CONTAINER: inContainer };
        const childEnv = { ...process.env } as Record<string, string | undefined>;
        delete childEnv.ARTH_DASHBOARD_HOST;
        delete childEnv.ARTH_IN_CONTAINER;
        if (v !== undefined) childEnv.ARTH_DASHBOARD_HOST = v;
        if (inContainer) childEnv.ARTH_IN_CONTAINER = inContainer;
        const r = spawnSync(process.execPath, [dashboardScript], { encoding: "utf-8", env: childEnv as NodeJS.ProcessEnv });
        const refused = hostBindRefusal("ARTH_DASHBOARD_HOST", env) !== null;
        expect(r.status, `${JSON.stringify(v)} container=${inContainer}`).toBe(refused ? 1 : 0);
        if (refused) expect(r.stderr).toContain(LAN_NOT_SUPPORTED);
        if (inContainer && !refused) expect(r.stderr).toContain("ARTH_IN_CONTAINER is set by the Docker image only");
      }
    }
  });
});

describe("exposureWarning", () => {
  it("is silent for loopback binds", () => {
    for (const a of ["127.0.0.1", "::1", "localhost"]) expect(exposureWarning(a, {})).toBeNull();
  });

  it("never advises exposing via AUTH_ENABLED; points at the SSH tunnel", () => {
    for (const env of [{}, { AUTH_ENABLED: "true" }]) {
      const w = exposureWarning("0.0.0.0", env);
      expect(w).toContain("NOT loopback");
      expect(w).toContain(LAN_NOT_SUPPORTED);
      expect(w).not.toContain("AUTH_ENABLED");
    }
  });

  it("prints a one-line in-container notice (never silence) for the ARTH_IN_CONTAINER=1 the Dockerfile sets", () => {
    const n = exposureWarning("0.0.0.0", { ARTH_IN_CONTAINER: "1" });
    expect(n).not.toBeNull();
    expect(n).toContain("inside a container");
    expect(n).toContain("127.0.0.1");
    expect(n).not.toContain("WARNING");
    expect(n!.split("\n")).toHaveLength(1);
    expect(exposureWarning("0.0.0.0", { ARTH_IN_CONTAINER: "true" })).toContain("WARNING");
  });
});
