/**
 * setup-fail-closed.test.ts — `arth otel-setup` never (re)starts a stack that
 * would still publish beyond 127.0.0.1 (PR #268 re-review of 8cdffeb). The team
 * CLI's cloud setup cases live in ee/packages/cloud/src/__tests__/cli-setup-fail-closed.test.ts.
 *
 * HOME is a scratch directory (set before the modules load, so ARTHAI_DIR
 * resolves into it); child_process and the prompts are mocked: nothing runs.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, it, expect, vi } from "vitest";
import { scanComposePorts } from "@arth/shared";

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const home = mkdtempSync(`${tmpdir()}/arth-setup-test-`);
  // Real-docker cases still find the compose plugin under the original HOME (read-only).
  process.env.DOCKER_CONFIG ??= `${process.env.HOME}/.docker`;
  process.env.HOME = home;
  return {
    home,
    shell: [] as string[],
    env: {} as Record<string, string>,
    /** h.env applies only when the override file is part of the loaded set. */
    envInOverride: false,
    /** Use the real `docker compose config` instead of the fake. */
    realDocker: false,
    explain: false,
    orch: true,
    upThrows: false,
  };
});

vi.mock("node:child_process", async (orig) => {
  const real = await orig<typeof import("node:child_process")>();
  const nodeFs = await import("node:fs");
  return {
    ...real,
    execSync: vi.fn((cmd: string) => {
      h.shell.push(cmd);
      if (cmd.startsWith("curl")) return Buffer.from('{"ok":true}');
      return Buffer.from("");
    }),
    // Fake `docker compose config --format json`: exposure = what the strict scanner sees
    // (service + container port); `app` gets h.env, and docker.sock when the override mounts it.
    execFileSync: vi.fn((bin: string, args: string[], o: unknown) => {
      if (args.includes("up")) {
        // composeUp's `docker compose … up -d` (argv, no shell): record, never run.
        h.shell.push(`${bin} ${args.join(" ")}`);
        if (h.upThrows) throw new Error("docker compose up failed");
        return Buffer.from("");
      }
      if (h.realDocker) return real.execFileSync(bin, args, o as never);
      const files = args.flatMap((a, i) => (args[i - 1] === "-f" ? [a] : []));
      const withEnv = !h.envInOverride || files.some((f) => f.endsWith("override.yml"));
      const services: Record<string, { environment?: Record<string, string>; network_mode?: string; ports: unknown[]; volumes?: unknown[] }> = {
        app: { environment: withEnv ? h.env : {}, ports: [] },
      };
      for (const f of files) {
        const text = nodeFs.readFileSync(f, "utf-8");
        for (const e of scanComposePorts(text, { strict: true })) {
          if (e.loopback) continue;
          const svc = (services[e.service ?? "x"] ??= { ports: [] });
          if (e.kind === "network-host") svc.network_mode = "host";
          else svc.ports.push({ published: "1", target: Number(e.containerPort ?? 0) });
        }
        if (f.endsWith("override.yml") && text.includes("/var/run/docker.sock")) {
          services.app.volumes = [{ type: "bind", source: "/var/run/docker.sock" }];
        }
      }
      return JSON.stringify({ services });
    }),
  };
});

vi.mock("@inquirer/prompts", () => ({
  confirm: vi.fn(async () => h.orch),
  input: vi.fn(async () => "x"),
  select: vi.fn(async () => "skip"),
}));

vi.mock("../commands/explain-setup.js", async (orig) => ({
  ...(await orig<typeof import("../commands/explain-setup.js")>()),
  configureExplainProvider: vi.fn(async () => h.explain),
  envHas: vi.fn(() => true),
  upsertEnv: vi.fn(),
}));

const { COMPOSE_YAML, runOtelSetup } = await import("../commands/otel-setup.js");

const dir = path.join(h.home, ".arthai");
const compose = path.join(dir, "docker-compose.yml");
const override = path.join(dir, "docker-compose.override.yml");
const PRE_268 = COMPOSE_YAML.replace('ports: ["127.0.0.1:4319:4319", "127.0.0.1:3100:3000"]', 'ports: ["4319:4319", "3100:3000"]');
const SOCK_OVERRIDE = "services:\n  app:\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n";
const HOST_NET = "services:\n  app:\n    image: arthai/intelligence:latest\n    network_mode: host\n";
const ups = () => h.shell.filter((c) => /docker compose .*up -d/.test(c));
/** What composeUp runs for `files` (argv joined): same --project-directory and -f list as the check. */
const up = (...files: string[]) => `docker compose --project-directory ${dir} ${files.map((f) => `-f ${f}`).join(" ")} up -d`;

beforeEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  h.shell.length = 0;
  for (const k of Object.keys(h.env)) delete h.env[k];
  Object.assign(h, { envInOverride: false, realDocker: false, explain: false, orch: true, upThrows: false });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterAll(() => {
  expect(h.home.startsWith(os.tmpdir())).toBe(true);
  fs.rmSync(h.home, { recursive: true, force: true });
});

describe("arth otel-setup (existing install)", () => {
  it("stops before up -d when a publication cannot be migrated", async () => {
    fs.writeFileSync(compose, HOST_NET);
    await runOtelSetup();
    expect(ups()).toEqual([]);
  });

  it("R3: a former AUTH + token install with the docker.sock override is migrated first, then started", async () => {
    h.env.AUTH_ENABLED = "true";
    h.env.ARTH_ADMIN_TOKEN = "tok";
    fs.writeFileSync(compose, PRE_268);
    fs.writeFileSync(override, SOCK_OVERRIDE);
    await runOtelSetup();
    expect(fs.readFileSync(compose, "utf-8")).toBe(COMPOSE_YAML);
    expect(ups()[0]).toBe(up(compose, override));
  });

  it("--no-migrate keeps the file but still refuses docker.sock behind a LAN publication", async () => {
    fs.writeFileSync(compose, PRE_268);
    fs.writeFileSync(override, SOCK_OVERRIDE);
    await runOtelSetup({ migrate: false });
    expect(ups()).toEqual([]);
    expect(fs.readFileSync(compose, "utf-8")).toBe(PRE_268);
  });

  it("--no-migrate REFUSES to start an exposed stack (owner decision 2026-11-29) and says how to fix it", async () => {
    fs.writeFileSync(compose, PRE_268);
    await runOtelSetup({ migrate: false });
    expect(ups()).toEqual([]);
    expect(fs.readFileSync(compose, "utf-8")).toBe(PRE_268); // still not rewritten
    const out = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(out).toContain("re-run without --no-migrate");
  });

  it("--no-migrate starts a loopback-only stack as written", async () => {
    fs.writeFileSync(compose, COMPOSE_YAML);
    await runOtelSetup({ migrate: false });
    expect(ups()).toEqual([up(compose)]);
  });

  it("migrates and starts a pre-#268 install", async () => {
    fs.writeFileSync(compose, PRE_268);
    await runOtelSetup();
    expect(fs.readFileSync(compose, "utf-8")).toBe(COMPOSE_YAML);
    expect(ups()[0]).toBe(up(compose));
  });
});

describe("arth start refuses a non-loopback host-run bind (R7, owner decision 2026-11-29)", () => {
  const run = async (env: Record<string, string | undefined>) => {
    const saved = { ENGINE_HOST: process.env.ENGINE_HOST, ARTH_DASHBOARD_HOST: process.env.ARTH_DASHBOARD_HOST, ARTH_IN_CONTAINER: process.env.ARTH_IN_CONTAINER };
    for (const [k, v] of Object.entries({ ENGINE_HOST: undefined, ARTH_DASHBOARD_HOST: undefined, ARTH_IN_CONTAINER: undefined, ...env })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { startServices } = await import("../commands/start.js");
      // A refusal exits before anything else runs; otherwise stop at the first real step.
      const ensure = vi.spyOn(fs.promises, "mkdir").mockRejectedValue(new Error("stop-after-gate"));
      try {
        await startServices();
        return { exited: null as number | null, out: err.mock.calls.flat().join("\n") };
      } catch (e) {
        const m = String((e as Error).message);
        return { exited: m.startsWith("exit ") ? Number(m.slice(5)) : null, out: err.mock.calls.flat().join("\n") };
      } finally {
        ensure.mockRestore();
      }
    } finally {
      exit.mockRestore();
      err.mockRestore();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  it("exits 1 with the message and the SSH-tunnel line for ENGINE_HOST or ARTH_DASHBOARD_HOST=192.0.2.1", async () => {
    for (const name of ["ENGINE_HOST", "ARTH_DASHBOARD_HOST"]) {
      const r = await run({ [name]: "192.0.2.1" });
      expect(r.exited, name).toBe(1);
      expect(r.out).toContain(`Refusing to start: ${name}=192.0.2.1`);
      expect(r.out).toContain("ssh -L 4319:127.0.0.1:4319 host");
      expect(r.out).not.toContain("AUTH_ENABLED=true");
    }
  });

  it("passes the gate for each loopback form, the empty string and in-container 192.0.2.1", async () => {
    for (const env of [
      { ENGINE_HOST: "127.0.0.1", ARTH_DASHBOARD_HOST: "::1" },
      { ENGINE_HOST: "localhost", ARTH_DASHBOARD_HOST: "" },
      { ENGINE_HOST: "", ARTH_DASHBOARD_HOST: "127.0.0.1" },
      { ENGINE_HOST: "192.0.2.1", ARTH_IN_CONTAINER: "1" },
    ]) {
      const r = await run(env);
      expect(r.exited, JSON.stringify(env)).toBeNull();
      expect(r.out).not.toContain("Refusing to start");
      if (env.ARTH_IN_CONTAINER === "1") expect(r.out).toContain("ARTH_IN_CONTAINER is set by the Docker image only");
    }
  });
});
